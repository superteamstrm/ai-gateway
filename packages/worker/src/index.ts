import { drainStatsBufferWithTimeout, installSignalHandlers } from '@ai-gateway/core';
import { loadWorkerConfig } from './config.js';
import { type WorkerDeps, buildWorkerDeps } from './di.js';
import { pingInfrastructure } from './health-check.js';
import { type MetricsServer, startMetricsServer } from './metrics-server.js';

/**
 * Worker process entry point. Boot sequence:
 *
 *   1. loadWorkerConfig() — parse env via Zod; throws on missing.
 *   2. buildWorkerDeps(config) — instantiate clients + jobs +
 *      scheduler. NO ticks running yet (see `WorkerDeps` JSDoc).
 *   3. pingInfrastructure(deps) — eager parallel ping of db /
 *      redis / clickhouse. Fast-fail in deployment loop instead of
 *      "running but always failing" pod state. See health-check.ts.
 *   4. installSignalHandlers — wire SIGTERM/SIGINT to gracefulShutdown.
 *      A signal arriving BEFORE this line interrupts the process
 *      without graceful drain. That's acceptable: between step 1 and
 *      this line, no scheduled work is running, so there's nothing
 *      to drain. (Per Stage 8 C4 review: "до этого SIGTERM прерывает
 *      процесс без graceful — это OK, ещё ничего не работает.")
 *   5. Schedule jobs — ticks start firing. Gap between handler
 *      install and first tick is microseconds.
 *   6. Worker idles, scheduler ticks until SIGTERM.
 *
 * ## Top-level try/catch (load-bearing)
 *
 * The whole sequence is wrapped in `try / catch (err)`. Without it,
 * a startup failure (bad config, db down at connect time, etc.)
 * surfaces as `UnhandledPromiseRejection` and leaves zombie
 * connections behind — painful in a Kubernetes deployment loop
 * where the same broken pod restarts every few seconds.
 *
 * On catch:
 *   - Log to either the constructed logger (preferred) or
 *     `console.error` if we failed before `buildWorkerDeps`
 *     returned.
 *   - Run `attemptCleanup(maybeDeps)` to close whatever connections
 *     DID open. Each step is independently try/caught — one cleanup
 *     failure doesn't prevent the others.
 *   - `process.exit(1)` so the deployment loop sees a non-zero
 *     status code immediately.
 *
 * ## Graceful shutdown sequence (mirrors gateway's onClose LIFO)
 *
 *   scheduler.stop()         → wait for in-flight ticks to finish
 *   drainStatsBufferWithTimeout → flush stats:buffer (sub-timeout)
 *   clickhouse.close()       → close ClickHouse client
 *   redis.quit()             → close Redis (drainer needed it)
 *   db.close()               → close Postgres pool last
 *
 * Each step is wrapped in try/catch — failure in one step is logged
 * but does NOT prevent the others from running. Mirrors the
 * gateway's per-hook isolation in `registerShutdownHooks`.
 */
async function main(): Promise<void> {
  // Outer try captures EVERYTHING from config-parse onwards.
  // `maybeDeps` stays undefined if we fail before buildWorkerDeps
  // returns; `attemptCleanup` handles either shape.
  let maybeDeps: WorkerDeps | undefined;
  let maybeMetricsServer: MetricsServer | undefined;
  try {
    const config = loadWorkerConfig();
    maybeDeps = buildWorkerDeps(config);
    const deps = maybeDeps;

    deps.logger.info(
      {
        jobs: deps.scheduledJobs.map((e) => ({ name: e.job.name, intervalMs: e.intervalMs })),
        shutdownTimeoutMs: config.WORKER_SHUTDOWN_TIMEOUT_MS,
        prometheusEnabled: deps.metricsRegistry !== undefined,
        sentryEnabled: deps.sentry.enabled,
      },
      'Worker starting',
    );

    await pingInfrastructure(deps);
    deps.logger.info('Worker infrastructure ping ok (db, redis, clickhouse)');

    // Stage 11: bring up the Prometheus scrape target BEFORE ticking
    // jobs. The first scrape after deploy then sees the zero-baseline
    // metric inventory before any work has happened (Grafana panels
    // render correctly from t0). Skipped when PROMETHEUS_METRICS=0.
    if (deps.metricsRegistry !== undefined) {
      maybeMetricsServer = await startMetricsServer({
        registry: deps.metricsRegistry,
        port: config.WORKER_METRICS_PORT,
        logger: deps.logger,
      });
    }

    installSignalHandlers({
      onShutdown: async (signal) => {
        deps.logger.info({ signal }, 'Worker shutdown sequence starting');
        await gracefulShutdown(deps, maybeMetricsServer, config.WORKER_SHUTDOWN_DRAIN_TIMEOUT_MS);
      },
      timeoutMs: config.WORKER_SHUTDOWN_TIMEOUT_MS,
      logger: deps.logger,
    });

    for (const { job, intervalMs } of deps.scheduledJobs) {
      deps.scheduler.schedule({ job, intervalMs });
    }

    deps.logger.info(
      {
        scheduledJobs: deps.scheduledJobs.length,
      },
      'Worker ready — scheduler running',
    );

    // Worker has no HTTP listener for business routes — the metrics
    // listener (when enabled) keeps the event loop alive on its own.
    // When metrics is disabled, the running interval timers
    // (created by Scheduler.schedule via setInterval) are .unref()'d,
    // so we explicitly keep the event loop alive with this
    // never-resolving promise.
    await new Promise<void>(() => {
      // Intentionally never resolves. installSignalHandlers handles exit.
    });
  } catch (err) {
    // Prefer the structured logger if we have one; fall back to
    // console.error for pre-logger failures (Zod throw in
    // loadWorkerConfig, pino constructor failure).
    if (maybeDeps?.logger) {
      maybeDeps.logger.fatal(
        { err, cause: err },
        'Worker startup failed — cleaning up and exiting 1',
      );
    } else {
      console.error('[worker] startup failed before logger ready:', err);
    }
    await attemptCleanup(maybeDeps, maybeMetricsServer);
    process.exit(1);
  }
}

