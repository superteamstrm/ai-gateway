import { type Clock, type ProjectId, ValidationError, toProjectId } from '@ai-gateway/shared';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../cache/client.js';
import {
  DEFAULT_RPM,
  RATE_LIMIT_COUNT_LUA_SCRIPT,
  RATE_LIMIT_LUA_SCRIPT,
  RateLimitService,
  WINDOW_MS,
} from './rate-limit-service.js';

/**
 * Tests for the atomic sliding-window rate limiter.
 *
 * ioredis-mock uses fengari (Lua-to-JS interpreter) for
 * `defineCommand` scripts, so the same script body that runs
 * against real Redis executes here. C6's gated live test confirms
 * fengari vs real-Redis-Lua parity end-to-end.
 */

const PROJECT_ID: ProjectId = toProjectId('11111111-1111-1111-1111-111111111111');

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

function makeManualClock(initial: Date) {
  let current = initial;
  return {
    clock: { now: () => current } satisfies Clock,
    advance: (ms: number) => {
      current = new Date(current.getTime() + ms);
    },
    set: (d: Date) => {
      current = d;
    },
  };
}

describe('RATE_LIMIT_LUA_SCRIPT — snapshot', () => {
  // Pins the exact Lua source. A silent refactor (whitespace,
  // reordered ops, swapped ZADD/PEXPIRE order) would compile and
  // pass behavioral tests but might subtly break race semantics.
  // Snapshot fails fast on ANY change; reviewer reads the diff to
  // decide whether the change is intentional. Optional but cheap.
  it('script body is locked', () => {
    expect(RATE_LIMIT_LUA_SCRIPT).toMatchSnapshot();
  });

  it('rejects non-numeric ARGV via redis.error_reply (defense against malformed callers)', () => {
    // Even though the JS-side `consume()` validates, the script
    // defends itself too — if a future caller (different service,
    // direct EVAL from CLI, refactor mistake) passes garbage to
    // ARGV[1..3], Redis surfaces an explicit error rather than
    // silently coercing or NPE-ing on a `nil - nil` expression.
    expect(RATE_LIMIT_LUA_SCRIPT).toContain('redis.error_reply');
    expect(RATE_LIMIT_LUA_SCRIPT).toContain('ARGV[1..3]');
  });

  it('contains the four critical ops in order', () => {
    // Belt-and-suspenders to the snapshot — explicit assertions
    // about the load-bearing operations and their order. The
    // snapshot catches text drift; this catches semantic
    // reordering that happens to preserve formatting.
    const i1 = RATE_LIMIT_LUA_SCRIPT.indexOf('ZREMRANGEBYSCORE');
    const i2 = RATE_LIMIT_LUA_SCRIPT.indexOf('ZCARD');
    const i3 = RATE_LIMIT_LUA_SCRIPT.indexOf('ZADD');
    const i4 = RATE_LIMIT_LUA_SCRIPT.indexOf('PEXPIRE');
    expect(i1).toBeGreaterThan(-1);
    expect(i2).toBeGreaterThan(i1);
    expect(i3).toBeGreaterThan(i2);
    expect(i4).toBeGreaterThan(i3);
  });
});

