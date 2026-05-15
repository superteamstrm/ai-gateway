import type { MetricsRecorder } from '@ai-gateway/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from './app.js';

function makeMetrics(): MetricsRecorder & { inc: ReturnType<typeof vi.fn> } {
  return { inc: vi.fn() };
}

describe('registerShutdownHooks via buildApp({ lifecycle })', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  afterEach(async () => {
    if (app) await app.close();
  });

  it('executes hooks in LIFO order: statsWriter → redis → db', async () => {
    const callOrder: string[] = [];
    const db = {
      close: vi.fn(async () => {
        callOrder.push('db');
      }),
    };
    const redis = {
      quit: vi.fn(async () => {
        callOrder.push('redis');
        return 'OK' as const;
      }),
    };
    const statsWriter = {
      drainOnce: vi.fn(async () => {
        callOrder.push('writer');
        return { written: 0, reEnqueued: 0, lost: 0 };
      }),
    };

    app = await buildApp({
      logger: false,
      lifecycle: { db, redis, statsWriter },
      metrics: makeMetrics(),
    });
    await app.close();

    expect(callOrder).toEqual(['writer', 'redis', 'db']);
  });

  it('drain runs until buffer is empty', async () => {
    const writer = {
      drainOnce: vi
        .fn()
        .mockResolvedValueOnce({ written: 10, reEnqueued: 0, lost: 0 })
        .mockResolvedValueOnce({ written: 5, reEnqueued: 0, lost: 0 })
        .mockResolvedValueOnce({ written: 0, reEnqueued: 0, lost: 0 }),
    };
    const metrics = makeMetrics();
    app = await buildApp({
      logger: false,
      lifecycle: { statsWriter: writer },
      metrics,
    });
    await app.close();

    // Three calls: two with work + one empty signaling done.
    expect(writer.drainOnce).toHaveBeenCalledTimes(3);
    expect(metrics.inc).not.toHaveBeenCalled();
  });

  it('drain sub-timeout: emits stats_shutdown_flush_failed_total{reason=timeout}', async () => {
    // drainOnce hangs forever — sub-timeout must trip.
    const writer = {
      drainOnce: vi.fn(
        () =>
          new Promise<{ written: number; reEnqueued: number; lost: number }>(() => {
            /* never resolves */
          }),
      ),
    };
    const metrics = makeMetrics();
    app = await buildApp({
      logger: false,
      lifecycle: { statsWriter: writer },
      metrics,
      shutdownDrainTimeoutMs: 30, // very short for the test
    });
    await app.close();

    expect(metrics.inc).toHaveBeenCalledWith('stats_shutdown_flush_failed_total', {
      reason: 'timeout',
    });
  });

  it('error in one hook does NOT prevent the others from running', async () => {
    const callOrder: string[] = [];
    const db = {
      close: vi.fn(async () => {
        callOrder.push('db');
      }),
    };
    const redis = {
      quit: vi.fn(async () => {
        callOrder.push('redis-failed');
        throw new Error('redis.quit failed');
      }),
    };
    const statsWriter = {
      drainOnce: vi.fn(async () => {
        callOrder.push('writer');
        return { written: 0, reEnqueued: 0, lost: 0 };
      }),
    };

    app = await buildApp({
      logger: false,
      lifecycle: { db, redis, statsWriter },
      metrics: makeMetrics(),
    });
    // app.close() should NOT throw even though redis.quit rejected.
    await expect(app.close()).resolves.toBeUndefined();
    // All three hooks ran in correct order.
    expect(callOrder).toEqual(['writer', 'redis-failed', 'db']);
  });

  it('only registers hooks for handles that are provided (db only)', async () => {
    const db = { close: vi.fn(async () => {}) };
    app = await buildApp({
      logger: false,
      lifecycle: { db },
      metrics: makeMetrics(),
    });
    await app.close();
    expect(db.close).toHaveBeenCalledTimes(1);
  });

  it('no-op when lifecycle is omitted (existing /health smoke path stays unchanged)', async () => {
    app = await buildApp({ logger: false });
    // Should still close cleanly without lifecycle handles.
    await expect(app.close()).resolves.toBeUndefined();
  });
});
