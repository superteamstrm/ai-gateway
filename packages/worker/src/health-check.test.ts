import { describe, expect, it, vi } from 'vitest';
import { pingInfrastructure } from './health-check.js';

/**
 * Unit tests for `pingInfrastructure`. The check itself is small —
 * `Promise.allSettled` over three pings — but the failure-aggregation
 * behavior is load-bearing for deployment-loop diagnosis. Pin all
 * three success/failure permutations explicitly.
 */

interface MockDeps {
  db: { pool: { query: ReturnType<typeof vi.fn> } };
  redis: { ping: ReturnType<typeof vi.fn> };
  clickhouse: { client: { ping: ReturnType<typeof vi.fn> } };
}

function makeDeps(
  opts: {
    db?: 'ok' | Error;
    redis?: 'ok' | Error;
    ch?: 'ok' | Error;
  } = {},
): MockDeps {
  const okOrFail = <T>(spec: 'ok' | Error | undefined, okValue: T) =>
    vi.fn(async () => {
      if (spec instanceof Error) throw spec;
      return okValue;
    });
  return {
    db: { pool: { query: okOrFail(opts.db, { rows: [{ '?column?': 1 }] }) } },
    redis: { ping: okOrFail(opts.redis, 'PONG') },
    clickhouse: { client: { ping: okOrFail(opts.ch, { success: true }) } },
  };
}

describe('pingInfrastructure', () => {
  it('resolves silently when all three pings succeed', async () => {
    const deps = makeDeps();
    await expect(
      pingInfrastructure(deps as unknown as Parameters<typeof pingInfrastructure>[0]),
    ).resolves.toBeUndefined();
    // All three pings were actually called — parallel exec.
    expect(deps.db.pool.query).toHaveBeenCalledTimes(1);
    expect(deps.redis.ping).toHaveBeenCalledTimes(1);
    expect(deps.clickhouse.client.ping).toHaveBeenCalledTimes(1);
  });

  it('throws when db ping fails — message lists which client failed', async () => {
    const deps = makeDeps({ db: new Error('connection refused') });
    await expect(
      pingInfrastructure(deps as unknown as Parameters<typeof pingInfrastructure>[0]),
    ).rejects.toThrow(/connectivity check failed.*db/);
  });

  it('throws when redis ping fails', async () => {
    const deps = makeDeps({ redis: new Error('NOAUTH') });
    await expect(
      pingInfrastructure(deps as unknown as Parameters<typeof pingInfrastructure>[0]),
    ).rejects.toThrow(/connectivity check failed.*redis/);
  });

  it('throws when clickhouse ping fails', async () => {
    const deps = makeDeps({ ch: new Error('socket hang up') });
    await expect(
      pingInfrastructure(deps as unknown as Parameters<typeof pingInfrastructure>[0]),
    ).rejects.toThrow(/connectivity check failed.*clickhouse/);
  });

  it('aggregates multiple failures into one message but preserves the first as `cause`', async () => {
    // Pin: deployment diagnosis wants to know "what was broken"
    // (the message), and Sentry / structured logs want the first
    // root cause (the `cause` chain) for grouping.
    const dbErr = new Error('pg unreachable');
    const redisErr = new Error('redis timeout');
    const deps = makeDeps({ db: dbErr, redis: redisErr });
    try {
      await pingInfrastructure(deps as unknown as Parameters<typeof pingInfrastructure>[0]);
      throw new Error('expected to throw');
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect((err as Error).message).toMatch(/connectivity check failed.*db.*redis/);
      // `cause` is the first failure (deterministic order: db, redis, clickhouse).
      expect((err as Error).cause).toBe(dbErr);
    }
  });

  it('all three failing → single error, three names in message', async () => {
    const deps = makeDeps({
      db: new Error('db down'),
      redis: new Error('redis down'),
      ch: new Error('ch down'),
    });
    await expect(
      pingInfrastructure(deps as unknown as Parameters<typeof pingInfrastructure>[0]),
    ).rejects.toThrow(/db.*redis.*clickhouse/);
  });

  it('parallel execution — does not short-circuit on first failure', async () => {
    // If we accidentally regressed to `Promise.all` instead of
    // `Promise.allSettled`, redis and ch ping would not be invoked
    // once db rejects. Pin so a refactor that "simplifies" the
    // helper doesn't break the parallelism property.
    const deps = makeDeps({ db: new Error('db down') });
    await expect(
      pingInfrastructure(deps as unknown as Parameters<typeof pingInfrastructure>[0]),
    ).rejects.toThrow();
    expect(deps.redis.ping).toHaveBeenCalledTimes(1);
    expect(deps.clickhouse.client.ping).toHaveBeenCalledTimes(1);
  });
});
