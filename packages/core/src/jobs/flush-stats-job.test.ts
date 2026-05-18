import { ValidationError } from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import type { ClickHouseStatsWriter, DrainResult } from '../stats/writer.js';
import { FlushStatsJob } from './flush-stats-job.js';

/**
 * Unit tests for `FlushStatsJob`. The job is a thin wrapper around
 * `ClickHouseStatsWriter.drainOnce()`, so the writer is mocked
 * with a queue of pre-canned `DrainResult` returns. Integration with
 * the real writer + Redis + ClickHouse is covered by Stage 8 C6.
 */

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

function makeWriter(results: Array<DrainResult | Error>): {
  writer: Pick<ClickHouseStatsWriter, 'drainOnce'>;
  calls: () => number;
} {
  let i = 0;
  const drainOnce = vi.fn(async () => {
    const next = results[i++];
    if (next === undefined) {
      // Default to empty buffer if test under-specified — exposes
      // bugs where the job loops forever.
      return { written: 0, reEnqueued: 0, lost: 0 } satisfies DrainResult;
    }
    if (next instanceof Error) throw next;
    return next;
  });
  return {
    writer: { drainOnce } as unknown as ClickHouseStatsWriter,
    calls: () => drainOnce.mock.calls.length,
  };
}

describe('FlushStatsJob — status mapping', () => {
  it('empty buffer (first drain returns all zeros) → status=skipped reason=empty_buffer', async () => {
    const { writer, calls } = makeWriter([{ written: 0, reEnqueued: 0, lost: 0 }]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    const result = await job.run();
    expect(result.status).toBe('skipped');
    expect(result.details).toMatchObject({
      reason: 'empty_buffer',
      drainCount: 1,
      written: 0,
      reEnqueued: 0,
      lost: 0,
    });
    // Loop exits on first empty result — only one drainOnce call.
    expect(calls()).toBe(1);
  });

  it('writes one batch, next drain is empty → status=success', async () => {
    const { writer, calls } = makeWriter([
      { written: 123, reEnqueued: 0, lost: 0 },
      { written: 0, reEnqueued: 0, lost: 0 },
    ]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    const result = await job.run();
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({
      drainCount: 2,
      written: 123,
      reEnqueued: 0,
      lost: 0,
    });
    expect(calls()).toBe(2);
    expect(result.details).not.toHaveProperty('truncatedByBudget');
    expect(result.details).not.toHaveProperty('reason');
  });

  it('multiple successful drains → success with aggregated counts', async () => {
    // Simulate a busy worker: three full batches drained, then empty.
    const { writer, calls } = makeWriter([
      { written: 500, reEnqueued: 0, lost: 0 },
      { written: 500, reEnqueued: 0, lost: 0 },
      { written: 200, reEnqueued: 0, lost: 0 },
      { written: 0, reEnqueued: 0, lost: 0 },
    ]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    const result = await job.run();
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({
      drainCount: 4,
      written: 1200,
      reEnqueued: 0,
      lost: 0,
    });
    expect(calls()).toBe(4);
  });

  it('ClickHouse insert failed and writer re-pushed → status=partial', async () => {
    // drainOnce returns reEnqueued > 0 (writer re-pushed to Redis).
    // We treat as partial — work was attempted, not all succeeded.
    const { writer } = makeWriter([
      { written: 0, reEnqueued: 50, lost: 0 },
      { written: 0, reEnqueued: 0, lost: 0 },
    ]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    const result = await job.run();
    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({
      drainCount: 2,
      written: 0,
      reEnqueued: 50,
      lost: 0,
    });
  });

  it('lost events (CH and Redis both failed) → status=partial with lost count', async () => {
    const { writer } = makeWriter([
      { written: 0, reEnqueued: 0, lost: 30 },
      { written: 0, reEnqueued: 0, lost: 0 },
    ]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    const result = await job.run();
    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({ lost: 30 });
  });

  it('mixed batches (success + re-push + success) → status=partial', async () => {
    // Bug-pin: even though some batches succeed cleanly, ANY re-push
    // demotes the tick to partial.
    const { writer } = makeWriter([
      { written: 500, reEnqueued: 0, lost: 0 },
      { written: 0, reEnqueued: 100, lost: 0 },
      { written: 200, reEnqueued: 0, lost: 0 },
      { written: 0, reEnqueued: 0, lost: 0 },
    ]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    const result = await job.run();
    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({
      drainCount: 4,
      written: 700,
      reEnqueued: 100,
      lost: 0,
    });
  });
});

describe('FlushStatsJob — fail path', () => {
  it('drainOnce throws → status=fail + error log + counters reflect partial work before throw', async () => {
    // First drain succeeds (10 events written), second throws.
    const logger = makeLogger();
    const { writer } = makeWriter([
      { written: 10, reEnqueued: 0, lost: 0 },
      new Error('redis unavailable'),
    ]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter, logger });
    const result = await job.run();
    expect(result.status).toBe('fail');
    expect(result.details).toMatchObject({
      reason: 'drain_threw',
      drainCount: 1, // counter increments AFTER successful return; throw is at drainCount=1
      written: 10,
    });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'flush_stats_drain_threw',
        jobName: 'flush-stats',
      }),
      expect.stringContaining('drainOnce threw'),
    );
  });

  it('drainOnce throws on first call → status=fail with zero counters', async () => {
    const { writer } = makeWriter([new Error('boom')]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    const result = await job.run();
    expect(result.status).toBe('fail');
    expect(result.details).toMatchObject({
      drainCount: 0,
      written: 0,
      reEnqueued: 0,
      lost: 0,
    });
  });
});

describe('FlushStatsJob — wall-time budget', () => {
  it('truncates the drain loop when wallTimeBudgetMs is exceeded → status=partial truncatedByBudget=true', async () => {
    // Each drainOnce sleeps 60ms (real timer, fine for this small test).
    // Budget = 100ms → expect ~2 iterations max, then truncate.
    let i = 0;
    const drainOnce = vi.fn(async () => {
      i++;
      await new Promise<void>((r) => setTimeout(r, 60));
      // Always return progress — without the budget cap, we'd loop forever.
      return { written: 10, reEnqueued: 0, lost: 0 } satisfies DrainResult;
    });
    const writer = { drainOnce } as unknown as ClickHouseStatsWriter;
    const job = new FlushStatsJob({ writer, wallTimeBudgetMs: 100 });
    const result = await job.run();
    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({ truncatedByBudget: true });
    // At least one drain ran; bounded by budget / per-drain sleep.
    expect(i).toBeGreaterThanOrEqual(1);
    expect(i).toBeLessThanOrEqual(5); // generous upper bound for CI jitter
  });

  it('does NOT set truncatedByBudget on empty-buffer skip', async () => {
    const { writer } = makeWriter([{ written: 0, reEnqueued: 0, lost: 0 }]);
    const job = new FlushStatsJob({
      writer: writer as ClickHouseStatsWriter,
      wallTimeBudgetMs: 1, // tiny budget — but loop exits on empty first
    });
    const result = await job.run();
    expect(result.status).toBe('skipped');
    expect(result.details).not.toHaveProperty('truncatedByBudget');
  });
});

describe('FlushStatsJob — bounded-cardinality details (Sentry/log discipline)', () => {
  it('details payload contains only numeric counters + bounded reason — no unbounded values', async () => {
    // Pin: future contributors must not stuff project_id / request_id /
    // model into details, even if they think it'd help logs. The job
    // is a metric-emitting unit; details flow into pino, not labels,
    // but we still keep them bounded for Sentry grouping.
    const { writer } = makeWriter([{ written: 100, reEnqueued: 0, lost: 0 }]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    const result = await job.run();
    const details = result.details as Record<string, unknown>;
    const allowedKeys = new Set([
      'drainCount',
      'written',
      'reEnqueued',
      'lost',
      'durationMs',
      'truncatedByBudget',
      'reason',
    ]);
    for (const key of Object.keys(details)) {
      expect(allowedKeys.has(key)).toBe(true);
    }
  });

  it('name is the bounded label "flush-stats" — must not be parameterized', async () => {
    // One Job instance = one job_name metric label value. If the
    // constructor accidentally lets `name` be overridden per
    // instance, cardinality explodes (one series per worker pod, etc).
    const { writer } = makeWriter([{ written: 0, reEnqueued: 0, lost: 0 }]);
    const job = new FlushStatsJob({ writer: writer as ClickHouseStatsWriter });
    expect(job.name).toBe('flush-stats');
  });
});

describe('FlushStatsJob — validation', () => {
  it.each([0, -1, 1.5, Number.NaN])('rejects wallTimeBudgetMs=%s', async (bad) => {
    const { writer } = makeWriter([]);
    expect(
      () =>
        new FlushStatsJob({
          writer: writer as ClickHouseStatsWriter,
          wallTimeBudgetMs: bad,
        }),
    ).toThrow(ValidationError);
  });

  it('accepts no wallTimeBudgetMs (uses default)', () => {
    const { writer } = makeWriter([]);
    expect(() => new FlushStatsJob({ writer: writer as ClickHouseStatsWriter })).not.toThrow();
  });
});
