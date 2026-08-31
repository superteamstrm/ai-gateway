import { WORKER_DEFAULTS } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import { z } from 'zod';

/**
 * Worker process configuration, parsed from env on startup.
 *
 * Mirrors the gateway's `loadConfig` pattern (Zod schema + `.safeParse`
 * + synchronous throw): every required value must be present at boot,
 * no on-the-fly fallbacks (CLAUDE.md §11).
 *
 * ## Why a separate schema from the gateway
 *
 * The two processes share some env (POSTGRES_URL, REDIS_URL,
 * FAL_API_KEY) but have non-overlapping subsets:
 *
 * - Gateway needs: PORT, HOST (HTTP listener).
 * - Worker needs: CLICKHOUSE_URL (drain target), the WORKER_* interval
 *   knobs.
 *
 * Sharing one schema would force the worker to error on missing
 * gateway-only vars (and vice versa). Keeping them split lets each
 * process fail fast on its OWN missing vars without false positives.
 *
 * Defaults come from `WORKER_DEFAULTS` (`packages/core/src/jobs/
 * defaults.ts`) so the env-schema defaults and the job-constructor
 * defaults can't drift — tests import the constants directly,
 * production reads through this config.
 */
const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),

  /**
   * Default fal.ai API key. Mandatory for the sweeper (which calls
   * fal pollStatus on rows whose project has no `fal_api_key`
   * override). Format: `<KEY_ID>:<SECRET>` exactly as fal provides.
   */
  FAL_API_KEY: z.string().min(1, 'FAL_API_KEY is required'),

  /**
   * fal **Admin** API key for the billing-sync job (TODO #40 — pulls
   * exact per-request cost from api.fal.ai/v1/models/billing-events).
   * Separate scope from FAL_API_KEY. Empty/unset → billing-sync is NOT
   * scheduled (worker still runs everything else). Empty-string
   * preprocess matches the GIT_SHA pattern so a Compose
   * `${FAL_ADMIN_API_KEY:-}` substitution can't crash boot.
   */
  FAL_ADMIN_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),

  /**
   * Pika API key. Empty/unset → the worker binds no `pika` provider, so
   * the stale-jobs sweeper cannot poll Pika rows and `pika-billing-settle`
   * is NOT scheduled. MUST mirror the gateway's PIKA_API_KEY: if the
   * gateway accepts pika submits and the worker has no key, pika rows are
   * swept as per-row errors and their charges are never settled.
   */
  PIKA_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),

  /**
   * Pika API base URL. MUST match the gateway's PIKA_BASE_URL. Empty-string
   * → undefined preprocess so a blank `PIKA_BASE_URL=` reads as "unset"
   * rather than as a malformed URL that crash-loops the worker at boot.
   */
  PIKA_BASE_URL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().url('PIKA_BASE_URL must be a valid URL').default('https://api.dev.pika.art'),
  ),

  /** Postgres connection string. Reads in-flight requests, updates statuses. */
  POSTGRES_URL: z.string().url('POSTGRES_URL must be a valid URL'),
  /** Redis connection string. Source of the stats:buffer drained into ClickHouse. */
  REDIS_URL: z.string().url('REDIS_URL must be a valid URL'),
  /** ClickHouse connection string. Target of the flush-stats drain. */
  CLICKHOUSE_URL: z.string().url('CLICKHOUSE_URL must be a valid URL'),

  /**
   * Interval between flush-stats ticks (ms). Soft cadence — under
   * burst the empty-buffer invariant inside the job (`FlushStatsJob`)
   * keeps draining and overlapping ticks are skipped by the
   * scheduler's mutex.
   */
  WORKER_FLUSH_STATS_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.flushStatsIntervalMs),
  /**
   * Hard cap on `drainOnce` iterations per flush-stats tick. Operator
   * tunable for burst protection — see `FlushStatsJob.maxIterations`
   * JSDoc.
   */
  WORKER_FLUSH_STATS_MAX_ITERATIONS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.flushStatsMaxIterations),
  /**
   * Wall-clock cap (ms) on a SINGLE flush-stats tick's drain loop.
   * Distinct from `WORKER_FLUSH_STATS_INTERVAL_MS` (the scheduler
   * cadence): the budget bounds how long one tick may drain a
   * backlog before yielding, so a stuck/large buffer can't block
   * graceful shutdown. Default 30s per `FlushStatsJob` JSDoc — must
   * be >= the interval to be meaningful. Previously this knob did
   * not exist and the job was wired to the 5s interval, silently
   * capping the documented 30s budget (review fix).
   */
  WORKER_FLUSH_STATS_WALL_TIME_BUDGET_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.flushStatsWallTimeBudgetMs),

  /**
   * Interval between poll-stale-jobs ticks (ms). Default 5 minutes —
   * primary status path stays the gateway's sync-poll; sweeper is the
   * safety net (ARCHITECTURE.md §10.4).
   */
  WORKER_POLL_STALE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.pollStaleIntervalMs),
  /**
   * `created_at` cutoff in ms for which rows the sweeper considers
   * stale. Rows newer than this are left to the route to sync-poll.
   */
  WORKER_POLL_STALE_THRESHOLD_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.pollStaleStaleThresholdMs),
  /**
   * Re-poll throttle in ms: rows polled inside this window are
   * skipped to avoid hammering fal with repeats.
   */
  WORKER_POLL_STALE_REPOLL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.pollStaleRePollThresholdMs),
  /**
   * Ancient-timeout threshold in ms: rows older than this since
   * `created_at` are marked `timeout` WITHOUT a fal call (saves an
   * API call on jobs everyone has given up on).
   */
  WORKER_POLL_STALE_TIMEOUT_AFTER_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.pollStaleAncientThresholdMs),
  /**
   * Hard cap on rows per sweeper tick. **Bumping this past 50 means
   * investigating root cause first** — a backlog past the cap is
   * usually a symptom, not a tuning problem (see TODO #28).
   */
  WORKER_POLL_STALE_LIMIT: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.pollStaleBatchLimit),

  /**
   * Interval between billing-sync ticks (ms). Default 5 min. Only used
   * when FAL_ADMIN_API_KEY is set (otherwise the job isn't scheduled).
   */
  WORKER_BILLING_SYNC_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.billingSyncIntervalMs),

  /**
   * Tick interval for `pika-billing-settle` — the deferred re-read of
   * Pika charges that were `pending` / `unavailable` when the job went
   * terminal. Only scheduled when PIKA_API_KEY is set.
   */
  WORKER_PIKA_SETTLE_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.pikaSettleIntervalMs),

  /**
   * TCP port for the Prometheus `/metrics` scrape target (Stage 11
   * §11.6). Default 9100. Set to 0 to pick a random ephemeral port
   * (tests only — production deployments must pin a known port for
   * Prometheus's static scrape config).
   *
   * Collision note: 9100 is the conventional `node_exporter` port.
   * If a host adds node_exporter alongside the worker, override
   * this to 9091 (pushgateway slot, which we don't use) or a
   * deployment-specific value.
   */
  WORKER_METRICS_PORT: z.coerce.number().int().nonnegative().max(65535).default(9100),

  /** Overall shutdown grace period in ms. */
  WORKER_SHUTDOWN_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.shutdownTimeoutMs),
  /** Sub-timeout for the stats drain phase of shutdown. */
  WORKER_SHUTDOWN_DRAIN_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(WORKER_DEFAULTS.shutdownDrainTimeoutMs),

  /**
   * Stage 11 observability switches. Same semantics as the
   * gateway's variant (see `packages/gateway/src/config.ts`):
   * `PROMETHEUS_METRICS=1` swaps the recorder + starts the
   * `/metrics` HTTP listener; `SENTRY_DSN` empty → no init,
   * non-empty → fail-fast on malformed URL.
   */
  PROMETHEUS_METRICS: z
    .enum(['0', '1', 'true', 'false'])
    .default('0')
    .transform((v) => v === '1' || v === 'true'),
  SENTRY_DSN: z.string().optional(),
  SENTRY_ENVIRONMENT: z.enum(['development', 'staging', 'production', 'test']).optional(),
  // Empty-string → undefined preprocess. See gateway's config.ts for
  // the full rationale (Compose `${GIT_SHA:-}` substitution produces
  // empty when GIT_SHA unset; `.min(1).optional()` rejects empty
  // string → boot-time crash. C2.2 fix for review pass 6 B.B-1).
  GIT_SHA: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
});

export type WorkerConfig = z.infer<typeof ConfigSchema>;

export function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid worker environment configuration:\n${JSON.stringify(parsed.error.format(), null, 2)}`,
    );
  }
  return parsed.data;
}
