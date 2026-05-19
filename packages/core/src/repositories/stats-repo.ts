import type { ClickHouseClient } from '@clickhouse/client';
import { type ProjectId, ProviderError, ValidationError } from '@ai-gateway/shared';
import { z } from 'zod';

/**
 * Bounded set of terminal statuses that the stats endpoint cares
 * about. These are the lifecycle states where fal billed for the
 * inference work (per §8.4): `queued` and `in_progress` are non-
 * terminal and not billable, so the SQL filter excludes them.
 */
export const STATS_TERMINAL_STATUSES = ['completed', 'failed', 'timeout'] as const;
export type StatsTerminalStatus = (typeof STATS_TERMINAL_STATUSES)[number];

/**
 * One aggregation row from `GROUP BY status, model`. Numeric
 * fields come back from ClickHouse as STRINGS (Decimal /
 * UInt64 wire representation); we `z.coerce.number()` for counts
 * and keep `total_cost_usd` as a string so Decimal.js can
 * round-trip without precision loss.
 *
 * The `.strict()` shape catches accidental field drift (CH
 * adding a column to the SELECT we forgot to handle) — Zod
 * rejects unknown keys rather than silently dropping them.
 */
const StatsRowSchema = z
  .object({
    status: z.enum(STATS_TERMINAL_STATUSES),
    model: z.string().min(1),
    request_count: z.coerce.number().int().nonnegative(),
    /**
     * Sum of `cost_usd` across the group. ClickHouse `format: 'JSON'`
     * serializes:
     *   - Decimal columns → string (precision-preserving)
     *   - Float64 columns → number
     *   - All-NULL group → null
     * We accept all three and normalize to a numeric string so
     * downstream Decimal.js arithmetic round-trips without
     * precision loss. NULL → '0' so callers never special-case it.
     */
    total_cost_usd: z
      .union([z.string(), z.number(), z.null()])
      .transform((v) => {
        if (v === null) return '0';
        if (typeof v === 'number') return v.toString();
        return v;
      }),
    unpriced_count: z.coerce.number().int().nonnegative(),
  })
  .strict();

export type StatsRow = z.infer<typeof StatsRowSchema>;

/**
 * Zod schema for the ClickHouse response wrapping the rows.
 * Permissive on outer envelope (CH may add metadata fields
 * across versions) — `.passthrough()` lets unknown keys ride
 * along without breaking parsing.
 */
const StatsResponseSchema = z
  .object({
    data: z.array(StatsRowSchema),
  })
  .passthrough();

export interface AggregateByPeriodInput {
  readonly projectId: ProjectId;
  /** UTC start, inclusive. */
  readonly startDate: Date;
  /** UTC end, exclusive. Half-open window per §6.6. */
  readonly endDate: Date;
  /**
   * Hard cap on returned rows. Default 1000 — see §6.6 "safety
   * cap" rationale. Distinct models per project rarely exceed
   * 100; the cap defends against pathological inputs without
   * artificially throttling normal usage.
   */
  readonly limit?: number;
  /**
   * Outer AbortSignal (request scope / shutdown). Composed with
   * the per-call 10s timeout via `AbortSignal.any`; whichever
   * fires first aborts the underlying CH query.
   */
  readonly signal?: AbortSignal;
}

const DEFAULT_LIMIT = 1000;
const QUERY_TIMEOUT_MS = 10_000;

export interface StatsRepo {
  /**
   * Aggregates `request_events` for the given (project, window)
   * with `GROUP BY status, model`. Filters to terminal statuses
   * only (completed / failed / timeout). Returns empty array
   * when the window is empty — NEVER throws on zero rows.
   *
   * ## SQL contract (load-bearing — see §6.6)
   *
   * ```sql
   * SELECT status, model,
   *        count() AS request_count,
   *        sum(cost_usd) AS total_cost_usd,
   *        sum(is_unpriced) AS unpriced_count
   * FROM request_events
   * WHERE project_id = {projectId:String}
   *   AND ts >= {startDate:DateTime64(3)}
   *   AND ts <  {endDate:DateTime64(3)}
   *   AND status IN ('completed', 'failed', 'timeout')
   * GROUP BY status, model
   * ORDER BY request_count DESC
   * LIMIT 1000
   * ```
   *
   * - `project_id` placeholder uses `{name:Type}` form so
   *   ClickHouse drives parameter substitution server-side
   *   (no SQL-injection surface even if `projectId` is
   *   somehow tainted upstream).
   * - `ts >= startDate AND ts < endDate` is half-open per the
   *   §8.4 + §6.6 calendar/window contract. A row exactly at
   *   `endDate` belongs to the NEXT period.
   * - `sum(cost_usd)` natively skips NULL — events with
   *   `is_unpriced=1` contribute 0 to total but are counted
   *   separately via `sum(is_unpriced)`.
   * - `LIMIT 1000` is a safety cap; the StatsService takes
   *   top 10 + "other" anyway.
   * - `ORDER BY request_count DESC` aligns with the
   *   "top N by request_count" ranking convention pinned in
   *   §6.6 (NOT by cost_usd).
   *
   * ## Timeout
   *
   * Per-query 10s wall-clock timeout via `AbortSignal.timeout`.
   * Composed with the optional outer `input.signal` via
   * `AbortSignal.any` — request-scope cancellation OR slow CH
   * both abort the query. On timeout: throws `ProviderError`
   * with `cause` set to the AbortError (so the StatsService can
   * surface a structured failure rather than the route layer
   * hitting a generic 5xx).
   *
   * ## Empty result
   *
   * CH always returns 1 row for a zero-match aggregate (the
   * outer envelope with `data: []`). Empty `data` → return
   * empty array. The StatsService computes zero totals from
   * an empty array; no special "no events" handler needed.
   */
  aggregateByPeriod(input: AggregateByPeriodInput): Promise<readonly StatsRow[]>;
}