/**
 * Best-effort partial cleanup for the startup-failure path. Closes
 * any subset of clients that were constructed, swallowing per-step
 * errors so we always reach `process.exit(1)`.
 */
async function attemptCleanup(
  deps: WorkerDeps | undefined,
  metricsServer: MetricsServer | undefined,
): Promise<void> {
  if (!deps) return;
  // Scheduler may have ticks running if we crashed between
  // schedule() and the steady state; stop them first so a stray
  // tick doesn't fire mid-cleanup.
  try {
    await deps.scheduler.stop();
  } catch {
    // intentional: cleanup path, can't surface usefully
  }
  // Flush Sentry events before tearing down the network — same
  // ordering as gracefulShutdown.
  try {
    await deps.sentry.close(1000);
  } catch {
    // intentional
  }
  if (metricsServer) {
    try {
      await metricsServer.close();
    } catch {
      // intentional
    }
  }
  try {
    await deps.clickhouse.close();
  } catch {
    // intentional
  }
  if (deps.shutdown.redis) {
    try {
      await deps.shutdown.redis.quit();
    } catch {
      // intentional
    }
  }
  if (deps.shutdown.db) {
    try {
      await deps.shutdown.db.close();
    } catch {
      // intentional
    }
  }
}

async function gracefulShutdown(
  deps: WorkerDeps,
  metricsServer: MetricsServer | undefined,
  drainTimeoutMs: number,
): Promise<void> {
  // 1. Stop new ticks AND await any in-flight tick.
  try {
    await deps.scheduler.stop();
  } catch (err) {
    deps.logger.error({ err, source: 'shutdown.scheduler' }, 'scheduler.stop() failed');
  }

  // 2. Drain the stats buffer. Sub-timeout so a stuck Redis can't
  //    consume the entire outer shutdown budget. Reuses the same
  //    core helper the gateway's onClose chain uses.
  if (deps.shutdown.statsWriter) {
    try {
      await drainStatsBufferWithTimeout({
        writer: deps.shutdown.statsWriter,
        timeoutMs: drainTimeoutMs,
        metrics: deps.metrics,
        logger: deps.logger,
      });
    } catch (err) {
      deps.logger.error({ err, source: 'shutdown.stats' }, 'statsWriter drain raised unexpectedly');
    }
  }

  // 3. Flush pending Sentry events BEFORE the metrics server stops
  //    accepting scrapes — gives Sentry's HTTP requests time to
  //    drain over the same network we're about to tear down.
  try {
    await deps.sentry.close(2000);
  } catch (err) {
    deps.logger.error({ err, source: 'shutdown.sentry' }, 'sentry.close() failed');
  }

  // 4. Stop /metrics listener. After this, Prometheus scrapes will
  //    error — operator's deploy dashboard surfaces this via
  //    `up{job=worker} == 0` which is exactly what we want
  //    (shutdown is observable).
  if (metricsServer) {
    try {
      await metricsServer.close();
    } catch (err) {
      deps.logger.error({ err, source: 'shutdown.metrics-server' }, 'metricsServer.close() failed');
    }
  }

  // 5. Close ClickHouse (orthogonal to redis/db — independent client).
  try {
    await deps.clickhouse.close();
  } catch (err) {
    deps.logger.error({ err, source: 'shutdown.clickhouse' }, 'clickhouse.close() failed');
  }

  // 6. Redis after the drain phase that needed it.
  if (deps.shutdown.redis) {
    try {
      await deps.shutdown.redis.quit();
    } catch (err) {
      deps.logger.error({ err, source: 'shutdown.redis' }, 'redis.quit() failed');
    }
  }

  // 7. Postgres pool last.
  if (deps.shutdown.db) {
    try {
      await deps.shutdown.db.close();
    } catch (err) {
      deps.logger.error({ err, source: 'shutdown.db' }, 'db.close() failed');
    }
  }

  deps.logger.info('Worker shutdown sequence complete');
}

void main();