describe('RateLimitService.consume — semantics', () => {
  let redis: RedisClient;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(async () => {
    redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
    logger = makeLogger();
  });

  afterEach(async () => {
    await redis.quit();
  });

  it('allows when ZSET is empty', async () => {
    const service = new RateLimitService({ redis, defaultRpm: 5 });
    const decision = await service.consume({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    expect(decision).toEqual({ allowed: true });
  });

  it('allows exactly limit requests, blocks the (limit+1)th', async () => {
    const service = new RateLimitService({ redis, defaultRpm: 3 });
    for (let i = 0; i < 3; i++) {
      const d = await service.consume({
        projectId: PROJECT_ID,
        limitRpm: null,
        authSource: 'jwt',
      });
      expect(d.allowed, `call ${i} should be allowed`).toBe(true);
    }
    const blocked = await service.consume({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    expect(blocked.allowed).toBe(false);
    // Retry-After is computed as ceil(retryMs/1000), floored to 1.
    // With fresh entries the earliest-entry timestamp is "just
    // now", so the full window has to elapse → ~60s.
    expect(blocked.retryAfterSec).toBeGreaterThan(0);
    expect(blocked.retryAfterSec).toBeLessThanOrEqual(60);
  });

  it('sliding window: after windowMs elapses, oldest entries expire and quota frees', async () => {
    const { clock, advance } = makeManualClock(new Date('2026-05-18T12:00:00.000Z'));
    const service = new RateLimitService({ redis, defaultRpm: 2, clock });

    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    const blocked = await service.consume({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    expect(blocked.allowed).toBe(false);

    // Advance just past the window (60s + 1ms). Earliest entries
    // are now outside the window — ZREMRANGEBYSCORE drops them,
    // ZCARD goes back to 0, quota is fresh.
    advance(WINDOW_MS + 1);
    const allowed = await service.consume({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    expect(allowed.allowed).toBe(true);
  });

  it('per-project: project A hitting limit does NOT affect project B', async () => {
    const projectB = toProjectId('22222222-2222-2222-2222-222222222222');
    const service = new RateLimitService({ redis, defaultRpm: 2 });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    const blockedA = await service.consume({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    expect(blockedA.allowed).toBe(false);

    // Project B has its own fresh quota.
    const allowedB = await service.consume({
      projectId: projectB,
      limitRpm: null,
      authSource: 'jwt',
    });
    expect(allowedB.allowed).toBe(true);
  });
});

describe('RateLimitService.consume — limit resolution', () => {
  let redis: RedisClient;

  beforeEach(async () => {
    redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
  });

  afterEach(async () => {
    await redis.quit();
  });

  it('null limitRpm uses constructor defaultRpm', async () => {
    const service = new RateLimitService({ redis, defaultRpm: 1 });
    const a = await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    expect(a.allowed).toBe(true);
    const b = await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    expect(b.allowed).toBe(false);
  });

  it('null limitRpm uses 60 RPM when no defaultRpm supplied', async () => {
    // Stage 7 contract: DEFAULT_RPM = 60 unless operator overrides.
    expect(DEFAULT_RPM).toBe(60);
    const service = new RateLimitService({ redis });
    // Just verify the property went through — full 60-rep test
    // is over-prescriptive. Stress test (below) hits the limit
    // with a non-default value for the actual concurrency pin.
    for (let i = 0; i < 60; i++) {
      const d = await service.consume({
        projectId: PROJECT_ID,
        limitRpm: null,
        authSource: 'jwt',
      });
      expect(d.allowed, `request ${i} of 60 should be allowed`).toBe(true);
    }
    const blocked = await service.consume({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    expect(blocked.allowed).toBe(false);
  });

  it('per-project limitRpm OVERRIDES the constructor default', async () => {
    const service = new RateLimitService({ redis, defaultRpm: 100 });
    // Project has a tight override of 2.
    const a = await service.consume({ projectId: PROJECT_ID, limitRpm: 2, authSource: 'jwt' });
    const b = await service.consume({ projectId: PROJECT_ID, limitRpm: 2, authSource: 'jwt' });
    const c = await service.consume({ projectId: PROJECT_ID, limitRpm: 2, authSource: 'jwt' });
    expect(a.allowed).toBe(true);
    expect(b.allowed).toBe(true);
    expect(c.allowed).toBe(false);
  });

  it.each([0, -1, 1.5, Number.NaN])(
    'rejects limitRpm=%s as ValidationError (misconfig, not soft fail)',
    async (bad) => {
      const service = new RateLimitService({ redis });
      await expect(
        service.consume({ projectId: PROJECT_ID, limitRpm: bad, authSource: 'jwt' }),
      ).rejects.toBeInstanceOf(ValidationError);
    },
  );

  it.each([0, -1, 1.5])('rejects constructor defaultRpm=%s as ValidationError', (bad) => {
    expect(() => new RateLimitService({ redis, defaultRpm: bad })).toThrow(ValidationError);
  });
});

describe('RateLimitService.consume — Retry-After math', () => {
  let redis: RedisClient;

  beforeEach(async () => {
    redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
  });

  afterEach(async () => {
    await redis.quit();
  });

  it('computes retryAfterSec = ceil(retryMs/1000), clamped to >= 1', async () => {
    const { clock, advance } = makeManualClock(new Date('2026-05-18T12:00:00.000Z'));
    const service = new RateLimitService({ redis, defaultRpm: 1, clock });

    // Fill the slot at t=0.
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });

    // Block at t+59.5s — earliest entry's window expires at
    // t+60s, so retry_ms ≈ 500, ceil → 1.
    advance(WINDOW_MS - 500);
    const blocked = await service.consume({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterSec).toBe(1);
  });

  it('retryAfterSec ≈ 60 when blocking immediately after filling the window', async () => {
    const { clock } = makeManualClock(new Date('2026-05-18T12:00:00.000Z'));
    const service = new RateLimitService({ redis, defaultRpm: 1, clock });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    const blocked = await service.consume({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    // Clock hasn't advanced — full window must elapse.
    expect(blocked.retryAfterSec).toBe(60);
  });
});

describe('RateLimitService.consume — logging', () => {
  let redis: RedisClient;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(async () => {
    redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
    logger = makeLogger();
  });

  afterEach(async () => {
    await redis.quit();
  });

  it('emits structured warn log on block, with projectId + limitRpm + retryAfterSec', async () => {
    const service = new RateLimitService({ redis, defaultRpm: 1, logger });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'api_key' });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'api_key' });

    expect(logger.warn).toHaveBeenCalledTimes(1);
    const [payload, msg] = logger.warn.mock.calls[0] ?? [];
    expect(payload).toMatchObject({
      event: 'rate_limit_blocked',
      projectId: PROJECT_ID,
      authSource: 'api_key',
      limitRpm: 1,
    });
    // retryAfterSec is dynamic but must be a positive integer.
    expect(typeof (payload as { retryAfterSec: number }).retryAfterSec).toBe('number');
    expect((payload as { retryAfterSec: number }).retryAfterSec).toBeGreaterThan(0);
    expect(msg).toBe('rate limit exceeded');
  });

  it('does NOT log on allow — only blocks are logged', async () => {
    const service = new RateLimitService({ redis, defaultRpm: 5, logger });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    expect(logger.warn).not.toHaveBeenCalled();
    expect(logger.info).not.toHaveBeenCalled();
  });
});

describe('RateLimitService.consume — concurrency stress (Lua atomicity)', () => {
  // The load-bearing pin. If a future refactor splits the Lua
  // into multiple commands (or moves any operation to JS), this
  // test fails because concurrent JS callers race between
  // ZCARD-read and ZADD-write.
  it('200 concurrent calls with limit=50 → exactly 50 allowed + 150 blocked', async () => {
    const redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
    const service = new RateLimitService({ redis, defaultRpm: 50 });

    const results = await Promise.all(
      Array.from({ length: 200 }, () =>
        service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' }),
      ),
    );

    const allowed = results.filter((r) => r.allowed === true);
    const blocked = results.filter((r) => r.allowed === false);
    expect(allowed).toHaveLength(50);
    expect(blocked).toHaveLength(150);

    // Every blocked decision carries a retryAfterSec.
    for (const b of blocked) {
      expect(b.retryAfterSec).toBeGreaterThan(0);
      expect(b.retryAfterSec).toBeLessThanOrEqual(60);
    }

    await redis.quit();
  });

  it('same-ms collision: many calls at identical clock.now() each ZADD a unique member', async () => {
    // crypto.randomBytes(4) defends against ZADD member collisions
    // when the timestamp prefix is identical. With limit=10 and
    // 10 concurrent calls at the same simulated time, all 10
    // must be admitted — if random suffix were absent, ZADD
    // would dedupe and we'd only see N-distinct allowed entries.
    const redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
    const { clock } = makeManualClock(new Date('2026-05-18T12:00:00.000Z'));
    const service = new RateLimitService({ redis, defaultRpm: 10, clock });

    const results = await Promise.all(
      Array.from({ length: 10 }, () =>
        service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' }),
      ),
    );
    expect(results.every((r) => r.allowed === true)).toBe(true);

    // Confirm via raw Redis: ZCARD must equal 10 — no dedup.
    const card = await redis.zcard(`ratelimit:${PROJECT_ID}`);
    expect(card).toBe(10);

    await redis.quit();
  });
});

describe('RateLimitService — defineCommand registration', () => {
  it('registers rateLimitCheck EXACTLY ONCE per Redis client, even with multiple service instances', async () => {
    // Strict pin via spy: two RateLimitService instances sharing
    // one Redis client must call `defineCommand` exactly once
    // total. The detection guard inside the constructor
    // (`hasRateLimitCheck`) is what enforces this — a future
    // refactor that drops the guard would still pass the "doesn't
    // crash" check but waste work re-loading the script on every
    // service construction.
    //
    // Practical concern: gateway + Stage 8 worker may run in the
    // same process and instantiate their own RateLimitService
    // pointing at the same Redis client.
    const redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
    const defineSpy = vi.spyOn(redis, 'defineCommand');

    const a = new RateLimitService({ redis, defaultRpm: 5 });
    const b = new RateLimitService({ redis, defaultRpm: 5 });
    const c = new RateLimitService({ redis, defaultRpm: 5 });

    // 3 service instances → exactly 1 defineCommand call.
    const rateLimitCalls = defineSpy.mock.calls.filter(
      ([name]: [string]) => name === 'rateLimitCheck',
    );
    expect(rateLimitCalls).toHaveLength(1);

    // All instances functional (proves the shared command works).
    const d1 = await a.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    const d2 = await b.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    const d3 = await c.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    expect(d1.allowed).toBe(true);
    expect(d2.allowed).toBe(true);
    expect(d3.allowed).toBe(true);

    defineSpy.mockRestore();
    await redis.quit();
  });

  it('mixed-project concurrency: 100A + 100B with limit=50 → exactly 50A allowed + 50B allowed', async () => {
    // Defends against a refactor that accidentally uses a shared
    // key (no project_id namespacing) — that would make A and B
    // share quota, and the 200 calls would yield 50 allowed total
    // instead of 100 (50 per project).
    //
    // Also a defensive pin against a Lua bug that mixes ZSET
    // entries across keys (impossible by Redis semantics, but
    // the script could in theory be miswritten to use KEYS[1]
    // for one operation and a hardcoded key for another).
    const projectA = toProjectId('aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa');
    const projectB = toProjectId('bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb');
    const redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
    const service = new RateLimitService({ redis, defaultRpm: 50 });

    const calls = [
      ...Array.from({ length: 100 }, () => ({ projectId: projectA }) as const),
      ...Array.from({ length: 100 }, () => ({ projectId: projectB }) as const),
    ];
    const results = await Promise.all(
      calls.map((c) => service.consume({ ...c, limitRpm: null, authSource: 'jwt' })),
    );

    const aResults = results.slice(0, 100);
    const bResults = results.slice(100);
    const aAllowed = aResults.filter((r) => r.allowed === true).length;
    const bAllowed = bResults.filter((r) => r.allowed === true).length;
    expect(aAllowed).toBe(50);
    expect(bAllowed).toBe(50);

    // Confirm key isolation by reading both ZSETs from raw Redis.
    const cardA = await redis.zcard(`ratelimit:${projectA}`);
    const cardB = await redis.zcard(`ratelimit:${projectB}`);
    expect(cardA).toBe(50);
    expect(cardB).toBe(50);

    await redis.quit();
  });
});

describe('RATE_LIMIT_COUNT_LUA_SCRIPT — snapshot', () => {
  it('script body is locked', () => {
    expect(RATE_LIMIT_COUNT_LUA_SCRIPT).toMatchSnapshot();
  });

  it('runs ZREMRANGEBYSCORE before ZCARD (prune then count)', () => {
    // Order matters: counting before prune would return stale
    // entries that don't reflect the current window.
    const i1 = RATE_LIMIT_COUNT_LUA_SCRIPT.indexOf('ZREMRANGEBYSCORE');
    const i2 = RATE_LIMIT_COUNT_LUA_SCRIPT.indexOf('ZCARD');
    expect(i1).toBeGreaterThan(-1);
    expect(i2).toBeGreaterThan(i1);
  });

  it('does NOT contain ZADD or PEXPIRE — purely read-only path', () => {
    // The whole point of this script is no consume() side-effect.
    // A future "optimization" that adds either op would break the
    // contract that readOnlyCheck doesn't mutate the limit window.
    expect(RATE_LIMIT_COUNT_LUA_SCRIPT).not.toContain('ZADD');
    expect(RATE_LIMIT_COUNT_LUA_SCRIPT).not.toContain('PEXPIRE');
  });
});

describe('RateLimitService.readOnlyCheck — Stage 10 stats endpoint support', () => {
  let redis: RedisClient;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(async () => {
    redis = new (RedisMock as unknown as new () => RedisClient)();
    await redis.flushall();
    logger = makeLogger();
  });

  afterEach(async () => {
    await redis.quit();
  });

  it('returns 0 currentRpm for unseen project (no ZSET yet)', async () => {
    const service = new RateLimitService({ redis, logger });
    const result = await service.readOnlyCheck({
      projectId: PROJECT_ID,
      limitRpm: null,
    });
    expect(result).toEqual({ currentRpm: 0, limitRpm: DEFAULT_RPM });
  });

  it('returns N after N consume() calls — read-only check sees prior consumes', async () => {
    const service = new RateLimitService({ redis, logger });
    for (let i = 0; i < 7; i++) {
      await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    }
    const result = await service.readOnlyCheck({
      projectId: PROJECT_ID,
      limitRpm: null,
    });
    expect(result.currentRpm).toBe(7);
    expect(result.limitRpm).toBe(DEFAULT_RPM);
  });

  it('does NOT add to the ZSET — second readOnlyCheck sees same count', async () => {
    // Critical invariant: calling readOnlyCheck N times should
    // not inflate the count by N. The bug-class would be calling
    // ZADD inside the read path; this test pins it directly.
    const service = new RateLimitService({ redis, logger });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    // Three reads — each must return the same value.
    const r1 = await service.readOnlyCheck({ projectId: PROJECT_ID, limitRpm: null });
    const r2 = await service.readOnlyCheck({ projectId: PROJECT_ID, limitRpm: null });
    const r3 = await service.readOnlyCheck({ projectId: PROJECT_ID, limitRpm: null });
    expect(r1.currentRpm).toBe(2);
    expect(r2.currentRpm).toBe(2);
    expect(r3.currentRpm).toBe(2);
    // Verify via raw Redis too — ZSET size shouldn't grow either.
    const card = await redis.zcard(`ratelimit:${PROJECT_ID}`);
    expect(card).toBe(2);
  });

  it('respects per-project limitRpm override', async () => {
    const service = new RateLimitService({ redis, logger });
    const result = await service.readOnlyCheck({
      projectId: PROJECT_ID,
      limitRpm: 600, // custom per-project quota
    });
    expect(result.limitRpm).toBe(600);
  });

  it('respects defaultRpm constructor override', async () => {
    const service = new RateLimitService({ redis, logger, defaultRpm: 120 });
    const result = await service.readOnlyCheck({
      projectId: PROJECT_ID,
      limitRpm: null, // null → fall through to defaultRpm
    });
    expect(result.limitRpm).toBe(120);
  });

  it('prunes stale entries before counting (matches consume() semantic)', async () => {
    // Insert a consume in the PAST (>60s ago). readOnlyCheck
    // should see 0 — same way the next consume() would after
    // its own ZREMRANGEBYSCORE prune.
    const manualClock = makeManualClock(new Date('2026-05-19T12:00:00Z'));
    const service = new RateLimitService({ redis, logger, clock: manualClock.clock });
    await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    // Advance time past the window.
    manualClock.advance(WINDOW_MS + 1000);
    // Read-only check at the new time → stale entry pruned, count=0.
    const result = await service.readOnlyCheck({
      projectId: PROJECT_ID,
      limitRpm: null,
    });
    expect(result.currentRpm).toBe(0);
  });

  it('rejects malformed limitRpm with ValidationError (defensive — same as consume)', async () => {
    const service = new RateLimitService({ redis, logger });
    await expect(service.readOnlyCheck({ projectId: PROJECT_ID, limitRpm: 0 })).rejects.toThrow(
      ValidationError,
    );
    await expect(service.readOnlyCheck({ projectId: PROJECT_ID, limitRpm: -1 })).rejects.toThrow(
      ValidationError,
    );
    await expect(service.readOnlyCheck({ projectId: PROJECT_ID, limitRpm: 1.5 })).rejects.toThrow(
      ValidationError,
    );
  });

  it('isolates count across projects', async () => {
    const projectA: ProjectId = toProjectId('aaaaaaaa-aaaa-1aaa-aaaa-aaaaaaaaaaaa');
    const projectB: ProjectId = toProjectId('bbbbbbbb-bbbb-1bbb-bbbb-bbbbbbbbbbbb');
    const service = new RateLimitService({ redis, logger });
    // Three consumes for A, five for B.
    for (let i = 0; i < 3; i++) {
      await service.consume({ projectId: projectA, limitRpm: null, authSource: 'jwt' });
    }
    for (let i = 0; i < 5; i++) {
      await service.consume({ projectId: projectB, limitRpm: null, authSource: 'jwt' });
    }
    const a = await service.readOnlyCheck({ projectId: projectA, limitRpm: null });
    const b = await service.readOnlyCheck({ projectId: projectB, limitRpm: null });
    expect(a.currentRpm).toBe(3);
    expect(b.currentRpm).toBe(5);
  });
});

describe('RateLimitService — Lua timeout op-label split (Stage 11 C6 follow-up)', () => {
  /**
   * Operator-diagnostics pin: consume() emits op='check' on
   * timeout, readOnlyCheck() emits op='count'. Both timeouts
   * unify under `rate_limit_cache_timeout_total` but split via
   * the op label so dashboards distinguish "mutating Lua slow"
   * from "read-only Lua slow".
   *
   * Forces a timeout by replacing the defineCommand'd Lua method
   * with a never-resolving stub — ioredis-mock is too fast for a
   * wall-clock race even at 1ms.
   */
  function hangingRedis(): RedisClient {
    const redis = new (RedisMock as unknown as new () => RedisClient)() as RedisClient & {
      rateLimitCheck: () => Promise<unknown>;
      rateLimitCount: () => Promise<unknown>;
    };
    const hang = (): Promise<never> =>
      new Promise<never>(() => {
        // Never resolves — withTimeout's timer wins.
      });
    redis.rateLimitCheck = hang;
    redis.rateLimitCount = hang;
    return redis;
  }

  it('consume timeout uses op="check"', async () => {
    const redis = hangingRedis();
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const service = new RateLimitService({
      redis,
      defaultRpm: 60,
      logger: makeLogger(),
      metrics,
      consumeTimeoutMs: 5,
    });

    try {
      await service.consume({ projectId: PROJECT_ID, limitRpm: null, authSource: 'jwt' });
    } catch {
      // expected — timeout throws CacheTimeoutError
    }

    expect(metrics.inc).toHaveBeenCalledWith('rate_limit_cache_timeout_total', { op: 'check' });
    expect(metrics.inc).not.toHaveBeenCalledWith('rate_limit_cache_timeout_total', {
      op: 'count',
    });
    await redis.quit();
  });

  it('readOnlyCheck timeout uses op="count"', async () => {
    const redis = hangingRedis();
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const service = new RateLimitService({
      redis,
      defaultRpm: 60,
      logger: makeLogger(),
      metrics,
      readOnlyCheckTimeoutMs: 5,
    });

    try {
      await service.readOnlyCheck({ projectId: PROJECT_ID, limitRpm: null });
    } catch {
      // expected
    }

    expect(metrics.inc).toHaveBeenCalledWith('rate_limit_cache_timeout_total', { op: 'count' });
    expect(metrics.inc).not.toHaveBeenCalledWith('rate_limit_cache_timeout_total', {
      op: 'check',
    });
    await redis.quit();
  });
});
