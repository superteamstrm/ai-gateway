import { ProviderError, ValidationError } from '@ai-gateway/shared';
import type { ClickHouseClient } from '@clickhouse/client';
import { z } from 'zod';
import { toClickHouseTimestamp } from '../clickhouse/timestamp.js';

/**
 * ClickHouse reads for the admin usage export (`GET /v1/admin/usage`).
 *
 * ## Why this is TWO queries and never a JOIN
 *
 * Total spend has two sources, and they are complementary rather than
 * overlapping:
 *
 * - `request_events.cost_usd` — OUR figure, computed from the `pricing`
 *   table at terminal time. In practice this is the Gemini chat path:
 *   chat is synchronous, so there is no job to bill afterwards and the
 *   two-rate token price is all there is. `ops/pricing/` ships exactly
 *   one CSV, `gemini.csv`.
 * - `request_billing.fal_cost_usd` — the PROVIDER's own charge, pulled
 *   from fal's billing-events API by the billing-sync cron and captured
 *   inline from Pika's terminal job read. Chat never lands here.
 *
 * Summing the two therefore yields total spend without double counting.
 *
 * Joining them to do it would NOT. Two independent traps, both verified
 * in the code rather than assumed:
 *
 *  1. **Event rows are not unique per provider request id.**
 *     `QueueService.emitEmptyResultEvent` writes a SECOND `request_events`
 *     row for an already-completed request — same `fal_request_id`,
 *     `endpoint: '/v1/queue/result'`, `cost_usd: null` — so a content-
 *     blocked generation is visible as dead spend. A LEFT JOIN on
 *     `fal_request_id` fans out across those rows and counts the
 *     provider's charge twice.
 *  2. **Chat rows all share the empty string as their id.**
 *     `ChatService` emits `falRequestId: ''`. Any join keyed on that
 *     column groups every chat request in the window together.
 *
 * Aggregating each side separately and adding the scalars afterwards
 * makes both defects structurally impossible, and costs one extra
 * ClickHouse round-trip that runs in parallel anyway.
 *
 * ## Window semantics differ per side, on purpose
 *
 * Events are filtered on `ts` (when we observed the request go terminal).
 * Charges are filtered on `billed_ts` (when the PROVIDER recorded the
 * charge). These are close but not identical: billing-sync runs on a
 * ~5-minute lag and fal's own settle time can reach hours, so a request
 * made at 23:59 can carry a `billed_ts` in the next day. The alternative
 * — resolving each charge back to its event's `ts` — requires exactly the
 * join this module exists to avoid. The boundary skew is reported to the
 * caller rather than hidden; see the route's `window` block.
 */

const QUERY_TIMEOUT_MS = 20_000;
const DEFAULT_LIMIT = 5_000;

/**
 * Normalises a ClickHouse numeric-ish column to a decimal string.
 * `format: 'JSON'` serialises Decimal columns as strings, Float64 as
 * numbers, and an all-NULL group as null. Downstream money arithmetic
 * is Decimal.js, so everything becomes a string and NULL becomes '0' —
 * callers never special-case it.
 */
const decimalish = z.union([z.string(), z.number(), z.null()]).transform((v) => {
  if (v === null) return '0';
  return typeof v === 'number' ? v.toString() : v;
});

const UsageEventRowSchema = z
  .object({
    project_id: z.string(),
    project_name: z.string(),
    provider: z.string(),
    model: z.string(),
    request_count: z.coerce.number().int().nonnegative(),
    completed_count: z.coerce.number().int().nonnegative(),
    failed_count: z.coerce.number().int().nonnegative(),
    timeout_count: z.coerce.number().int().nonnegative(),
    /** Our own price-table figure. See the module JSDoc. */
    table_priced_usd: decimalish,
    unpriced_count: z.coerce.number().int().nonnegative(),
    input_tokens: z.coerce.number().int().nonnegative(),
    output_tokens: z.coerce.number().int().nonnegative(),
  })
  .strict();

export type UsageEventRow = z.infer<typeof UsageEventRowSchema>;

const UsageChargeRowSchema = z
  .object({
    project_id: z.string(),
    provider: z.string(),
    /**
     * `request_billing.endpoint` holds the MODEL id for both providers
     * (fal's billing-event `endpointId`, e.g. `fal-ai/flux/dev`; Pika's
     * `vendor/model/function`), so it lines up with
     * `request_events.model` for the per-model merge.
     */
    model: z.string(),
    /** The provider's own charge. See the module JSDoc. */
    provider_reported_usd: decimalish,
    charged_count: z.coerce.number().int().nonnegative(),
  })
  .strict();

export type UsageChargeRow = z.infer<typeof UsageChargeRowSchema>;

const EnvelopeSchema = <T extends z.ZodTypeAny>(row: T) =>
  z.object({ data: z.array(row) }).passthrough();

