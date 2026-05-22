import {
  type ClickHouseConnection,
  ClickHouseStatsWriter,
  type DbClient,
  FalQueueProvider,
  FlushStatsJob,
  type Job,
  type Logger,
  type MetricsRecorder,
  type MetricsRegistry,
  PollStaleJobsJob,
  type RedisClient,
  Scheduler,
  type SentryHandle,
  type ShutdownLifecycle,
  createClickHouseClient,
  createDbClient,
  createPinoMetricsRecorder,
  createPrometheusMetricsRecorder,
  createRedisClient,
  createRequestsRepo,
  createSentryPinoStream,
  initSentry,
  schema,
} from '@ai-gateway/core';
import { systemClock } from '@ai-gateway/shared';
import { multistream, pino } from 'pino';
import type { WorkerConfig } from './config.js';

/**
 * Composition root for the worker process.
 *
 * Mirrors the gateway's `buildAppFromConfig` (di.ts):
 *   - Stage 11 observability switches: `PROMETHEUS_METRICS=1`
 *     swaps the recorder; `SENTRY_DSN` non-empty wires the
 *     pino-stream Sentry transport via `multistream`.
 *   - Both env vars are independent — either / both / neither
 *     are valid run modes.
 *
 * Distinct from the gateway's `BuiltApp` because the worker has no
 * Fastify surface: the assembly returns a `Scheduler` plus the
 * shared `ShutdownLifecycle` shape.
 */
export interface ScheduledJob {
  readonly job: Job;
  readonly intervalMs: number;
}

export interface WorkerDeps {
  /** Infrastructure clients owned by the worker process. */
  readonly db: DbClient<typeof schema>;
  readonly redis: RedisClient;
  readonly clickhouse: ClickHouseConnection;
  /** Pino logger — optionally multistream'd to Sentry. */
  readonly logger: Logger;
  /**
   * Recorder — pino-backed default, Prometheus-backed when
   * `PROMETHEUS_METRICS=1`. Threaded through every job +
   * statsWriter + provider; route the same shape regardless of
   * underlying transport.
   */
  readonly metrics: MetricsRecorder;
  /**
   * Prometheus registry, present only when `PROMETHEUS_METRICS=1`.
   * The worker's `index.ts` starts `startMetricsServer({ registry })`
   * when set; otherwise the /metrics listener is skipped.
   */
  readonly metricsRegistry?: MetricsRegistry;
  /**
   * Sentry handle for graceful shutdown. `gracefulShutdown()`
   * awaits `sentry.close(2000)` before tearing down infrastructure
   * to flush pending error events.
   */
  readonly sentry: SentryHandle;
  /**
   * Holds the per-job interval timers. Empty until entry point
   * schedules; idempotent stop via `scheduler.stop()` regardless.
   */
  readonly scheduler: Scheduler;
  /**
   * Jobs ready to be scheduled. Entry point iterates this after
   * installing signal handlers; bug-pin against accidentally
   * starting ticks too early.
   */
  readonly scheduledJobs: readonly ScheduledJob[];
  /**
   * SAME shape gateway's lifecycle.ts uses. Worker shutdown walks
   * this and the statsWriter is reused from the drain phase.
   */
  readonly shutdown: ShutdownLifecycle;
}

/**
 * Builds every worker dependency from a parsed `WorkerConfig`.
 *
 * Side effects:
 *   - Connects DB / Redis / ClickHouse clients.
 *   - Calls `Sentry.init` IFF `SENTRY_DSN` is set (initSentry
 *     handles the empty-DSN noop path).
 *   - Constructs the metrics recorder (Prometheus or pino debug
 *     depending on `PROMETHEUS_METRICS`).
 *   - Scheduler is created but no ticks run until the entry point
 *     calls `scheduler.schedule(...)` per `deps.scheduledJobs`.
 */
