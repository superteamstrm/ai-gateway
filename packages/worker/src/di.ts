import {
  BillingSyncJob,
  type ClickHouseConnection,
  ClickHouseStatsWriter,
  type DbClient,
  FalAccountProvider,
  FalQueueProvider,
  FlushStatsJob,
  type Job,
  type Logger,
  type MetricsRecorder,
  type MetricsRegistry,
  PikaBillingSettleJob,
  PikaQueueProvider,
  PollStaleJobsJob,
  PricingService,
  type ProviderBinding,
  ProviderRegistry,
  type RedisClient,
  Scheduler,
  type SentryHandle,
  type ShutdownLifecycle,
  StatsBuffer,
  createClickHouseClient,
  createDbClient,
  createPinoMetricsRecorder,
  createPricingRepo,
  createPrometheusMetricsRecorder,
  createRedisClient,
  createRequestBillingRepo,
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
    wallTimeBudgetMs: config.WORKER_FLUSH_STATS_WALL_TIME_BUDGET_MS,
    maxIterations: config.WORKER_FLUSH_STATS_MAX_ITERATIONS,
  });

  const provider = new FalQueueProvider({ logger, metrics });

  // Provider registry — mirrors the gateway's. The sweeper polls rows for
  // WHICHEVER provider submitted them, so a worker missing a binding the
  // gateway has would turn every such row into a per-row sweeper error.
  const providerBindings = new Map<string, ProviderBinding>([
    [
      'fal',
      {
        provider,
        defaultApiKey: config.FAL_API_KEY,
        resolveProjectKey: (project) => project.falApiKey,
      },
    ],
  ]);
  if (config.PIKA_API_KEY) {
    providerBindings.set('pika', {
      provider: new PikaQueueProvider({
        baseUrl: config.PIKA_BASE_URL,
        logger,
        metrics,
      }),
      defaultApiKey: config.PIKA_API_KEY,
    });
  }
  const providers = new ProviderRegistry(providerBindings);
  logger.info({ enabledProviders: providers.enabled() }, 'worker provider registry built');

  // Analytics producer for the sweeper (TODO #50): records a per-project
  // `request_events` row for requests a client never polled to
  // completion. Pushes to the SAME Redis `stats:buffer` the flush-stats
  // job drains — produce + consume on one list is fine.
  const pricingService = new PricingService({
    pricingRepo: createPricingRepo(db),
    redis,
    metrics,
    logger,
  });
  const statsBuffer = new StatsBuffer({ redis, metrics });

  const pollStaleJobsJob = new PollStaleJobsJob({
    requestsRepo,
    providers,
    clock: systemClock,
    logger,
    metrics,
    staleThresholdMs: config.WORKER_POLL_STALE_THRESHOLD_MS,
    rePollThresholdMs: config.WORKER_POLL_STALE_REPOLL_MS,
    ancientThresholdMs: config.WORKER_POLL_STALE_TIMEOUT_AFTER_MS,
    batchLimit: config.WORKER_POLL_STALE_LIMIT,
    pricingService,
    statsBuffer,
  });

  const scheduler = new Scheduler({ logger, metrics });

  const scheduledJobs: ScheduledJob[] = [
    { job: flushStatsJob, intervalMs: config.WORKER_FLUSH_STATS_INTERVAL_MS },
    { job: pollStaleJobsJob, intervalMs: config.WORKER_POLL_STALE_INTERVAL_MS },
  ];

  // billing-sync is opt-in: only scheduled when FAL_ADMIN_API_KEY is set
  // (TODO #40 — pulls fal's exact per-request cost from the
  // billing-events platform API into ClickHouse `request_billing`).
  if (config.FAL_ADMIN_API_KEY) {
    const billingSyncJob = new BillingSyncJob({
      requestsRepo,
      billingRepo: createRequestBillingRepo({ clickhouse: clickhouse.client }),
      accountProvider: new FalAccountProvider({
        adminApiKey: config.FAL_ADMIN_API_KEY,
        metrics,
      }),
      clock: systemClock,
      logger,
    });
    scheduledJobs.push({
      job: billingSyncJob,
      intervalMs: config.WORKER_BILLING_SYNC_INTERVAL_MS,
    });
  } else {
    logger.info('billing-sync NOT scheduled — FAL_ADMIN_API_KEY is unset');
  }

  // pika-billing-settle is opt-in on PIKA_API_KEY. It only re-reads
  // charges Pika reported as not-yet-durable — the common case is already
  // captured inline on the terminal poll, so most ticks are no-op skips.
  if (config.PIKA_API_KEY) {
    const pikaSettleJob = new PikaBillingSettleJob({
      requestsRepo,
      billingRepo: createRequestBillingRepo({ clickhouse: clickhouse.client }),
      providers,
      clock: systemClock,
      logger,
      metrics,
    });
    scheduledJobs.push({
      job: pikaSettleJob,
      intervalMs: config.WORKER_PIKA_SETTLE_INTERVAL_MS,
    });
  } else {
    logger.info('pika-billing-settle NOT scheduled — PIKA_API_KEY is unset');
  }

  return {
    db,
    redis,
    clickhouse,
    logger,
    metrics,
    metricsRegistry,
    sentry,
    scheduler,
    scheduledJobs,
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

/**
 * Maps `NODE_ENV` to a Sentry environment tag — see the matching
 * helper in `packages/gateway/src/di.ts` for the full rationale
 * (identity today, deliberate divergence point for Stage 12+
 * topology refinement). Kept per-service rather than extracted to
 * core so the two processes can evolve independently if Stage 12
 * canary semantics differ between gateway and worker.
 */
function mapNodeEnv(
  nodeEnv: 'development' | 'production' | 'test',
): 'development' | 'staging' | 'production' | 'test' {
  return nodeEnv;
}

/**
 * Pino error serializer for the worker process.
 *
 * Hand-rolled rather than reused from pino's `stdSerializers.err`
 * because the worker builds pino EXTERNALLY (not through Fastify),
 * so the gateway's trick of mapping `cause: stdSerializers.err`
 * via Fastify's `serializers` option doesn't apply here.
 *
 * **MUST stay structurally compatible with the gateway's
 * `defaultLogSerializers` in `packages/gateway/src/app.ts`.** Both
 * paths produce the same `{ type, message, stack, cause }` shape
 * because:
 *   - The Sentry pino-stream transport (`core/observability/
 *     sentry.ts`) inflates this shape back into an Error via
 *     `inflateError()` and forwards to Sentry. A shape divergence
 *     between the two services would mean Sentry sees structurally
 *     different errors depending on which process emitted them.
 *   - The pino log format docs CLAUDE.md §6.2 + the operator
 *     runbook reference fields by name.
 *
 * Cross-service grep: `pinoStdErrorSerializer` (worker) +
 * `defaultLogSerializers` (gateway, app.ts:42).
 */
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
