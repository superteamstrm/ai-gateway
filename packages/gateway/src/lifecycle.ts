import {
  type Logger,
  type MetricsRecorder,
  type SentryHandle,
  type ShutdownLifecycle,
  drainStatsBufferWithTimeout,
} from '@ai-gateway/core';
import type { FastifyInstance } from 'fastify';

// Re-export so existing gateway-internal imports of `ShutdownLifecycle`
// from this module keep working — the type itself lives in core now
// because the worker shares it (DRY across both process entry points).
export type { ShutdownLifecycle } from '@ai-gateway/core';

export interface RegisterShutdownHooksOptions {
  readonly lifecycle: ShutdownLifecycle;
  readonly metrics: MetricsRecorder;
  /** Sub-timeout for the statsWriter drain loop. Default 5000ms. */
  readonly drainTimeoutMs?: number;
  /**
   * Sentry handle. When provided, an `onClose` hook flushes queued
   * error events on steady-state SIGTERM (no-op when DSN was empty).
   * Without it the gateway only flushed Sentry on startup failure.
   */
  readonly sentry?: SentryHandle;
}

const DEFAULT_DRAIN_TIMEOUT_MS = 5_000;

/**
 * Registers Fastify `onClose` hooks for shutdown cleanup. Thin
 * Fastify-specific adapter around the shared core lifecycle pieces:
 *
 * - `ShutdownLifecycle` shape — moved to core, both processes use it.
 * - `drainStatsBufferWithTimeout` — moved to core, both processes use it.
 *
 * The hook-registration order matters: Fastify executes `onClose`
 * hooks in **LIFO order**, so registering `db → redis → statsWriter`
 * yields the desired teardown sequence on `app.close()`:
 *
 *   statsWriter.drain  (drain pending events using redis + CH)
 *     ↓
 *   sentry.close       (flush queued error events before network teardown)
 *     ↓
 *   redis.quit         (close Redis last because the drainer needed it)
 *     ↓
 *   db.close           (close Postgres pool last)
 *
 * Each hook self-handles errors via try/catch — a failure in one hook
 * is logged but does NOT prevent the others from running. The
 * statsWriter hook delegates to `drainStatsBufferWithTimeout` for
 * the actual drain logic and timeout race.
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

  if (lifecycle.clickhouse) {
    // Registered after db so LIFO ordering closes CH BEFORE db. The two
    // are independent (CH is operationally separate from Postgres in our
    // stack), but ordering "CH first" matches the alphabetical order
    // operators see in shutdown logs + leaves db.close last as the most
    // critical pool-drain.
    const clickhouse = lifecycle.clickhouse;
    app.addHook('onClose', async (instance) => {
      try {
        await clickhouse.close();
      } catch (err) {
        instance.log.error({ err, source: 'shutdown.clickhouse' }, 'clickhouse.close() failed');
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

  if (options.sentry) {
    // Registered AFTER redis/clickhouse/db but BEFORE statsWriter, so
    // LIFO execution flushes Sentry right after the stats drain and
    // BEFORE the network clients tear down: a capture queued by a
    // failing drain still makes it out, and Sentry's outbound HTTP
    // drains over a network that's still up. Mirrors the worker's
    // gracefulShutdown step 3 (index.ts). Without this, a steady-
    // state SIGTERM closed Fastify without ever flushing Sentry —
    // `built.close` (di.ts) runs only on startup failure.
    const sentry = options.sentry;
    app.addHook('onClose', async (instance) => {
      try {
        await sentry.close(2000);
      } catch (err) {
        instance.log.error({ err, source: 'shutdown.sentry' }, 'sentry.close() failed');
      }
    });
  }

  if (lifecycle.statsWriter) {
    const writer = lifecycle.statsWriter;
    app.addHook('onClose', async (instance) => {
      try {
        await drainStatsBufferWithTimeout({
          writer,
          timeoutMs: drainTimeoutMs,
          metrics,
          logger: instance.log as Logger,
        });
      } catch (err) {
        instance.log.error(
          { err, source: 'shutdown.stats' },
          'statsWriter drain raised unexpectedly',
        );
      }
    });
  }
}
