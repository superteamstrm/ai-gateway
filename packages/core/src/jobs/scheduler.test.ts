import { ValidationError } from '@ai-gateway/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Scheduler } from './scheduler.js';
import type { Job, JobResult } from './types.js';

/**
 * Tests for the interval-based job scheduler. setInterval is
 * mocked via vi.useFakeTimers so tick boundaries are deterministic
 * — real timers would make overlap-detection tests flaky.
 */

function makeJob(name: string, run: () => Promise<JobResult>): Job {
  return { name, run };
}

function makeLogger() {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn() as ReturnType<typeof vi.fn>,
  };
  logger.child.mockImplementation(() => logger);
  return logger;
}

function makeMetrics() {
  return { inc: vi.fn(), observe: vi.fn() };
}

describe('Scheduler — basic scheduling', () => {
  let scheduler: Scheduler;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await scheduler?.stop();
    vi.useRealTimers();
  });

  it('runs the job once per interval', async () => {
    const run = vi.fn(async () => ({ status: 'success' }) satisfies JobResult);
    scheduler = new Scheduler();
    scheduler.schedule({ job: makeJob('j', run), intervalMs: 100 });

    expect(run).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(2);
  });

  it('emits worker_jobs_processed_total + duration histogram with bounded labels', async () => {
    const metrics = makeMetrics();
    const run = vi.fn(async () => ({ status: 'success' }) satisfies JobResult);
    scheduler = new Scheduler({ metrics });
    scheduler.schedule({ job: makeJob('flush-stats', run), intervalMs: 100 });

    await vi.advanceTimersByTimeAsync(100);
    expect(metrics.inc).toHaveBeenCalledWith('worker_jobs_processed_total', {
      job_name: 'flush-stats',
      status: 'success',
    });
    // Histogram emitted on real ticks (any status except skipped).
    const observeCall = metrics.observe.mock.calls.find(
      ([n]: [string]) => n === 'worker_jobs_duration_seconds',
    );
    expect(observeCall?.[2]).toEqual({ job_name: 'flush-stats' });
    expect(typeof observeCall?.[1]).toBe('number');
  });

  it('emits duration in SECONDS (not ms — histogram unit convention)', async () => {
    // Slowdown the job to make sure we're seeing a >0 value and
    // it's in the seconds range, not the ms range.
    const metrics = makeMetrics();
    scheduler = new Scheduler({ metrics });
    scheduler.schedule({
      job: makeJob('slow', async () => {
        await new Promise<void>((r) => setTimeout(r, 50));
        return { status: 'success' };
      }),
      intervalMs: 200,
    });
    await vi.advanceTimersByTimeAsync(250);
    const observeCall = metrics.observe.mock.calls.find(
      ([n]: [string]) => n === 'worker_jobs_duration_seconds',
    );
    expect(observeCall?.[1]).toBeGreaterThan(0);
    expect(observeCall?.[1]).toBeLessThan(1); // 50ms job is fractional seconds
  });
});

describe('Scheduler — overlap protection (in-flight mutex)', () => {
  let scheduler: Scheduler;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await scheduler?.stop();
    vi.useRealTimers();
  });

  it('subsequent interval firings skip with status="skipped" while a tick is in-flight', async () => {
    // Job takes 250ms (faked) — schedule fires every 100ms, so
    // the second and third ticks (at 200 and 300) land while job
    // 1 is still in-flight and must be skipped.
    const runStarted = vi.fn();
    const job: Job = {
      name: 'slow-job',
      run: async () => {
        runStarted();
        await new Promise<void>((r) => setTimeout(r, 250));
        return { status: 'success' };
      },
    };
    const metrics = makeMetrics();
    scheduler = new Scheduler({ metrics });
    scheduler.schedule({ job, intervalMs: 100 });

    // Advance to t=300 — three interval firings (100, 200, 300),
    // first one runs; second + third should be skipped.
    await vi.advanceTimersByTimeAsync(300);

    expect(runStarted).toHaveBeenCalledTimes(1);
    const skipCalls = metrics.inc.mock.calls.filter(
      ([n, l]: [string, Record<string, string>]) =>
        n === 'worker_jobs_processed_total' && l?.status === 'skipped',
    );
    expect(skipCalls).toHaveLength(2);

    // Stop in-test (before afterEach) so subsequent ticks don't
    // start. Then advance enough to let the currently-running
    // tick drain its setTimeout.
    const stopPromise = scheduler.stop();
    await vi.advanceTimersByTimeAsync(100);
    await stopPromise;
    scheduler = undefined as unknown as Scheduler;
  });

  it('skipped tick does NOT emit duration histogram (skew-prevention)', async () => {
    const job: Job = {
      name: 'slow',
      run: async () => {
        await new Promise<void>((r) => setTimeout(r, 200));
        return { status: 'success' };
      },
    };
    const metrics = makeMetrics();
    scheduler = new Scheduler({ metrics });
    scheduler.schedule({ job, intervalMs: 50 });
    // Two interval firings at t=50 (runs) and t=100 (skipped, in-flight).
    await vi.advanceTimersByTimeAsync(100);
    // First tick still running; second skipped. Histogram MUST
    // not have observed anything yet — only completed ticks emit.
    expect(metrics.observe).not.toHaveBeenCalled();
    // Stop before next interval; drain the current tick.
    const stopPromise = scheduler.stop();
    await vi.advanceTimersByTimeAsync(200);
    await stopPromise;
    scheduler = undefined as unknown as Scheduler;
  });
});

