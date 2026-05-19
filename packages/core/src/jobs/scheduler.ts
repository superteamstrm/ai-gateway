import { ValidationError } from '@ai-gateway/shared';
// cron-parser is CJS; default import + property access is the only
// shape that works at runtime under real Node ESM resolution. Named
// imports like `import { parseExpression } from 'cron-parser'`
// typecheck (the .d.ts pretends ESM) but throw
// `SyntaxError: does not provide an export named 'parseExpression'`
// the first time tsx / node imports this file outside Vite's CJS
// interop. Surfaced by the C6 CLI smoke test on 2026-05-19.
import cronParser from 'cron-parser';
import { type ScheduledTask, schedule as cronSchedule } from 'node-cron';
import type { Logger } from '../observability/logger.js';
import { noopMetricsRecorder } from '../observability/metrics/noop.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { Job, JobResult } from './types.js';

const CONSECUTIVE_FAIL_THRESHOLD = 5;

interface BaseEntry {
  readonly job: Job;
  /**
   * Set true while a tick is running; subsequent timer firings
   * skip with `status: 'skipped', details.reason: 'overlap'`
   * instead of running concurrently. This is the per-job
   * in-flight mutex called out in ARCHITECTURE.md §14 Stage 8.
   *
   * The mutex applies UNIFORMLY to both interval and cron entries —
   * a slow cron tick that overlaps the next scheduled fire skips
   * the same way an interval one would. See Stage 9 D1 ARCHITECTURE.md
   * §14 ("один Scheduler с двумя методами, общий in-flight mutex").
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

interface IntervalEntry extends BaseEntry {
  readonly kind: 'interval';
  readonly intervalMs: number;
  readonly timer: NodeJS.Timeout;
}

interface CronEntry extends BaseEntry {
  readonly kind: 'cron';
  readonly expression: string;
  readonly task: ScheduledTask;
}

type ScheduledEntry = IntervalEntry | CronEntry;

export interface SchedulerOptions {
  readonly logger?: Logger;
  readonly metrics?: MetricsRecorder;
}

export interface ScheduleArgs {
  readonly job: Job;
  /** Wall-clock ms between consecutive tick starts (best effort — see overlap rules below). */
  readonly intervalMs: number;
}

export interface ScheduleCronArgs {
  readonly job: Job;
  /**
   * Standard 5-field cron expression (minute hour day-of-month month
   * day-of-week). Validated at schedule time via `cron-parser` —
   * malformed input throws ValidationError before any timer is
   * registered. node-cron has its own parser; we use cron-parser
   * for the fail-fast pre-check because its error messages are
   * more diagnostic than node-cron's "Validation error".
   *
   * Example: `'0 6 * * *'` — daily at 06:00 in the scheduler's
   * timezone (server-local; explicit timezone option not exposed
   * on Stage 9 because all jobs run in UTC anyway via container
   * timezone).
   */
  readonly expression: string;
}