export interface UsageQueryInput {
  /**
   * Restrict to one project. Omit to aggregate across EVERY project —
   * that is the "one key, all applications" case the admin export exists
   * for. Bound from a Postgres lookup, never from raw client input.
   */
  readonly projectId?: string;
  /** UTC start, inclusive. */
  readonly startDate: Date;
  /** UTC end, exclusive — half-open, matching §6.6 / §8.4. */
  readonly endDate: Date;
  /** Safety cap on returned groups. Default 5000. */
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export interface UsageRepo {
  /** Per (project, provider, model) request counts + our price-table cost. */
  aggregateEvents(input: UsageQueryInput): Promise<readonly UsageEventRow[]>;
  /** Per (project, provider, model) provider-reported charge. */
  aggregateCharges(input: UsageQueryInput): Promise<readonly UsageChargeRow[]>;
}

export interface UsageRepoOptions {
  readonly clickhouse: ClickHouseClient;
}

function validateWindow(where: string, input: UsageQueryInput): number {
  if (input.endDate.getTime() <= input.startDate.getTime()) {
    throw new ValidationError(
      `${where}: endDate must be after startDate (got start=${input.startDate.toISOString()}, end=${input.endDate.toISOString()})`,
    );
  }
  const limit = input.limit ?? DEFAULT_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new ValidationError(`${where}: limit must be a positive integer, got ${String(limit)}`);
  }
  return limit;
}

function makeSignal(outer: AbortSignal | undefined): AbortSignal {
  const timeout = AbortSignal.timeout(QUERY_TIMEOUT_MS);
  return outer ? AbortSignal.any([outer, timeout]) : timeout;
}

export function createUsageRepo(options: UsageRepoOptions): UsageRepo {
  const ch = options.clickhouse;

  async function run<T extends z.ZodTypeAny>(
    where: string,
    query: string,
    params: Record<string, unknown>,
    rowSchema: T,
    signal: AbortSignal,
  ): Promise<z.infer<T>[]> {
    // @clickhouse/client does not synchronously check an already-aborted
    // signal — it submits the request and aborts mid-flight. Mirror the
    // convention in StatsRepo so a caller that cancelled early always
    // gets a structured rejection.
    if (signal.aborted) {
      throw new ProviderError(`${where}: aborted before query started`, { cause: signal.reason });
    }
    let rs: Awaited<ReturnType<typeof ch.query>>;
    try {
      rs = await ch.query({
        query,
        query_params: params,
        format: 'JSON',
        abort_signal: signal,
      });
    } catch (err) {
      throw new ProviderError(`${where}: ClickHouse query failed`, { cause: err });
    }
    const parsed = EnvelopeSchema(rowSchema).safeParse(await rs.json());
    if (!parsed.success) {
      throw new ProviderError(`${where}: malformed ClickHouse response`, { cause: parsed.error });
    }
    return parsed.data.data;
  }

  return {
    async aggregateEvents(input) {
      const where = 'UsageRepo.aggregateEvents';
      const limit = validateWindow(where, input);

      // `{projectId:String}` is always bound; the empty string is the
      // "all projects" sentinel, so the filter is a parameter comparison
      // rather than string-built SQL (CLAUDE.md §8.4).
      return run(
        where,
        `
          SELECT project_id,
                 any(project_name)                          AS project_name,
                 provider,
                 model,
                 count()                                    AS request_count,
                 countIf(status = 'completed')              AS completed_count,
                 countIf(status = 'failed')                 AS failed_count,
                 countIf(status = 'timeout')                AS timeout_count,
                 toString(sum(cost_usd))                    AS table_priced_usd,
                 sum(is_unpriced)                           AS unpriced_count,
                 sum(input_tokens)                          AS input_tokens,
                 sum(output_tokens)                         AS output_tokens
          FROM request_events
          WHERE ts >= {startDate:DateTime64(3)}
            AND ts <  {endDate:DateTime64(3)}
            AND status IN ('completed', 'failed', 'timeout')
            AND ({projectId:String} = '' OR project_id = {projectId:String})
          GROUP BY project_id, provider, model
          ORDER BY request_count DESC
          LIMIT {limit:UInt32}
        `,
        {
          projectId: input.projectId ?? '',
          startDate: toClickHouseTimestamp(input.startDate),
          endDate: toClickHouseTimestamp(input.endDate),
          limit,
        },
        UsageEventRowSchema,
        makeSignal(input.signal),
      );
    },

    async aggregateCharges(input) {
      const where = 'UsageRepo.aggregateCharges';
      const limit = validateWindow(where, input);

      // FINAL is mandatory: `request_billing` is a ReplacingMergeTree
      // keyed on (project_id, fal_request_id) with `synced_at` as the
      // version. A re-synced request exists as two parts until a merge
      // collapses them, so a plain sum double-counts it. FINAL is the
      // correct-by-construction choice here; the row counts involved
      // (one per request, per window) do not justify the argMax rewrite.
      return run(
        where,
        `
          SELECT project_id,
                 provider,
                 endpoint                          AS model,
                 toString(sum(fal_cost_usd))       AS provider_reported_usd,
                 count()                           AS charged_count
          FROM request_billing FINAL
          WHERE billed_ts >= {startDate:DateTime64(3)}
            AND billed_ts <  {endDate:DateTime64(3)}
            AND ({projectId:String} = '' OR project_id = {projectId:String})
          GROUP BY project_id, provider, endpoint
          ORDER BY charged_count DESC
          LIMIT {limit:UInt32}
        `,
        {
          projectId: input.projectId ?? '',
          startDate: toClickHouseTimestamp(input.startDate),
          endDate: toClickHouseTimestamp(input.endDate),
          limit,
        },
        UsageChargeRowSchema,
        makeSignal(input.signal),
      );
    },
  };
}
