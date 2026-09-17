import { NotFoundError, ValidationError } from '@ai-gateway/shared';
import { Decimal } from 'decimal.js';
import type { Logger } from '../observability/logger.js';
import type { ProjectIdentity, ProjectsRepo } from '../repositories/projects-repo.js';
import type { UsageChargeRow, UsageEventRow, UsageRepo } from '../repositories/usage-repo.js';
import type { UsageCost, UsageModelEntry, UsageProjectEntry, UsageResponse } from './types.js';

/**
 * Hard ceiling on the exported window. 366 days covers "last year"
 * including a leap year. The cap is not about ClickHouse struggling —
 * `request_events` is ORDER BY (project_id, ts) and partitioned monthly,
 * so a range scan is cheap — it is about a synchronous HTTP response:
 * an unbounded range invites a request that cannot finish inside the
 * 20s query timeout and gives the caller a 5xx instead of an answer.
 */
const MAX_WINDOW_DAYS = 366;
const MS_PER_DAY = 86_400_000;

/**
 * Failures that never reach ClickHouse, restated in every response. The
 * stats buffer is injected only into `QueueService` and `ChatService`;
 * the auth and rate-limit plugins reject before either runs.
 */
const COVERAGE_EXCLUDES: readonly string[] = [
  '401 — rejected authentication (bad/revoked key or JWT): never reaches analytics',
  '429 — rate-limited requests: never reaches analytics',
  '400 — request body rejected by the gateway before dispatch: never reaches analytics',
  'error_message is always empty by design — provider text can echo prompts (CLAUDE.md §6.3)',
];

export interface GetUsageInput {
  /**
   * Firebase audience identifying ONE project. Omit for every project —
   * the "one key, all applications" case.
   */
  readonly firebaseAud?: string;
  readonly startDate: Date;
  readonly endDate: Date;
  readonly signal?: AbortSignal;
}

export interface UsageServiceOptions {
  readonly usageRepo: UsageRepo;
  readonly projectsRepo: Pick<ProjectsRepo, 'findIdentityByFirebaseAud' | 'listIdentities'>;
  readonly logger?: Logger;
}

/** Groups rows by project id, preserving row order within each group. */
function groupBy<T>(rows: readonly T[], key: (row: T) => string): Map<string, T[]> {
  const out = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const bucket = out.get(k);
    if (bucket) bucket.push(row);
    else out.set(k, [row]);
  }
  return out;
}

function sumCost(tablePriced: Decimal, providerReported: Decimal): UsageCost {
  return {
    table_priced_usd: tablePriced.toFixed(),
    provider_reported_usd: providerReported.toFixed(),
    total_usd: tablePriced.plus(providerReported).toFixed(),
  };
}

/**
 * Assembles the admin usage export: resolve the project (or all of
 * them) in Postgres, pull the two ClickHouse aggregates in parallel, and
 * merge them per (provider, model).
 *
 * ## Why the two cost figures are ADDED
 *
 * They come from different mechanisms and never both apply to the same
 * request:
 *
 * - Gemini chat is synchronous — there is no job to bill afterwards, so
 *   it is priced from our CSV table into `request_events.cost_usd`.
 * - fal and Pika report their own charge, which lands in
 *   `request_billing` — and their `request_events.cost_usd` stays NULL
 *   because `ops/pricing/` carries no CSV for them.
 *
 * So the sum is total spend. Both components are reported separately as
 * well, so a consumer can always see which mechanism produced which part
 * rather than having to trust an opaque total.
 *
 * NO cache. `/v1/stats/me` caches on `stats:<project>:<period>` because
 * its key space is three values per project; an arbitrary millisecond-
 * precision range makes that unbounded, so a cache would take one write
 * per call for a guaranteed 0% hit rate — strictly worse than no cache.
 */
export class UsageService {
  private readonly usageRepo: UsageRepo;
  private readonly projectsRepo: Pick<ProjectsRepo, 'findIdentityByFirebaseAud' | 'listIdentities'>;
  private readonly logger: Logger | undefined;

  constructor(options: UsageServiceOptions) {
    this.usageRepo = options.usageRepo;
    this.projectsRepo = options.projectsRepo;
    this.logger = options.logger;
  }

