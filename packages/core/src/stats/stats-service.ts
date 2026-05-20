import { type Clock, type ProjectId, systemClock } from '@ai-gateway/shared';
import { Decimal } from 'decimal.js';
import type { RateLimitService } from '../auth/rate-limit-service.js';
import type { RedisClient } from '../cache/client.js';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { StatsRepo, StatsRow } from '../repositories/stats-repo.js';
import {
  STATS_PERIOD_MS,
  type StatsByModelEntry,
  type StatsPeriod,
  type StatsResponse,
  StatsResponseSchema,
} from './types.js';

/**
 * Read-only surface of `RateLimitService` the StatsService needs.
 * Narrow alias so tests can stub a single method without faking
 * the full rate-limiter — and so changes to other methods
 * (e.g. `consume`) can't accidentally break stats wiring.
 */
export type RateLimitReadOnly = Pick<RateLimitService, 'readOnlyCheck'>;

export interface StatsServiceOptions {
  readonly statsRepo: StatsRepo;
  readonly rateLimitService: RateLimitReadOnly;
  readonly redis: RedisClient;
  readonly metrics: MetricsRecorder;
  readonly clock?: Clock;
  readonly logger?: Logger;
  /**
   * Cache TTL in seconds. Default 60 — matches the §6.6 stale
   * budget and the dashboard refresh cadence operators use.
   * Stage 11 may tune via env if usage patterns shift.
   */
  readonly cacheTtlSec?: number;
  /**
   * Top-N cap for `by_model` rollup. Default 10. Everything
   * past the cap is folded into the synthetic `model: 'other'`
   * row. The CH query's LIMIT 1000 is a safety cap upstream;
   * THIS cap is the operator-facing presentation choice.
   */
  readonly topNModels?: number;
}

export interface GetStatsInput {
  /** Branded project id — matches `request.authContext.project.id`. */
  readonly projectId: ProjectId;
  /** Defaults to '24h' per §6.6 decision A. */
  readonly period?: StatsPeriod;
  /**
   * Per-project rate-limit override (`projects.rate_limit_rpm`).
   * `null` → `RateLimitService` falls back to its default. Echoed
   * into the response's `rate_limit.limit_rpm` so the operator
   * UI doesn't have to re-derive it.
   */
  readonly limitRpm: number | null;
  /**
   * Outer request-scope abort signal. Forwarded to the
   * ClickHouse query (composed with the per-call 10s timeout
   * inside `StatsRepo.aggregateByPeriod`). Does NOT cancel the
   * Redis cache lookup — that path is sub-millisecond and
   * doesn't need cancellation.
   */
  readonly signal?: AbortSignal;
}

const DEFAULT_CACHE_TTL_SEC = 60;
const DEFAULT_TOP_N = 10;
const OTHER_BUCKET_NAME = 'other';

/**
 * Orchestrates `/v1/stats/me`: cache → parallel CH + rate-limit
 * → JS aggregation → cache write. See ARCHITECTURE.md §6.6 for
 * the full contract.
 *
 * ## Cache semantics
 *
 * Single Redis key per (project_id, period) tuple, 60s TTL,
 * stores the full JSON-encoded response body. On read: JSON.parse
 * → Zod-validate via `StatsResponseSchema` → return on hit. On
 * corruption (invalid JSON or shape mismatch): DEL the key, log
 * warn, fall through to the DB path; clients never observe
 * garbage from cache (CLAUDE.md §4.3).
 *
 * ## Fail-open on Redis errors
 *
 * Both GET and SETEX are wrapped — Redis transient errors do NOT
 * fail the request:
 *   - GET error → log warn, treat as miss, query CH.
 *   - SETEX error → log warn, return the freshly-computed
 *     response. Worst case: next caller eats another CH query
 *     in 60s window.
 * Rationale: stats is read-only and the cache is a latency
 * optimization, not a correctness mechanism. ClickHouse is the
 * source of truth.
 *
 * ## Money math
 *
 * All monetary arithmetic uses `decimal.js`. `total_cost_usd` in
 * both `totals` and each `by_model` row is `.toFixed(4)` — four
 * decimal places matches the precision of `pricing.unit_price_usd`
 * stored in Postgres. NEVER use JS floats for money (CLAUDE.md
 * §4.3 banner).
 *
 * ## Ranking
 *
 * `by_model` is sorted by `request_count` DESC, top N kept, rest
 * folded into `model: 'other'`. **NOT cost-based ranking** —
 * decision D pinned in §6.6 (out of scope for Stage 10).
 */
