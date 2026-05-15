import type { ClickHouseStatsWriter, Logger, MetricsRecorder } from '@ai-gateway/core';
import type { FastifyInstance } from 'fastify';

export interface ShutdownLifecycle {
  /** Postgres pool. `close()` ends all connections. */
  readonly db?: { close(): Promise<void> };
  /** Redis client. `quit()` sends QUIT and closes cleanly. */
  readonly redis?: { quit(): Promise<unknown> };
  /** Drains stats:buffer before shutdown. Internal sub-timeout (default 5s). */
  readonly statsWriter?: Pick<ClickHouseStatsWriter, 'drainOnce'>;
}

export interface RegisterShutdownHooksOptions {
  readonly lifecycle: ShutdownLifecycle;
  readonly metrics: MetricsRecorder;
  /** Sub-timeout for the statsWriter drain loop. Default 5000ms. */
  readonly drainTimeoutMs?: number;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

/**
 * Registers Fastify `onClose` hooks for shutdown cleanup.
 *
 * Fastify executes `onClose` hooks in **LIFO order**, so registration order
 * matters. We register `db → redis → statsWriter`, which yields the desired
 * teardown sequence on `app.close()`:
 *
 *   statsWriter.drain  (drain pending events using redis + CH)
 *     ↓
 *   redis.quit         (close Redis last because the drainer needed it)
 *     ↓
 *   db.close           (close Postgres pool last)
 *
 * Each hook self-handles errors via try/catch — a failure in one hook is
 * logged but does NOT prevent the others from running. The statsWriter
 * hook additionally races its drain against a sub-timeout (default 5s);
 * on timeout, `stats_shutdown_flush_failed_total{reason='timeout'}` is
 * emitted and remaining buffer events are deferred to the next process
 * (they're still in Redis, just not flushed yet).
 */
export function registerShutdownHooks(
  app: FastifyInstance,
  options: RegisterShutdownHooksOptions,
): void {
  const { lifecycle, metrics } = options;
  const drainTimeoutMs = options.drainTimeoutMs ?? DEFAULT_DRAIN_TIMEOUT_MS;

  if (lifecycle.db) {
    const db = lifecycle.db;
    app.addHook('onClose', async (instance) => {
      try {
        await db.close();
      } catch (err) {
        instance.log.error({ err, source: 'shutdown.db' }, 'db.close() failed');
      }
    });
  }

  if (lifecycle.redis) {
    const redis = lifecycle.redis;
    app.addHook('onClose', async (instance) => {
      try {
        await redis.quit();
      } catch (err) {
        instance.log.error({ err, source: 'shutdown.redis' }, 'redis.quit() failed');
      }
    });
  }

  if (lifecycle.statsWriter) {
    const writer = lifecycle.statsWriter;
    app.addHook('onClose', async (instance) => {
      try {
        await drainBufferWithTimeout(writer, drainTimeoutMs, metrics, instance.log as Logger);
      } catch (err) {
        instance.log.error(
          { err, source: 'shutdown.stats' },
          'statsWriter drain raised unexpectedly',
        );
      }
    });
  }
}

/**
 * Calls `drainOnce` repeatedly until the buffer is empty or the sub-timeout
 * trips. The sub-timeout protects against a hung Redis/CH connection
 * stalling the whole 15s shutdown budget on a single drain attempt.
 *
 * On timeout: increments `stats_shutdown_flush_failed_total{reason='timeout'}`
 * and returns normally. Caller continues with the next hook (redis.quit,
 * db.close) — events stay in Redis for the next process to pick up.
 */
async function drainBufferWithTimeout(
  writer: Pick<ClickHouseStatsWriter, 'drainOnce'>,
  timeoutMs: number,
  metrics: MetricsRecorder,
  logger: Logger,
): Promise<void> {
  const signal = AbortSignal.timeout(timeoutMs);
  const timeoutPromise = new Promise<'timeout'>((resolve) => {
    signal.addEventListener('abort', () => resolve('timeout'), { once: true });
  });

  while (!signal.aborted) {
    const outcome = await Promise.race([writer.drainOnce(), timeoutPromise]);
    if (outcome === 'timeout') {
      metrics.inc('stats_shutdown_flush_failed_total', { reason: 'timeout' });
      logger.warn(
        { source: 'shutdown.stats', timeoutMs },
        'StatsWriter drain hit sub-timeout — remaining events deferred to next process',
      );
      return;
    }
    if (outcome.written === 0 && outcome.reEnqueued === 0 && outcome.lost === 0) {
      // Buffer empty — done.
      return;
    }
  }
}
