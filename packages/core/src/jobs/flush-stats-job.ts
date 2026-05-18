import { ValidationError } from '@ai-gateway/shared';
import type { Logger } from '../observability/logger.js';
import type { ClickHouseStatsWriter, DrainResult } from '../stats/writer.js';
import type { Job, JobResult } from './types.js';

const DEFAULT_WALL_TIME_BUDGET_MS = 30_000;

export interface FlushStatsJobOptions {
  readonly writer: ClickHouseStatsWriter;
  readonly logger?: Logger;
  /**
   * Maximum wall-clock time one tick is allowed to spend draining
   * the buffer. The job loops `drainOnce()` until the buffer is
   * empty OR this budget is exceeded; whichever comes first.
   *
   * Defaults to 30s. MUST be tuned below the worker shutdown grace
   * period so a SIGTERM-triggered `Scheduler.stop()` doesn't have to
   * wait the full budget for the in-flight tick to drain.
   */
  readonly wallTimeBudgetMs?: number;
}

/**
 * Worker job that drains the Redis `stats:buffer` list and pushes
 * the events into ClickHouse.
 *
 * ## Empty-buffer invariant beats cadence regularity
 *
 * The scheduler's `intervalMs` is best-effort, not a hard cadence.
 * Under load — a 1k-RPS burst, for example — this job will spend
 * each tick looping `drainOnce()` until the buffer is empty,
 * potentially for many seconds. That means the scheduler's next
 * tick fires while we're still running, gets skipped by the
 * in-flight mutex (see `Scheduler` JSDoc), and the visible cadence
 * collapses into "back-to-back ticks until the burst clears."
 *
 * THIS IS DELIBERATE. Stats events sitting in Redis are paid memory;
 * draining them is paid time. We prefer to finish the work over
 * keeping ticks evenly spaced. If you find yourself adding a
 * "yield every N drains" loop here to "respect the cadence," stop —
 * the cadence is a soft signal, the empty buffer is the goal.
 *
 * The `wallTimeBudgetMs` cap exists ONLY to bound the worst case so
 * `Scheduler.stop()` doesn't block forever on a pathological backlog
 * during graceful shutdown. It is NOT a tool for traffic-shaping.
 *
 * ## Status mapping
 *
 * - `skipped` — first `drainOnce()` returned all zeros, i.e. the
 *   buffer was empty (or contained only malformed events that the
 *   writer dropped + counted under `worker_stats_parse_failed_total`).
 *   Common at idle — nothing to do.
 * - `success` — drained at least one event, every drain INSERTed
 *   cleanly, budget was not hit, buffer reached empty.
 * - `partial` — drained at least one event, but ONE of:
 *     - `reEnqueued > 0` — ClickHouse rejected at least one batch
 *       and we LPUSHed the items back; next tick will retry.
 *     - `lost > 0` — ClickHouse rejected AND Redis re-push failed;
 *       events were dropped, `worker_stats_data_loss_total` already
 *       reflects this.
 *     - `truncatedByBudget` — wall-time budget hit before the buffer
 *       drained; events remain queued for the next tick.
 * - `fail` — `drainOnce()` threw an unexpected error. The writer
 *   handles ClickHouse + Redis errors internally; the only path to
 *   here is a programmer bug or the Redis client itself failing on
 *   `lpopBatch`. Scheduler logs at error level.
 *
 * ## `details` payload (bounded — safe to log)
 *
 * - `drainCount`        — number of `drainOnce()` calls in this tick
 * - `written`           — total events INSERTed successfully
 * - `reEnqueued`        — total events LPUSHed back after CH failure
 * - `lost`              — total events dropped (CH + Redis both failed)
 * - `durationMs`        — wall time of this tick
 * - `truncatedByBudget` — only present (true) when the budget cap
 *                         interrupted the loop
 * - `reason`            — only present on `skipped`, set to
 *                         `'empty_buffer'` for clarity
 *
 * No unbounded values (no project_id, no request_id) — these go to
 * pino, which forwards to Sentry on warn/error levels.
 */
export class FlushStatsJob implements Job {
  readonly name = 'flush-stats';
  private readonly writer: ClickHouseStatsWriter;
  private readonly logger: Logger | undefined;
  private readonly wallTimeBudgetMs: number;

  constructor(options: FlushStatsJobOptions) {
    if (options.wallTimeBudgetMs !== undefined) {
      if (!Number.isSafeInteger(options.wallTimeBudgetMs) || options.wallTimeBudgetMs < 1) {
        throw new ValidationError(
          `FlushStatsJob: wallTimeBudgetMs must be a positive integer, got ${String(options.wallTimeBudgetMs)}`,
        );
      }
    }
    this.writer = options.writer;
    this.logger = options.logger;
    this.wallTimeBudgetMs = options.wallTimeBudgetMs ?? DEFAULT_WALL_TIME_BUDGET_MS;
  }

  async run(): Promise<JobResult> {
    const start = Date.now();
    let drainCount = 0;
    let totalWritten = 0;
    let totalReEnqueued = 0;
    let totalLost = 0;
    let truncatedByBudget = false;

    while (true) {
      let result: DrainResult;
      try {
        result = await this.writer.drainOnce();
      } catch (err) {
        // ClickHouseStatsWriter.drainOnce handles CH + Redis re-push
        // errors internally; the only way we get here is a bug or a
        // Redis client failure on `lpopBatch` itself.
        this.logger?.error(
          {
            event: 'flush_stats_drain_threw',
            jobName: this.name,
            drainCount,
            err,
          },
          'flush-stats: drainOnce threw unexpectedly',
        );
        return {
          status: 'fail',
          details: {
            reason: 'drain_threw',
            drainCount,
            written: totalWritten,
            reEnqueued: totalReEnqueued,
            lost: totalLost,
            durationMs: Date.now() - start,
          },
        };
      }
      drainCount += 1;
      totalWritten += result.written;
      totalReEnqueued += result.reEnqueued;
      totalLost += result.lost;

      // No progress this iteration → buffer is empty (or only had
      // malformed events that the writer already dropped). Stop.
      if (result.written === 0 && result.reEnqueued === 0 && result.lost === 0) {
        break;
      }

      // Wall-time budget exhausted — yield to the scheduler. The
      // remaining buffer will be picked up by the next tick.
      if (Date.now() - start >= this.wallTimeBudgetMs) {
        truncatedByBudget = true;
        break;
      }
    }

    const durationMs = Date.now() - start;
    const baseDetails = {
      drainCount,
      written: totalWritten,
      reEnqueued: totalReEnqueued,
      lost: totalLost,
      durationMs,
    } as const;

    // Idle path: one drain, all zeros → empty buffer.
    if (
      drainCount === 1 &&
      totalWritten === 0 &&
      totalReEnqueued === 0 &&
      totalLost === 0 &&
      !truncatedByBudget
    ) {
      return {
        status: 'skipped',
        details: { reason: 'empty_buffer', ...baseDetails },
      };
    }

    // Any of: retried events, lost events, hit the budget cap → partial.
    if (totalReEnqueued > 0 || totalLost > 0 || truncatedByBudget) {
      return {
        status: 'partial',
        details: truncatedByBudget ? { ...baseDetails, truncatedByBudget: true } : baseDetails,
      };
    }

    return { status: 'success', details: baseDetails };
  }
}
