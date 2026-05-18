import { ValidationError } from '@ai-gateway/shared';
import type { Logger } from '../observability/logger.js';
import { noopMetricsRecorder } from '../observability/metrics/noop.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { Job, JobResult } from './types.js';

const CONSECUTIVE_FAIL_THRESHOLD = 5;

interface ScheduledEntry {
  readonly job: Job;
  readonly intervalMs: number;
  readonly timer: NodeJS.Timeout;
  /**
   * Set true while a tick is running; subsequent timer firings
   * skip with `status: 'skipped', details.reason: 'overlap'`
   * instead of running concurrently. This is the per-job
   * in-flight mutex called out in ARCHITECTURE.md §14 Stage 8.
   */
  inFlight: boolean;
  /**
   * Promise that resolves when the currently-running tick
   * (if any) finishes. `stop()` awaits this so a graceful
   * shutdown drains the in-flight callback before unhooking.
   */
  currentTick: Promise<void> | null;
  /** Counts consecutive `fail` outcomes. Resets on any other status. */
  consecutiveFails: number;
}

export interface SchedulerOptions {
  readonly logger?: Logger;
  readonly metrics?: MetricsRecorder;
}

export interface ScheduleArgs {
  readonly job: Job;
  /** Wall-clock ms between consecutive tick starts (best effort — see overlap rules below). */
  readonly intervalMs: number;
}

/**
 * In-memory scheduler for interval-based jobs.
 *
 * ## SINGLE-PROCESS INVARIANT
 *
 * The in-flight mutex enforced here is process-local. It is
 * sufficient for the single-replica worker deployment specified
 * in ARCHITECTURE.md §13.2. Running TWO worker processes against
 * the same Redis / Postgres / ClickHouse will double-tick every
 * job — both wasting provider API calls and racing on shared
 * state. Multi-process scaling requires a distributed lock; see
 * TODO #27 for the trigger conditions and migration plan.
 *
 * ## Tick semantics
 *
 * - `setInterval` fires every `intervalMs` from when the previous
 *   tick CALLBACK STARTED (Node.js semantic). If the previous
 *   tick is still running when the next fire arrives, the
 *   in-flight mutex skips the tick — `worker_jobs_processed_total
 *   {job_name, status='skipped'}` increments with
 *   `details.reason: 'overlap'`.
 * - Skip ≠ failure. The scheduler trusts the job to make progress
 *   when its tick finally runs; sustained skipping shows up as a
 *   plateau on the `success` counter and is the operator's signal
 *   to either bump the interval or speed the job up.
 *
 * ## Consecutive-fail signal
 *
 * After every tick the scheduler tracks `consecutiveFails`. When
 * it crosses `CONSECUTIVE_FAIL_THRESHOLD` (5), a single warn-level
 * log fires with `event: 'job_continuously_failing'`. Stage 11
 * alert hook: `rate(worker_jobs_processed_total{status="fail"}[5m])
 * > 0` already catches the rate; this log is the
 * structured-grouping channel for "the job has been failing for
 * N ticks straight." Counter resets on any non-fail outcome
 * (including partial/skipped — those are different categories).
 *
 * ## Exception handling
 *
 * `job.run()` throwing is caught and mapped to
 * `{ status: 'fail', details: { error } }` with the original error
 * preserved in the structured warn log. Jobs SHOULD return
 * `{ status: 'fail' }` explicitly for expected failure paths;
 * throws are reserved for unexpected bugs.
 */
export class Scheduler {
  private readonly entries: ScheduledEntry[] = [];
  private readonly logger: Logger | undefined;
  private readonly metrics: MetricsRecorder;
  private stopped = false;

  constructor(options: SchedulerOptions = {}) {
    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
  }