describe('Scheduler — exception handling', () => {
  let scheduler: Scheduler;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await scheduler?.stop();
    vi.useRealTimers();
  });

  it('job.run() throw → status="fail" + error log', async () => {
    const metrics = makeMetrics();
    const logger = makeLogger();
    const job: Job = {
      name: 'boom',
      run: async () => {
        throw new Error('unexpected boom');
      },
    };
    scheduler = new Scheduler({ metrics, logger });
    scheduler.schedule({ job, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(100);

    expect(metrics.inc).toHaveBeenCalledWith('worker_jobs_processed_total', {
      job_name: 'boom',
      status: 'fail',
    });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'job_threw', jobName: 'boom' }),
      expect.stringContaining('threw'),
    );
  });

  it('Job returning JobResult with status="fail" → no throw, but logged at warn', async () => {
    const metrics = makeMetrics();
    const logger = makeLogger();
    const job: Job = {
      name: 'graceful-fail',
      run: async () => ({ status: 'fail', details: { reason: 'db_unavailable' } }),
    };
    scheduler = new Scheduler({ metrics, logger });
    scheduler.schedule({ job, intervalMs: 100 });
    await vi.advanceTimersByTimeAsync(100);

    expect(metrics.inc).toHaveBeenCalledWith('worker_jobs_processed_total', {
      job_name: 'graceful-fail',
      status: 'fail',
    });
    // Warn log with details forwarded.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'job_failed',
        jobName: 'graceful-fail',
        details: { reason: 'db_unavailable' },
      }),
      expect.stringContaining('failed'),
    );
  });
});