/**
 * In-memory scheduler for jobs that run on either a fixed
 * interval (`schedule`) or a cron expression (`scheduleCron`).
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
 * ## Tick semantics (uniform across interval + cron)
 *
 * - `setInterval` (interval entries) or `node-cron` (cron entries)
 *   fires according to its own cadence. The CALLBACK is identical:
 *   `void this.tick(entry)`. The mutex, recordOutcome path, log
 *   shape, and metric emission all sit AFTER the timer fires —
 *   nothing about the scheduling primitive leaks into the tick
 *   logic.
 * - If the previous tick is still running when the next fire
 *   arrives, the in-flight mutex skips —
 *   `worker_jobs_processed_total{job_name, status='skipped'}`
 *   increments with `details.reason: 'overlap'`.
 * - Skip ≠ failure. Sustained skipping shows up as a plateau on
 *   the `success` counter and is the operator's signal to
 *   either widen the cadence or speed the job up.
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
 *
 * ## Duplicate-name rejection ACROSS kinds
 *
 * `worker_jobs_processed_total{job_name}` must remain a bounded
 * enum. Scheduling an interval `'flush-stats'` and a cron job
 * also named `'flush-stats'` would explode the metric label space
 * and confuse log aggregation. Both `schedule` and `scheduleCron`
 * reject duplicate names regardless of which kind already
 * registered the name.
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
    this.assertNotStopped('schedule');
    if (!Number.isSafeInteger(args.intervalMs) || args.intervalMs < 1) {
      throw new ValidationError(
        `Scheduler.schedule: intervalMs must be a positive integer, got ${args.intervalMs}`,
      );
    }
    this.assertNameUnique(args.job.name, 'schedule');

    const entry: IntervalEntry = {
      kind: 'interval',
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
   * Registers a job to fire on a cron schedule.
   *
   * ## CURRENTLY UNUSED — RESERVED FOR FUTURE DAILY JOBS
   *
   * Stage 9 originally planned `SyncFalPricingJob` and
   * `ReconcileFalUsageJob` as cron-scheduled consumers of this
   * method. Stage 9 C4 discovery proved fal does NOT publicly
   * expose the pricing/usage APIs those jobs needed, so Stage 9
   * pivoted to operator-curated manual workflow (CSV import +
   * CLI). The cron primitive stays in core but has zero
   * consumers as of Stage 9 closure.
   *
   * The method is preserved (not reverted) because:
   *
   *   - When fal exposes the APIs (TODO #40 trigger), the
   *     automated jobs ship as new Stage 9 commits without
   *     needing to re-add scheduler infrastructure.
   *   - Other Stage 10+ features may want cron cadence
   *     (e.g. weekly stats rollup, monthly invoice generation).
   *   - The 25-test coverage in scheduler.test.ts pins the
   *     contract; removing the method and re-adding later is
   *     strictly more work than keeping it.
   *
   * Until a consumer lands, the method is testable but
   * unscheduled-in-production. Acceptable carrying cost:
   * ~5KB minified, two transitive deps (`node-cron` +
   * `cron-parser` + `luxon` via cron-parser). Tracked in
   * TODO #34 as a potential cleanup once the API decision is
   * settled.
   *
   * ## Validation order
   *
   * Stopped → expression → unique name. The cron expression is
   * validated BEFORE the duplicate-name check because a
   * malformed expression is a programmer error (worth surfacing
   * first); a duplicate name is a wiring issue (worth surfacing
   * too but downstream of the malformed-input gate).
   *
   * The actual cron task is created and started immediately
   * (node-cron `scheduled: true` default). Same as `schedule()`,
   * the caller is expected to install signal handlers BEFORE
   * calling this so a SIGTERM mid-tick triggers `stop()` which
   * cleanly drains.
   */
  scheduleCron(args: ScheduleCronArgs): void {
    this.assertNotStopped('scheduleCron');
    this.assertCronExpression(args.expression);
    this.assertNameUnique(args.job.name, 'scheduleCron');

    // node-cron does its own internal parsing; we already validated
    // via cron-parser above so this should never throw. Wrap
    // defensively anyway — if a future node-cron version disagrees
    // with cron-parser on what's valid, ValidationError is still
    // the right surface.
    let task: ScheduledTask;
    try {
      task = cronSchedule(args.expression, () => {
        void this.tick(entry);
      });
    } catch (err) {
      throw new ValidationError(
        `Scheduler.scheduleCron: node-cron rejected expression ${JSON.stringify(args.expression)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const entry: CronEntry = {
      kind: 'cron',
      job: args.job,
      expression: args.expression,
      task,
      inFlight: false,
      currentTick: null,
      consecutiveFails: 0,
    };
    this.entries.push(entry);
  }

  /**
   * Stops every scheduled entry (interval + cron) and awaits any
   * in-flight tick. Idempotent — safe to call multiple times.
   * After `stop()`, further `schedule()` / `scheduleCron()` calls
   * throw.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const entry of this.entries) {
      if (entry.kind === 'interval') {
        clearInterval(entry.timer);
      } else {
        entry.task.stop();
      }
    }
    await Promise.allSettled(this.entries.map((e) => e.currentTick ?? Promise.resolve()));
  }

  private assertNotStopped(method: string): void {
    if (this.stopped) {
      throw new ValidationError(`Scheduler.${method} called after stop()`);
    }
  }

  /**
   * Rejects duplicate job names ACROSS BOTH KINDS (interval and cron).
   *
   * **Why scoped across kinds (load-bearing — do not narrow):**
   *
   * `worker_jobs_processed_total{job_name}` is a bounded-enum metric
   * label per ARCHITECTURE.md §11.2 cardinality discipline. If we
   * allowed an interval `flush-stats` AND a cron `flush-stats` to
   * coexist, Prometheus would see ONE time-series for two distinct
   * runtime entities — counters would mix, dashboards would lie, log
   * aggregation grouping by `jobName` would silently mis-group.
   *
   * The "obvious" refactor — scoping this check per-kind so the same
   * name can exist in each — looks harmless in code review. It is
   * NOT. The unit test "duplicate name rejected ACROSS kinds" pins
   * both directions specifically so a refactor that breaks this
   * invariant fails loudly. Don't loosen without revisiting the
   * Stage 11 dashboard schema.
   */
  private assertNameUnique(name: string, method: string): void {
    if (this.entries.some((e) => e.job.name === name)) {
      throw new ValidationError(`Scheduler.${method}: duplicate job name ${JSON.stringify(name)}`);
    }
  }

  private assertCronExpression(expression: string): void {
    try {
      cronParser.parseExpression(expression);
    } catch (err) {
      throw new ValidationError(
        `Scheduler.scheduleCron: malformed cron expression ${JSON.stringify(expression)}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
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