export function buildWorkerDeps(config: WorkerConfig): WorkerDeps {
  // ---- 1) Sentry first (fail-fast on malformed DSN) ------------------
  const sentry = initSentry({
    dsn: config.SENTRY_DSN,
    environment: config.SENTRY_ENVIRONMENT ?? mapNodeEnv(config.NODE_ENV),
    service: 'worker',
    release: config.GIT_SHA,
  });

  // ---- 2) Logger (multistream'd when Sentry enabled) -----------------
  const logger = buildWorkerLogger({
    level: config.LOG_LEVEL,
    sentryEnabled: sentry.enabled,
  });

  // ---- 3) Metrics recorder + optional registry ----------------------
  let metricsRegistry: MetricsRegistry | undefined;
  const metrics: MetricsRecorder = config.PROMETHEUS_METRICS
    ? (() => {
        const bundle = createPrometheusMetricsRecorder({ logger });
        metricsRegistry = bundle.registry;
        return bundle.recorder;
      })()
    : createPinoMetricsRecorder(logger);

  // ---- 4) Infrastructure + jobs (unchanged from Stage 8) -------------
  const db = createDbClient({ connectionString: config.POSTGRES_URL, schema });
  const redis = createRedisClient({ url: config.REDIS_URL });
  const clickhouse = createClickHouseClient({ url: config.CLICKHOUSE_URL });

  const requestsRepo = createRequestsRepo(db);

  const statsWriter = new ClickHouseStatsWriter({
    redis,
    clickhouse: clickhouse.client,
    metrics,
    logger,
  });

  const flushStatsJob = new FlushStatsJob({
    writer: statsWriter,
    logger,
    wallTimeBudgetMs: config.WORKER_FLUSH_STATS_INTERVAL_MS,
    maxIterations: config.WORKER_FLUSH_STATS_MAX_ITERATIONS,
  });

  const provider = new FalQueueProvider({ logger, metrics });

  const pollStaleJobsJob = new PollStaleJobsJob({
    requestsRepo,
    provider,
    defaultFalApiKey: config.FAL_API_KEY,
    clock: systemClock,
    logger,
    metrics,
    staleThresholdMs: config.WORKER_POLL_STALE_THRESHOLD_MS,
    rePollThresholdMs: config.WORKER_POLL_STALE_REPOLL_MS,
    ancientThresholdMs: config.WORKER_POLL_STALE_TIMEOUT_AFTER_MS,
    batchLimit: config.WORKER_POLL_STALE_LIMIT,
  });

  const scheduler = new Scheduler({ logger, metrics });

  return {
    db,
    redis,
    clickhouse,
    logger,
    metrics,
    metricsRegistry,
    sentry,
    scheduler,
    scheduledJobs: [
      { job: flushStatsJob, intervalMs: config.WORKER_FLUSH_STATS_INTERVAL_MS },
      { job: pollStaleJobsJob, intervalMs: config.WORKER_POLL_STALE_INTERVAL_MS },
    ],
    shutdown: { db, redis, statsWriter },
  };
}

function buildWorkerLogger(opts: { level: string; sentryEnabled: boolean }): Logger {
  const base = {
    level: opts.level,
    serializers: {
      err: pinoStdErrorSerializer,
      cause: pinoStdErrorSerializer,
    },
  };
  if (!opts.sentryEnabled) {
    return pino(base) as unknown as Logger;
  }
  const sentryStream = createSentryPinoStream();
  return pino(
    base,
    multistream([
      { level: 'trace', stream: process.stdout },
      { level: 'error', stream: sentryStream },
    ]),
  ) as unknown as Logger;
}

function mapNodeEnv(
  nodeEnv: 'development' | 'production' | 'test',
): 'development' | 'staging' | 'production' | 'test' {
  return nodeEnv;
}

/** Stripped-down pino error serializer — matches the gateway's shape. */
function pinoStdErrorSerializer(err: unknown): unknown {
  if (err instanceof Error) {
    return {
      type: err.name,
      message: err.message,
      stack: err.stack,
      ...(err.cause !== undefined ? { cause: pinoStdErrorSerializer(err.cause) } : {}),
    };
  }
  return err;
}