  async getUsage(input: GetUsageInput): Promise<UsageResponse> {
    const { startDate, endDate } = input;
    if (endDate.getTime() <= startDate.getTime()) {
      throw new ValidationError(
        `"to" must be after "from" (got from=${startDate.toISOString()}, to=${endDate.toISOString()})`,
      );
    }
    const spanDays = (endDate.getTime() - startDate.getTime()) / MS_PER_DAY;
    if (spanDays > MAX_WINDOW_DAYS) {
      throw new ValidationError(
        `window must not exceed ${MAX_WINDOW_DAYS} days (got ${spanDays.toFixed(1)}); split the export into smaller ranges`,
      );
    }

    // 1. Resolve identities in Postgres. A single project is bound to a
    //    concrete id here, so the ClickHouse filter is never driven by
    //    raw caller input.
    const identities = await this.resolveIdentities(input.firebaseAud);
    const singleProjectId = input.firebaseAud !== undefined ? identities[0]?.id : undefined;

    // 2. Both aggregates in parallel — they are independent queries and
    //    the response needs both.
    const [events, charges] = await Promise.all([
      this.usageRepo.aggregateEvents({
        ...(singleProjectId !== undefined ? { projectId: singleProjectId } : {}),
        startDate,
        endDate,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
      this.usageRepo.aggregateCharges({
        ...(singleProjectId !== undefined ? { projectId: singleProjectId } : {}),
        startDate,
        endDate,
        ...(input.signal ? { signal: input.signal } : {}),
      }),
    ]);

    const eventsByProject = groupBy(events, (r) => r.project_id);
    const chargesByProject = groupBy(charges, (r) => r.project_id);

    let grandTable = new Decimal(0);
    let grandProvider = new Decimal(0);

    const projectEntries: UsageProjectEntry[] = identities.map((identity) => {
      const entry = this.buildProjectEntry(
        identity,
        eventsByProject.get(identity.id) ?? [],
        chargesByProject.get(identity.id) ?? [],
      );
      grandTable = grandTable.plus(entry.cost.table_priced_usd);
      grandProvider = grandProvider.plus(entry.cost.provider_reported_usd);
      return entry;
    });

    // A project_id present in ClickHouse but absent from Postgres means
    // the `projects` row was deleted while its analytics history remained.
    // Its spend is REAL, so it is reported — but in its own field rather
    // than inside `totals`, so `totals` stays exactly the sum of
    // `projects[]` and a consumer can verify the arithmetic. Folding it in
    // silently would make the two disagree with no way to tell why.
    const knownIds = new Set(identities.map((i) => i.id));
    const orphanIds = [
      ...new Set(
        [...eventsByProject.keys(), ...chargesByProject.keys()].filter((id) => !knownIds.has(id)),
      ),
    ].sort();

    let orphanTable = new Decimal(0);
    let orphanProvider = new Decimal(0);
    for (const id of orphanIds) {
      for (const e of eventsByProject.get(id) ?? []) {
        orphanTable = orphanTable.plus(e.table_priced_usd);
      }
      for (const c of chargesByProject.get(id) ?? []) {
        orphanProvider = orphanProvider.plus(c.provider_reported_usd);
      }
      this.logger?.warn(
        { event: 'usage_orphan_project', projectId: id },
        'usage export: analytics rows reference a project that no longer exists in Postgres',
      );
    }

    return {
      window: {
        from: startDate.toISOString(),
        to: endDate.toISOString(),
        events_filtered_on: 'request_events.ts',
        charges_filtered_on: 'request_billing.billed_ts',
      },
      projects: projectEntries,
      totals: sumCost(grandTable, grandProvider),
      ...(orphanIds.length > 0
        ? { orphaned: { project_ids: orphanIds, cost: sumCost(orphanTable, orphanProvider) } }
        : {}),
      coverage: { excludes: COVERAGE_EXCLUDES },
    };
  }

  private async resolveIdentities(firebaseAud?: string): Promise<readonly ProjectIdentity[]> {
    if (firebaseAud === undefined) {
      return this.projectsRepo.listIdentities();
    }
    const identity = await this.projectsRepo.findIdentityByFirebaseAud(firebaseAud);
    if (!identity) {
      // 404 rather than an empty 200: an unknown audience is a caller
      // mistake (typo, wrong environment), and an empty usage report is
      // indistinguishable from "this app had no traffic" — the worst
      // possible answer to give a billing consumer.
      throw new NotFoundError(`No project with firebase_aud ${JSON.stringify(firebaseAud)}`);
    }
    return [identity];
  }

  private buildProjectEntry(
    identity: ProjectIdentity,
    events: readonly UsageEventRow[],
    charges: readonly UsageChargeRow[],
  ): UsageProjectEntry {
    // Merge the two sides on (provider, model). A model can appear on
    // either side alone: chat models have no charge row, and a charge
    // whose event fell outside the window has no event row.
    const key = (provider: string, model: string) => `${provider} ${model}`;
    const merged = new Map<string, UsageModelEntry>();

    // ACCUMULATE rather than overwrite. Today the SQL groups by exactly
    // (project_id, provider, model), so one row per key is all that
    // arrives — but `set()` would make `by_model` under-report while the
    // project-level loop below still added every row, producing a payload
    // that disagreed with itself. Adding costs nothing and removes the
    // trap.
    for (const e of events) {
      const k = key(e.provider, e.model);
      const prev = merged.get(k);
      const table = new Decimal(prev?.table_priced_usd ?? 0).plus(e.table_priced_usd);
      const providerSoFar = new Decimal(prev?.provider_reported_usd ?? 0);
      merged.set(k, {
        provider: e.provider,
        model: e.model,
        request_count: (prev?.request_count ?? 0) + e.request_count,
        completed_count: (prev?.completed_count ?? 0) + e.completed_count,
        failed_count: (prev?.failed_count ?? 0) + e.failed_count,
        timeout_count: (prev?.timeout_count ?? 0) + e.timeout_count,
        input_tokens: (prev?.input_tokens ?? 0) + e.input_tokens,
        output_tokens: (prev?.output_tokens ?? 0) + e.output_tokens,
        table_priced_usd: table.toFixed(),
        provider_reported_usd: providerSoFar.toFixed(),
        total_usd: table.plus(providerSoFar).toFixed(),
      });
    }

    for (const c of charges) {
      const k = key(c.provider, c.model);
      const existing = merged.get(k);
      const provider = new Decimal(existing?.provider_reported_usd ?? 0).plus(
        c.provider_reported_usd,
      );
      if (existing) {
        merged.set(k, {
          ...existing,
          provider_reported_usd: provider.toFixed(),
          total_usd: new Decimal(existing.table_priced_usd).plus(provider).toFixed(),
        });
      } else {
        merged.set(k, {
          provider: c.provider,
          model: c.model,
          request_count: 0,
          completed_count: 0,
          failed_count: 0,
          timeout_count: 0,
          input_tokens: 0,
          output_tokens: 0,
          table_priced_usd: '0',
          provider_reported_usd: provider.toFixed(),
          total_usd: provider.toFixed(),
        });
      }
    }

    const byModel = [...merged.values()].sort((a, b) => b.request_count - a.request_count);

    let table = new Decimal(0);
    let providerReported = new Decimal(0);
    let total = 0;
    let completed = 0;
    let failed = 0;
    let timeout = 0;
    let uncosted = 0;
    for (const e of events) {
      table = table.plus(e.table_priced_usd);
      total += e.request_count;
      completed += e.completed_count;
      failed += e.failed_count;
      timeout += e.timeout_count;
      uncosted += e.unpriced_count;
    }
    for (const c of charges) {
      providerReported = providerReported.plus(c.provider_reported_usd);
      // A request the provider DID bill is not uncosted, whatever our
      // own price table thought. Without this correction the figure
      // would report essentially all queue traffic as uncosted, since
      // `ops/pricing/` carries no CSV for fal or Pika.
      uncosted -= c.charged_count;
    }

    return {
      project_id: identity.id,
      project_name: identity.name,
      firebase_aud: identity.firebaseAud,
      status: identity.status,
      requests: {
        total,
        completed,
        failed,
        timeout,
        uncosted: Math.max(0, uncosted),
      },
      cost: sumCost(table, providerReported),
      by_model: byModel,
    };
  }
}