export interface StatsRepoOptions {
  readonly clickhouse: ClickHouseClient;
}

export function createStatsRepo(options: StatsRepoOptions): StatsRepo {
  const ch = options.clickhouse;
  return {
    async aggregateByPeriod(input) {
      const limit = input.limit ?? DEFAULT_LIMIT;
      if (!Number.isSafeInteger(limit) || limit < 1) {
        throw new ValidationError(
          `StatsRepo.aggregateByPeriod: limit must be a positive integer, got ${String(limit)}`,
        );
      }
      if (input.endDate.getTime() <= input.startDate.getTime()) {
        throw new ValidationError(
          `StatsRepo.aggregateByPeriod: endDate must be after startDate (got start=${input.startDate.toISOString()}, end=${input.endDate.toISOString()})`,
        );
      }

      // Compose request-scope signal with per-call timeout.
      // Whichever fires first aborts the CH query.
      const timeoutSignal = AbortSignal.timeout(QUERY_TIMEOUT_MS);
      const abortSignal = input.signal
        ? AbortSignal.any([input.signal, timeoutSignal])
        : timeoutSignal;

      // ClickHouse expects DateTime64(3) as 'YYYY-MM-DD HH:MM:SS.sss'
      // — same conversion the stats writer uses (Stage 3 writer.ts).
      // ISO `T` separator + `Z` suffix aren't parsed by the
      // DateTime64 binding without a best-effort cast.
      const startStr = toClickHouseTimestamp(input.startDate);
      const endStr = toClickHouseTimestamp(input.endDate);

      // @clickhouse/client doesn't synchronously check a pre-aborted
      // signal — it submits the HTTP request and only aborts mid-
      // flight. Mirror that behavior at the boundary so callers
      // always get a structured rejection when cancellation has
      // already fired (request shutdown, client disconnect).
      if (abortSignal.aborted) {
        throw new ProviderError(
          `StatsRepo.aggregateByPeriod: aborted before query started`,
          { cause: abortSignal.reason },
        );
      }

      let rs: Awaited<ReturnType<typeof ch.query>>;
      try {
        rs = await ch.query({
          query: `
            SELECT status, model,
                   count() AS request_count,
                   sum(cost_usd) AS total_cost_usd,
                   sum(is_unpriced) AS unpriced_count
            FROM request_events
            WHERE project_id = {projectId:String}
              AND ts >= {startDate:DateTime64(3)}
              AND ts <  {endDate:DateTime64(3)}
              AND status IN ('completed', 'failed', 'timeout')
            GROUP BY status, model
            ORDER BY request_count DESC
            LIMIT {limit:UInt32}
          `,
          query_params: {
            projectId: input.projectId,
            startDate: startStr,
            endDate: endStr,
            limit,
          },
          format: 'JSON',
          abort_signal: abortSignal,
        });
      } catch (err) {
        // Wrap CH client errors in ProviderError so the route /
        // service layer doesn't need to depend on @clickhouse/client
        // error types.
        throw new ProviderError(
          `StatsRepo.aggregateByPeriod: ClickHouse query failed`,
          { cause: err },
        );
      }

      const json = (await rs.json()) as unknown;
      const parsed = StatsResponseSchema.safeParse(json);
      if (!parsed.success) {
        // Schema drift — CH returned a shape we don't recognize.
        // Surface as ProviderError so caller logs include the
        // Zod issue list via `cause`.
        throw new ProviderError(
          `StatsRepo.aggregateByPeriod: malformed ClickHouse response`,
          { cause: parsed.error },
        );
      }
      return parsed.data.data;
    },
  };
}

/**
 * Converts an ISO-8601 UTC Date into the
 * `YYYY-MM-DD HH:MM:SS.sss` form that ClickHouse `DateTime64(3)`
 * parses natively. Mirrors the helper in `stats/writer.ts`.
 */
function toClickHouseTimestamp(d: Date): string {
  return d.toISOString().replace('T', ' ').replace(/Z$/, '');
}
