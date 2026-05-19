import {
  type ClickHouseConnection,
  ClickHouseStatsWriter,
  type DbClient,
  FalQueueProvider,
  FlushStatsJob,
  type Job,
  type Logger,
  type MetricsRecorder,
  PollStaleJobsJob,
  type RedisClient,
  Scheduler,
  type ShutdownLifecycle,
  createClickHouseClient,
  createDbClient,
  createPinoMetricsRecorder,
  createRedisClient,
  createRequestsRepo,
  schema,
} from '@ai-gateway/core';
import { systemClock } from '@ai-gateway/shared';
import { pino } from 'pino';
import type { WorkerConfig } from './config.js';

/**
 * Composition root for the worker process. Mirrors the gateway's
 * `buildAppFromConfig` (di.ts) in spirit — single function that
 * takes a parsed `WorkerConfig` and assembles every long-lived
 * service from infrastructure clients (Postgres, Redis, ClickHouse).
 *
 * ## Why a separate WorkerDeps type
 *
 * The gateway's `BuiltApp` is shaped around Fastify (`appOptions` is
 * a Fastify `AppOptions`). The worker has no Fastify; its surface is
 * a `Scheduler` plus the `ShutdownLifecycle` shared with gateway.
 * Distinct shapes, shared resources.
 *
 * ## ShutdownLifecycle reuse (DRY across both processes)
 *
 * `WorkerDeps.shutdown` is the SAME `ShutdownLifecycle` shape used
 * by the gateway's `registerShutdownHooks` (now living in core/).
 * Worker's `index.ts` walks it manually instead of delegating to
 * Fastify's onClose chain, but the underlying contract — what gets
 * closed and in what order — is identical to keep the two processes
 * symmetric.
 *
 * ## Schedule is NOT called here (signal-handler safety)
 *
 * `buildWorkerDeps` instantiates the scheduler and the jobs but does
 * NOT call `scheduler.schedule(...)`. Starting ticks before signal
 * handlers are installed would mean a SIGTERM arriving mid-build
 * could interrupt an in-flight tick without graceful drain. The
 * entry point (`index.ts`) installs signal handlers AS SOON AS
 * `buildWorkerDeps` returns, then iterates `deps.scheduledJobs` to
 * call `scheduler.schedule(...)` — the gap between handler install
 * and first tick is microseconds.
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
  /** Pino logger configured per `config.LOG_LEVEL`. */
  readonly logger: Logger;
  /**
   * Default Pino-backed recorder for MVP; Stage 11 swaps in a
   * Prometheus-backed recorder. Already wired into every Job +
   * the drainStatsBuffer shutdown helper, so the upgrade is a
   * single-line config change here.
   */
  readonly metrics: MetricsRecorder;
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
 * **Side effects on construction:** clients are connected, repos /
 * jobs are instantiated. Scheduler is created but no ticks run
 * until the entry point calls `scheduler.schedule(...)` per
 * `deps.scheduledJobs`.
 */
export function buildWorkerDeps(config: WorkerConfig): WorkerDeps {
  const logger: Logger = pino({
    level: config.LOG_LEVEL,
    serializers: {
      err: pinoStdErrorSerializer,
      // Pino auto-serializes the standard `err` field via its
      // default serializer; `cause` is non-standard. When any log
      // call passes `cause: someError`, this serializer captures
      // the chain so Sentry (Stage 11) sees the full provenance.
      cause: pinoStdErrorSerializer,
    },
  }) as unknown as Logger;
  const metrics = createPinoMetricsRecorder(logger);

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
    // Pin: wall-time budget ≤ interval so the next tick has room to
    // fire on cadence at idle. Under burst the scheduler's overlap
    // mutex handles it.
    wallTimeBudgetMs: config.WORKER_FLUSH_STATS_INTERVAL_MS,
    maxIterations: config.WORKER_FLUSH_STATS_MAX_ITERATIONS,
  });

  // Single FalQueueProvider per process — per-call apiKey is
  // resolved INSIDE the sweeper job (project.falApiKey ?? default).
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
    scheduler,
    scheduledJobs: [
      { job: flushStatsJob, intervalMs: config.WORKER_FLUSH_STATS_INTERVAL_MS },
      { job: pollStaleJobsJob, intervalMs: config.WORKER_POLL_STALE_INTERVAL_MS },
    ],
    shutdown: { db, redis, statsWriter },
  };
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