export class StatsService {
  private readonly statsRepo: StatsRepo;
  private readonly rateLimitService: RateLimitReadOnly;
  private readonly redis: RedisClient;
  private readonly metrics: MetricsRecorder;
  private readonly clock: Clock;
  private readonly logger: Logger | undefined;
  private readonly cacheTtlSec: number;
  private readonly topNModels: number;

  constructor(options: StatsServiceOptions) {
    this.statsRepo = options.statsRepo;
    this.rateLimitService = options.rateLimitService;
    this.redis = options.redis;
    this.metrics = options.metrics;
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
    this.cacheTtlSec = options.cacheTtlSec ?? DEFAULT_CACHE_TTL_SEC;
    this.topNModels = options.topNModels ?? DEFAULT_TOP_N;
  }

  async getStats(input: GetStatsInput): Promise<StatsResponse> {
    const period: StatsPeriod = input.period ?? '24h';
    const cacheKey = `stats:${input.projectId}:${period}`;

    // 1) Cache read — fail-open. Hit returns immediately; miss /
    //    corruption / Redis error all fall through to the DB path.
    const cached = await this.tryReadCache(cacheKey, period);
    if (cached !== null) {
      this.metrics.inc('gateway_stats_cache_hits_total', { period });
      // Debug-level only — operators investigating a stale-stats
      // complaint can flip the log level and see whether the
      // response is coming from cache or live CH. projectId is safe
      // at debug log level (not in metrics labels).
      this.logger?.debug({ projectId: input.projectId, period, cacheKey }, 'stats: cache hit');
      return cached;
    }

    // Cache miss — explicit counter so the Grafana hit-ratio query
    // is a single divide instead of (total - hits) / total. Emitted
    // BEFORE the parallel fetch so an exception downstream doesn't
    // make the miss disappear from the metric.
    this.metrics.inc('gateway_stats_cache_misses_total', { period });

    // 2) Compute the sliding window. `endDate` is exclusive — the
    //    SQL filter is `ts < endDate` (half-open) per §6.6.
    const endDate = this.clock.now();
    const startDate = new Date(endDate.getTime() - STATS_PERIOD_MS[period]);

    // 3) Parallel: CH aggregation + Redis rate-limit count. These
    //    are independent; running serially would add 2-50ms for no
    //    reason. `Promise.all` short-circuits on the first reject —
    //    CH errors bubble up as ProviderError, RL errors bubble up
    //    as-is (RateLimitService doesn't wrap them; Stage 7's
    //    fail-closed plugin policy applies at the handler level).
    const [rows, rl] = await Promise.all([
      this.statsRepo.aggregateByPeriod({
        projectId: input.projectId,
        startDate,
        endDate,
        signal: input.signal,
      }),
      this.rateLimitService.readOnlyCheck({
        projectId: input.projectId,
        limitRpm: input.limitRpm,
      }),
    ]);

    // 4) JS aggregation.
    const response = this.assembleResponse({
      period,
      startDate,
      endDate,
      rows,
      currentRpm: rl.currentRpm,
      limitRpm: rl.limitRpm,
    });

    // 5) Cache write — best-effort. A failed SETEX doesn't fail
    //    the response; the operator just eats a redundant CH query
    //    on the next call within the TTL window.
    await this.tryWriteCache(cacheKey, response);

    return response;
  }

  private async tryReadCache(key: string, period: StatsPeriod): Promise<StatsResponse | null> {
    let raw: string | null;
    try {
      raw = await this.redis.get(key);
    } catch (err) {
      // Fail-open: Redis is unreachable / errored. Log + fall through
      // to DB. The metric is `gateway_stats_cache_errors_total` so
      // operators can spot a degraded-cache situation distinct from
      // a normal miss.
      this.logger?.warn({ err, key, period }, 'stats: redis GET failed; falling open to DB');
      this.metrics.inc('gateway_stats_cache_errors_total', { period, op: 'get' });
      return null;
    }
    if (raw === null) return null;

    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (err) {
      this.logger?.warn({ err, key, period }, 'stats: cache JSON parse failed; DELing');
      this.metrics.inc('gateway_stats_cache_corruption_total', { period });
      await this.tryDelete(key);
      return null;
    }

    const parsed = StatsResponseSchema.safeParse(json);
    if (!parsed.success) {
      this.logger?.warn(
        { key, period, issues: parsed.error.issues },
        'stats: cache shape mismatch; DELing',
      );
      this.metrics.inc('gateway_stats_cache_corruption_total', { period });
      await this.tryDelete(key);
      return null;
    }
    return parsed.data;
  }

