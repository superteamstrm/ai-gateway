import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { ClickHouseStatsWriter } from '../stats/writer.js';

export interface DrainStatsBufferOptions {
  readonly writer: Pick<ClickHouseStatsWriter, 'drainOnce'>;
  /**
   * Sub-timeout for the whole drain phase. Smaller than the overall
   * shutdown timeout so a stuck Redis/CH can't consume the entire
   * shutdown budget on a single drain attempt.
   */
  readonly timeoutMs: number;
  readonly metrics: MetricsRecorder;
  readonly logger: Logger;
}

/**
 * Calls `drainOnce` repeatedly until the buffer is empty or the sub-
 * timeout trips. Used by both the gateway's Fastify `onClose` hook
 * (`registerShutdownHooks` in `packages/gateway/src/lifecycle.ts`)
 * and the worker's inline shutdown sequence (`packages/worker/src/
 * index.ts`).
 *
 * **Why a sub-timeout.** The outer shutdown budget (15s) is shared
 * across every cleanup step: drain buffer, quit Redis, close
 * Postgres pool. If the drain alone could consume all 15s, a stuck
 * Redis would starve the other steps and they'd never run before
 * the process is hard-killed. The drain sub-timeout (default 5s)
 * keeps the budget partitioned so each step gets a chance.
 *
 * **On timeout**: increments `stats_shutdown_flush_failed_total
 * {reason='timeout'}` and returns normally. Caller continues with
 * subsequent shutdown steps. Events that didn't drain stay in
 * Redis for the next process to pick up — at-least-once delivery is
 * preserved.
 *
 * **Never throws** under any expected condition. A pathological
 * `drainOnce` throw (e.g. the writer's internal handling fails)
 * propagates up; both call sites catch in their respective
 * try/catch blocks.
 */
export async function drainStatsBufferWithTimeout(options: DrainStatsBufferOptions): Promise<void> {
  const { writer, timeoutMs, metrics, logger } = options;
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