  schedule(args: ScheduleArgs): void {
    if (this.stopped) {
      throw new ValidationError('Scheduler.schedule called after stop()');
    }
    if (!Number.isSafeInteger(args.intervalMs) || args.intervalMs < 1) {
      throw new ValidationError(
        `Scheduler.schedule: intervalMs must be a positive integer, got ${args.intervalMs}`,
      );
    }
    if (this.entries.some((e) => e.job.name === args.job.name)) {
      throw new ValidationError(
        `Scheduler.schedule: duplicate job name ${JSON.stringify(args.job.name)}`,
      );
    }

    const entry: ScheduledEntry = {
      job: args.job,
      intervalMs: args.intervalMs,
      timer: setInterval(() => {
        void this.tick(entry);
      }, args.intervalMs),
      inFlight: false,
      currentTick: null,
      consecutiveFails: 0,
    };
    // Don't keep the event loop alive on the scheduler's account —
    // graceful shutdown drains in-flight via stop() + currentTick.
    entry.timer.unref();
    this.entries.push(entry);
  }

  /**
   * Stops every scheduled interval and awaits any in-flight tick.
   * Idempotent — safe to call multiple times. After `stop()`,
   * further `schedule()` calls throw.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const entry of this.entries) {
      clearInterval(entry.timer);
    }
    await Promise.allSettled(this.entries.map((e) => e.currentTick ?? Promise.resolve()));
  }

  private async tick(entry: ScheduledEntry): Promise<void> {
    if (entry.inFlight) {
      // Previous tick still running — skip without invoking the
      // job. `worker_jobs_processed_total` with status='skipped'
      // gives operators visibility into how often the cadence
      // is being missed.
      this.recordOutcome(entry, { status: 'skipped', details: { reason: 'overlap' } }, 0);
      return;
    }
    entry.inFlight = true;
    const start = Date.now();
    let result: JobResult;
    const tickPromise = (async () => {
      try {
        result = await entry.job.run();
      } catch (err) {
        result = { status: 'fail', details: { error: err } };
        this.logger?.error(
          {
            event: 'job_threw',
            jobName: entry.job.name,
            err,
            durationMs: Date.now() - start,
          },
          `job ${entry.job.name} threw — mapped to status='fail'`,
        );
      }
      this.recordOutcome(entry, result, Date.now() - start);
    })();
    entry.currentTick = tickPromise;
    try {
      await tickPromise;
    } finally {
      entry.inFlight = false;
      entry.currentTick = null;
    }
  }

  private recordOutcome(entry: ScheduledEntry, result: JobResult, durationMs: number): void {
    this.metrics.inc('worker_jobs_processed_total', {
      job_name: entry.job.name,
      status: result.status,
    });
    // duration histogram only emitted on actual ticks (skipped =
    // no-op, near-zero duration would skew p95). Skip if 'skipped'.
    if (result.status !== 'skipped') {
      this.metrics.observe('worker_jobs_duration_seconds', durationMs / 1000, {
        job_name: entry.job.name,
      });
    }

    if (result.status === 'fail') {
      entry.consecutiveFails += 1;
      if (entry.consecutiveFails === CONSECUTIVE_FAIL_THRESHOLD) {
        // Single warn — don't spam every tick once we've crossed
        // the threshold. Operator sees one alert, investigates,
        // and either fixes the job or the threshold resets on the
        // next non-fail outcome.
        this.logger?.warn(
          {
            event: 'job_continuously_failing',
            jobName: entry.job.name,
            consecutiveFails: entry.consecutiveFails,
            thresholdCrossed: CONSECUTIVE_FAIL_THRESHOLD,
          },
          `job ${entry.job.name} has failed ${entry.consecutiveFails} ticks in a row`,
        );
      }
      this.logger?.warn(
        {
          event: 'job_failed',
          jobName: entry.job.name,
          durationMs,
          details: result.details,
        },
        `job ${entry.job.name} failed`,
      );
      return;
    }

    // Any non-fail outcome resets the streak.
    entry.consecutiveFails = 0;

    if (result.status === 'partial') {
      this.logger?.warn(
        {
          event: 'job_partial',
          jobName: entry.job.name,
          durationMs,
          details: result.details,
        },
        `job ${entry.job.name} completed partially`,
      );
      return;
    }

    if (result.status === 'skipped') {
      this.logger?.debug(
        {
          event: 'job_skipped',
          jobName: entry.job.name,
          details: result.details,
        },
        `job ${entry.job.name} skipped`,
      );
      return;
    }

    // success
    this.logger?.debug(
      {
        event: 'job_completed',
        jobName: entry.job.name,
        durationMs,
        details: result.details,
      },
      `job ${entry.job.name} completed`,
    );
  }
}