describe('Scheduler — consecutive-failure tracking', () => {
  let scheduler: Scheduler;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    await scheduler?.stop();
    vi.useRealTimers();
  });

  it('emits "job_continuously_failing" warn EXACTLY when reaching 5 consecutive fails', async () => {
    const logger = makeLogger();
    const job: Job = {
      name: 'always-fails',
      run: async () => ({ status: 'fail' }),
    };
    scheduler = new Scheduler({ logger });
    scheduler.schedule({ job, intervalMs: 10 });

    // Run 7 ticks.
    for (let i = 0; i < 7; i++) {
      await vi.advanceTimersByTimeAsync(10);
    }

    const continuousFailWarns = logger.warn.mock.calls.filter(
      ([payload]: [Record<string, unknown>]) => payload.event === 'job_continuously_failing',
    );
    // EXACTLY one — fires on the 5th consecutive fail, doesn't
    // re-fire on 6 / 7 (we'd spam alerts otherwise).
    expect(continuousFailWarns).toHaveLength(1);
    expect(continuousFailWarns[0]?.[0]).toMatchObject({
      event: 'job_continuously_failing',
      jobName: 'always-fails',
      consecutiveFails: 5,
      thresholdCrossed: 5,
    });
  });

  it('consecutive-fail counter resets on any non-fail outcome', async () => {
    const logger = makeLogger();
    let counter = 0;
    const job: Job = {
      name: 'flaky',
      run: async () => {
        counter++;
        // Fail 4 times, succeed once, fail 4 more — should NEVER
        // cross the threshold because of the success in the middle.
        if (counter === 5) return { status: 'success' };
        return { status: 'fail' };
      },
    };
    scheduler = new Scheduler({ logger });
    scheduler.schedule({ job, intervalMs: 10 });
    for (let i = 0; i < 9; i++) {
      await vi.advanceTimersByTimeAsync(10);
    }
    const continuousFailWarns = logger.warn.mock.calls.filter(
      ([payload]: [Record<string, unknown>]) => payload.event === 'job_continuously_failing',
    );
    expect(continuousFailWarns).toHaveLength(0);
  });

  it('partial / skipped outcomes also reset the consecutive-fail counter', async () => {
    // Defensive pin: a job that alternates fail → partial → fail
    // → partial → ... should NEVER cross the threshold, since
    // each non-fail breaks the streak.
    const logger = makeLogger();
    let counter = 0;
    const job: Job = {
      name: 'alternating',
      run: async () => {
        counter++;
        return counter % 2 === 0
          ? ({ status: 'partial' } satisfies JobResult)
          : ({ status: 'fail' } satisfies JobResult);
      },
    };
    scheduler = new Scheduler({ logger });
    scheduler.schedule({ job, intervalMs: 10 });
    for (let i = 0; i < 10; i++) {
      await vi.advanceTimersByTimeAsync(10);
    }
    const continuousFailWarns = logger.warn.mock.calls.filter(
      ([payload]: [Record<string, unknown>]) => payload.event === 'job_continuously_failing',
    );
    expect(continuousFailWarns).toHaveLength(0);
  });
});