  private async tryWriteCache(key: string, response: StatsResponse): Promise<void> {
    try {
      await this.redis.set(key, JSON.stringify(response), 'EX', this.cacheTtlSec);
    } catch (err) {
      this.logger?.warn(
        { err, key, period: response.period },
        'stats: redis SETEX failed; response still served',
      );
      this.metrics.inc('gateway_stats_cache_errors_total', {
        period: response.period,
        op: 'set',
      });
    }
  }

  private async tryDelete(key: string): Promise<void> {
    try {
      await this.redis.del(key);
    } catch (err) {
      // DEL failing isn't actionable from here — the TTL will
      // clean it up. Log only, do not bubble.
      this.logger?.warn({ err, key }, 'stats: corrupted cache DEL failed; ignoring');
    }
  }

  private assembleResponse(params: {
    readonly period: StatsPeriod;
    readonly startDate: Date;
    readonly endDate: Date;
    readonly rows: readonly StatsRow[];
    readonly currentRpm: number;
    readonly limitRpm: number;
  }): StatsResponse {
    // ---- Totals pass --------------------------------------------------
    // Single iteration: sum request_count, status breakdown,
    // total_cost_usd (Decimal), unpriced_count.
    let totalCount = 0;
    let totalUnpriced = 0;
    let totalCost = new Decimal(0);
    const byStatus: Record<'completed' | 'failed' | 'timeout', number> = {
      completed: 0,
      failed: 0,
      timeout: 0,
    };

    // ---- By-model pass (folded into the same loop) ------------------
    // Map preserves insertion order; sort comes after. We aggregate
    // across (status, model) → model, summing the per-status splits.
    const perModel = new Map<
      string,
      { requestCount: number; totalCost: Decimal; unpricedCount: number }
    >();

    for (const row of params.rows) {
      totalCount += row.request_count;
      totalUnpriced += row.unpriced_count;
      totalCost = totalCost.plus(row.total_cost_usd);
      byStatus[row.status] += row.request_count;

      const prev = perModel.get(row.model);
      if (prev === undefined) {
        perModel.set(row.model, {
          requestCount: row.request_count,
          totalCost: new Decimal(row.total_cost_usd),
          unpricedCount: row.unpriced_count,
        });
      } else {
        prev.requestCount += row.request_count;
        prev.totalCost = prev.totalCost.plus(row.total_cost_usd);
        prev.unpricedCount += row.unpriced_count;
      }
    }

    // Sort DESC by request_count, take top N, fold rest into "other".
    // Ties: stable-sort retains insertion order (CH already gave
    // us ORDER BY request_count DESC at the row level, so ties
    // within a model land predictably).
    const sorted = [...perModel.entries()].sort((a, b) => b[1].requestCount - a[1].requestCount);

    const top = sorted.slice(0, this.topNModels);
    const rest = sorted.slice(this.topNModels);

    const byModel: StatsByModelEntry[] = top.map(([model, v]) => ({
      model,
      request_count: v.requestCount,
      total_cost_usd: v.totalCost.toFixed(4),
      unpriced_count: v.unpricedCount,
    }));

    if (rest.length > 0) {
      let otherCount = 0;
      let otherUnpriced = 0;
      let otherCost = new Decimal(0);
      for (const [, v] of rest) {
        otherCount += v.requestCount;
        otherUnpriced += v.unpricedCount;
        otherCost = otherCost.plus(v.totalCost);
      }
      byModel.push({
        model: OTHER_BUCKET_NAME,
        request_count: otherCount,
        total_cost_usd: otherCost.toFixed(4),
        unpriced_count: otherUnpriced,
      });
    }

    return {
      period: params.period,
      period_start_utc: params.startDate.toISOString(),
      period_end_utc: params.endDate.toISOString(),
      totals: {
        request_count: totalCount,
        by_status: byStatus,
        total_cost_usd: totalCost.toFixed(4),
        unpriced_count: totalUnpriced,
      },
      by_model: byModel,
      rate_limit: {
        current_rpm: params.currentRpm,
        limit_rpm: params.limitRpm,
      },
    };
  }
}
