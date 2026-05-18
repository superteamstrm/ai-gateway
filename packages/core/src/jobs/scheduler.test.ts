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