describe('Scheduler — graceful stop', () => {
  let scheduler: Scheduler;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(async () => {
    vi.useRealTimers();
  });

  it('stop() awaits in-flight tick before resolving', async () => {
    let resolve!: () => void;
    let tickFinished = false;
    const job: Job = {
      name: 'slow',
      run: async () => {
        await new Promise<void>((r) => {
          resolve = r;
        });
        tickFinished = true;
        return { status: 'success' };
      },
    };
    scheduler = new Scheduler();
    scheduler.schedule({ job, intervalMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    // Tick is in-flight. Call stop, race against finishing the tick.
    const stopPromise = scheduler.stop();
    let stopResolved = false;
    stopPromise.then(() => {
      stopResolved = true;
    });
    // stop should NOT resolve while tick is still running.
    await vi.advanceTimersByTimeAsync(10);
    expect(stopResolved).toBe(false);
    expect(tickFinished).toBe(false);
    // Resolve the tick.
    resolve();
    await stopPromise;
    expect(tickFinished).toBe(true);
  });

  it('stop() is idempotent — second call is a no-op', async () => {
    scheduler = new Scheduler();
    scheduler.schedule({
      job: makeJob('j', async () => ({ status: 'success' }) satisfies JobResult),
      intervalMs: 100,
    });
    await scheduler.stop();
    await expect(scheduler.stop()).resolves.toBeUndefined();
  });

  it('schedule() after stop() throws (defensive)', async () => {
    scheduler = new Scheduler();
    await scheduler.stop();
    expect(() =>
      scheduler.schedule({
        job: makeJob('j', async () => ({ status: 'success' }) satisfies JobResult),
        intervalMs: 100,
      }),
    ).toThrow(ValidationError);
  });
});

describe('Scheduler — validation', () => {
  it.each([0, -1, 1.5, Number.NaN])('rejects intervalMs=%s', (bad) => {
    const scheduler = new Scheduler();
    expect(() =>
      scheduler.schedule({
        job: { name: 'x', run: async () => ({ status: 'success' }) satisfies JobResult },
        intervalMs: bad,
      }),
    ).toThrow(ValidationError);
  });

  it('rejects duplicate job names (one name = one metric label value)', () => {
    const scheduler = new Scheduler();
    const job = (name: string): Job => ({
      name,
      run: async () => ({ status: 'success' }) satisfies JobResult,
    });
    scheduler.schedule({ job: job('flush-stats'), intervalMs: 100 });
    expect(() => scheduler.schedule({ job: job('flush-stats'), intervalMs: 100 })).toThrow(
      ValidationError,
    );
  });
});

describe('Scheduler.scheduleCron — node-cron integration (Stage 9 C1)', () => {
  // The cron-tick wall-clock test runs against REAL timers (small
  // sleep + a cron expression that fires every second). node-cron's
  // internal scheduling uses setTimeout based on Date.now() — fake
  // timers interact with it inconsistently across node-cron versions,
  // so a tight real-timer test is the only reliable pin for "tick
  // actually fires when expected." All the OTHER cron behaviors
  // (mutex, stop, validation) don't depend on cron firing per se —
  // they're unit-testable against task.now() or direct schedule
  // method calls.

  let scheduler: Scheduler;

  afterEach(async () => {
    await scheduler?.stop();
    scheduler = undefined as unknown as Scheduler;
  });

  it('cron job fires on its expression (1-second cron, ~1.5s wall-clock wait)', async () => {
    // `'* * * * * *'` — every second (node-cron extension for
    // seconds field; standard 5-field cron would mean every minute,
    // too slow for a unit test). The 1.5s wait covers at least one
    // tick deterministically.
    const run = vi.fn(async () => ({ status: 'success' }) satisfies JobResult);
    scheduler = new Scheduler();
    scheduler.scheduleCron({ job: { name: 'cron-job', run }, expression: '* * * * * *' });

    await new Promise((r) => setTimeout(r, 1500));
    expect(run.mock.calls.length).toBeGreaterThanOrEqual(1);
  }, 5000);

  it('mutex covers cron entries (overlapping cron firings skip with status=skipped)', async () => {
    // Cron fires every second; job runs ~1500ms. The second cron
    // fire (at t≈2s while first is still running) must skip.
    // Use 2.5s wait to capture at least one skip alongside the
    // running tick.
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const slowJob: Job = {
      name: 'slow-cron',
      run: async () => {
        await new Promise((r) => setTimeout(r, 1500));
        return { status: 'success' };
      },
    };
    scheduler = new Scheduler({ metrics });
    scheduler.scheduleCron({ job: slowJob, expression: '* * * * * *' });

    await new Promise((r) => setTimeout(r, 2500));

    const incCalls = metrics.inc.mock.calls.filter(
      ([n]: [string]) => n === 'worker_jobs_processed_total',
    );
    const skipCalls = incCalls.filter(
      ([, labels]: [string, Record<string, string>]) => labels.status === 'skipped',
    );
    // At least one skip must have happened — the slow job blocks a
    // subsequent cron fire. (Defensive: 'at least 1' not 'exactly N'
    // because real-timer scheduling jitter can produce 1 or 2 skips
    // depending on exactly when the test starts within the second.)
    expect(skipCalls.length).toBeGreaterThanOrEqual(1);
  }, 5000);

  it('stop() awaits in-flight cron tick before resolving', async () => {
    // Trigger one cron tick manually via task.now() (node-cron API
    // for "fire right now") to avoid waiting for the wall-clock
    // schedule. Then race stop() against the tick's completion.
    let resolveTick!: () => void;
    let tickFinished = false;
    const job: Job = {
      name: 'slow-cron-stop',
      run: async () => {
        await new Promise<void>((r) => {
          resolveTick = r;
        });
        tickFinished = true;
        return { status: 'success' };
      },
    };
    scheduler = new Scheduler();
    // Cron expression doesn't matter — we trigger manually.
    scheduler.scheduleCron({ job, expression: '0 0 * * *' });
    // Reach into the entry via task.now() — node-cron API to
    // synchronously kick off a tick without waiting for the
    // wall-clock schedule.
    // biome-ignore lint/suspicious/noExplicitAny: probing private state for in-test trigger
    const entry = (scheduler as any).entries[0];
    entry.task.now();
    // Yield so the tick callback registers in the microtask queue.
    await new Promise((r) => setImmediate(r));

    const stopPromise = scheduler.stop();
    let stopResolved = false;
    void stopPromise.then(() => {
      stopResolved = true;
    });
    // stop should NOT resolve until the tick finishes.
    await new Promise((r) => setTimeout(r, 50));
    expect(stopResolved).toBe(false);
    expect(tickFinished).toBe(false);
    // Release the tick.
    resolveTick();
    await stopPromise;
    expect(tickFinished).toBe(true);
    // Mark scheduler as already stopped so afterEach doesn't
    // double-stop. Idempotency itself is tested separately below.
    scheduler = undefined as unknown as Scheduler;
  }, 5000);

  it('rejects malformed cron expression (cron-parser fail-fast at schedule time)', () => {
    scheduler = new Scheduler();
    const job: Job = { name: 'bad-cron', run: async () => ({ status: 'success' }) };
    expect(() => scheduler.scheduleCron({ job, expression: 'not a cron' })).toThrow(
      ValidationError,
    );
    expect(() => scheduler.scheduleCron({ job, expression: '99 99 99 99 99' })).toThrow(
      ValidationError,
    );
    // Empty entries array — failed registration must NOT leave a
    // partial entry behind.
    // biome-ignore lint/suspicious/noExplicitAny: probing private state for invariant pin
    expect((scheduler as any).entries).toHaveLength(0);
    scheduler = undefined as unknown as Scheduler;
  });

  it('duplicate name rejected ACROSS kinds (interval first, then cron with same name)', () => {
    // Bug-pin: worker_jobs_processed_total{job_name} cardinality
    // requires that ONE name == ONE entry across ALL scheduling
    // primitives. A bug that scoped the duplicate-name check to
    // interval-only would corrupt the metric label space.
    scheduler = new Scheduler();
    const job = (name: string): Job => ({ name, run: async () => ({ status: 'success' }) });
    scheduler.schedule({ job: job('shared-name'), intervalMs: 1000 });
    expect(() =>
      scheduler.scheduleCron({ job: job('shared-name'), expression: '0 0 * * *' }),
    ).toThrow(ValidationError);
    // Reverse direction too — cron first, then interval.
    scheduler.scheduleCron({ job: job('cron-first'), expression: '0 0 * * *' });
    expect(() => scheduler.schedule({ job: job('cron-first'), intervalMs: 1000 })).toThrow(
      ValidationError,
    );
  });

  it('cron-parser / node-cron parity — common expression syntaxes accepted by both', () => {
    // Robustness pin: cron-parser is our fail-fast pre-check; node-
    // cron's runtime is what actually fires. If the two diverge on
    // what's valid, we'd see weird failure modes — cron-parser
    // accepts but node-cron throws inside the schedule() call, or
    // worse, vice versa where we accept input that never fires.
    //
    // This test schedules a job per expression and asserts no throw.
    // It's defensive; today both libs agree on this set, but if a
    // future version of either disagrees, this test surfaces the
    // delta before production sees it.
    scheduler = new Scheduler();
    const expressions = [
      '* * * * *', //         every minute (standard 5-field)
      '0 6 * * *', //         06:00 daily (our actual pricing-sync)
      '30 6 * * *', //        06:30 daily (our actual reconcile)
      '*/15 * * * *', //      every 15 min (step syntax)
      '0 9-17 * * 1-5', //    business hours Mon-Fri (range + range)
      '0 0,12 * * *', //      midnight + noon (list)
      '* * * * * *', //       every second (6-field seconds extension)
    ];
    for (const [i, expression] of expressions.entries()) {
      const job: Job = { name: `parity-${i}`, run: async () => ({ status: 'success' }) };
      expect(() => scheduler.scheduleCron({ job, expression })).not.toThrow();
    }
  });

  it('stop() is idempotent across cron + interval mixed entries', async () => {
    scheduler = new Scheduler();
    const job = (name: string): Job => ({ name, run: async () => ({ status: 'success' }) });
    scheduler.schedule({ job: job('interval-j'), intervalMs: 100 });
    scheduler.scheduleCron({ job: job('cron-j'), expression: '0 0 * * *' });
    await scheduler.stop();
    await expect(scheduler.stop()).resolves.toBeUndefined();
    // After stop, both kinds reject re-registration.
    expect(() => scheduler.schedule({ job: job('new-interval'), intervalMs: 100 })).toThrow(
      ValidationError,
    );
    expect(() => scheduler.scheduleCron({ job: job('new-cron'), expression: '0 0 * * *' })).toThrow(
      ValidationError,
    );
    scheduler = undefined as unknown as Scheduler;
  });
});
