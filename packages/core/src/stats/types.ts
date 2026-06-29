import { z } from 'zod';

/**
 * Runtime schema for events read off the `stats:buffer` Redis list.
 * Used by `ClickHouseStatsWriter.drainOnce` to validate parsed JSON
 * before passing it to the CH mapper (CLAUDE.md §4.3 — Redis is
 * external data, never bypass Zod). Malformed events are DELed from
 * the batch, the failure metric is incremented, and a sample of the
 * raw payload is logged.
 *
 * Field names mirror the camelCase `RequestEvent` type. The
 * `ClickHouseStatsWriter` converts to snake_case before INSERT.
 */
export const RequestEventSchema = z.object({
  /** ISO-8601 UTC timestamp of request completion. */
  ts: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  provider: z.string(),
  model: z.string(),
  endpoint: z.string(),
  status: z.string(),
  httpStatus: z.number(),
  latencyMs: z.number(),
  requestBytes: z.number(),
  responseBytes: z.number(),
  numImagesInput: z.number().optional(),
  numImagesOutput: z.number().optional(),
  /** Prompt/input token count for LLM chat (`/v1/chat/completions`). 0/absent
   * for image jobs. Maps to CH `input_tokens UInt32`. */
  inputTokens: z.number().optional(),
  /** Completion/output token count for LLM chat. 0/absent for image jobs.
   * Maps to CH `output_tokens UInt32`. */
  outputTokens: z.number().optional(),
  /** Decimal string from `PricingService.calculateCost`, or null if unpriced. */
  costUsd: z.string().nullable().optional(),
  /** Empty string when not priced. */
  costUnit: z.string(),
  /** 0 | 1 — matches ClickHouse `is_unpriced UInt8`. */
  isUnpriced: z.union([z.literal(0), z.literal(1)]),
  authSource: z.enum(['jwt', 'api_key']),
  /** Our internal request id (requests.id) — the id returned to the client
   * by /v1/queue/submit and used to poll status/result. Distinct from
   * `falRequestId` (fal's external id). '' for legacy rows before this field. */
  requestId: z.string().optional(),
  falRequestId: z.string(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
});

export type RequestEvent = Readonly<z.infer<typeof RequestEventSchema>>;

/**
 * Reasons recorded against `stats_emit_failed_total{reason}`. Bounded enum —
 * Prometheus cardinality discipline (see MetricsRecorder JSDoc).
 */
export type StatsEmitFailReason =
  | 'redis_timeout'
  | 'redis_error'
  | 'buffer_overflow'
  | 'serialization_error';

// ---------------------------------------------------------------------------
// /v1/stats/me — request/response contract (Stage 10)
// ---------------------------------------------------------------------------

/**
 * Sliding-window selector for `/v1/stats/me`. See ARCHITECTURE.md §6.6:
 *   - `24h` → `[now - 24h, now)`
 *   - `7d`  → `[now - 7 days, now)`
 *   - `30d` → `[now - 30 days, now)`
 *
 * **Sliding, NOT calendar-bounded** — distinct from the
 * `reconcile-enter-manual` job's UTC-month windowing. The
 * StatsService JSDoc + route handler pin this so a future
 * contributor doesn't accidentally graft calendar math onto
 * the period math.
 */
export const STATS_PERIODS = ['24h', '7d', '30d'] as const;
export type StatsPeriod = (typeof STATS_PERIODS)[number];
export const StatsPeriodSchema = z.enum(STATS_PERIODS);

/**
 * Per-status terminal counts. The set matches
 * `STATS_TERMINAL_STATUSES` in `stats-repo.ts` — non-terminal
 * (`queued`, `in_progress`) is excluded server-side by the SQL
 * filter. Sum of values exactly equals `totals.request_count`
 * (the §6.6 invariant; covered by unit tests).
 */
export const StatsByStatusSchema = z
  .object({
    completed: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    timeout: z.number().int().nonnegative(),
  })
  .strict();
export type StatsByStatus = z.infer<typeof StatsByStatusSchema>;

/**
 * One entry in `by_model[]`. `total_cost_usd` is a Decimal-
 * stringified value (`.toFixed(4)`) — never a JS float. The
 * `model: 'other'` row (if present) aggregates everything
 * beyond top-N; same shape, just a sentinel name. JSDoc on
 * the StatsService notes this contract.
 */
export const StatsByModelEntrySchema = z
  .object({
    model: z.string().min(1),
    request_count: z.number().int().nonnegative(),
    total_cost_usd: z.string(),
    unpriced_count: z.number().int().nonnegative(),
  })
  .strict();
export type StatsByModelEntry = z.infer<typeof StatsByModelEntrySchema>;

export const StatsTotalsSchema = z
  .object({
    request_count: z.number().int().nonnegative(),
    by_status: StatsByStatusSchema,
    total_cost_usd: z.string(),
    unpriced_count: z.number().int().nonnegative(),
  })
  .strict();
export type StatsTotals = z.infer<typeof StatsTotalsSchema>;

/**
 * Rate-limit echo embedded in the stats response. `current_rpm`
 * INCLUDES the current `/v1/stats/me` call (the consume() entry
 * landed in the ZSET via the rate-limit plugin BEFORE this
 * handler ran). See RateLimitReadOnlyCheckResult JSDoc.
 */
export const StatsRateLimitSchema = z
  .object({
    current_rpm: z.number().int().nonnegative(),
    limit_rpm: z.number().int().positive(),
  })
  .strict();
export type StatsRateLimit = z.infer<typeof StatsRateLimitSchema>;

/**
 * Public response contract for `GET /v1/stats/me`. Doubles as
 * the cache-payload schema: the StatsService Zod-validates
 * cache reads via this schema so corruption / version drift
 * can't leak garbage to clients (CLAUDE.md §4.3).
 */
export const StatsResponseSchema = z
  .object({
    period: StatsPeriodSchema,
    period_start_utc: z.string().datetime(),
    period_end_utc: z.string().datetime(),
    totals: StatsTotalsSchema,
    by_model: z.array(StatsByModelEntrySchema),
    rate_limit: StatsRateLimitSchema,
  })
  .strict();
export type StatsResponse = z.infer<typeof StatsResponseSchema>;

/**
 * Period → window length in milliseconds. Sliding-window math:
 * `startDate = endDate - PERIOD_MS[period]`. Frozen at module
 * load — these constants are part of the §6.6 contract.
 */
export const STATS_PERIOD_MS: Record<StatsPeriod, number> = {
  '24h': 24 * 60 * 60 * 1000,
  '7d': 7 * 24 * 60 * 60 * 1000,
  '30d': 30 * 24 * 60 * 60 * 1000,
};
