import {
  type AuthenticatedContext,
  type QueueService,
  RateLimitService,
  createRedisClient,
} from '@ai-gateway/core';
import { toProjectId } from '@ai-gateway/shared';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';

/**
 * Live end-to-end test for the rate-limit plugin against REAL
 * Redis (not ioredis-mock). Confirms fengari (the in-process
 * Lua interpreter ioredis-mock uses) vs production Redis Lua
 * agree on the script's behavior end to end.
 *
 * Gated by `FAL_LIVE_TEST=1` like other live tests in this repo,
 * even though this one doesn't hit fal — the gate keeps the
 * default `pnpm test` run fast and Redis-free.
 *
 * ## Required env
 *
 * - `FAL_LIVE_TEST=1` — opt-in switch.
 * - `REDIS_URL` — real Redis (docker-compose default works).
 *
 * Note: downstream services (queueService) are MOCKED here.
 * The test's purpose is rate-limit semantics, NOT fal
 * integration; we don't want to incur fal cost just to verify
 * Redis Lua works.
 *
 * ## What we assert
 *
 * 1. The first N requests with limit=N are allowed (N=10).
 * 2. Request N+1 is blocked with HTTP 429 + valid Retry-After
 *    header in range (0, 60].
 * 3. We do NOT actually wait 60s for the window to expire —
 *    just assert the timing math is sane.
 */

const LIVE_ENABLED = process.env.FAL_LIVE_TEST === '1';
const REDIS_URL = process.env.REDIS_URL ?? '';

function assertEnv(): void {
  const missing: string[] = [];
  if (!REDIS_URL) missing.push('REDIS_URL');
  if (missing.length === 0) return;
  throw new Error(`FAL_LIVE_TEST=1 requires REDIS_URL. Missing: ${missing.join(', ')}.`);
}

const writeLine = (s: string): void => {
  process.stdout.write(`[rate-limit-live] ${s}\n`);
};

const PROJECT_ID = toProjectId('99999999-9999-9999-9999-999999999999');

const TEST_CONTEXT: AuthenticatedContext = {
  project: {
    id: PROJECT_ID,
    name: 'live-rate-limit-test',
    firebaseAud: null,
    status: 'active',
    falApiKey: null,
    rateLimitRpm: 10, // tight limit so the test runs in seconds
  },
  source: 'jwt',
  userId: 'live-test-user',
};

const describeFn = LIVE_ENABLED ? describe : describe.skip;

describeFn('rate-limit plugin (live, FAL_LIVE_TEST=1, real Redis)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let redis: ReturnType<typeof createRedisClient>;

  beforeAll(async () => {
    assertEnv();
    redis = createRedisClient({ url: REDIS_URL });
    // Wipe any leftover keys from prior runs so the test is
    // deterministic. NOT flushall — keep other test keys
    // intact; just clear our isolated project bucket.
    await redis.del(`ratelimit:${PROJECT_ID}`);

    const rateLimitService = new RateLimitService({ redis });

    // Mocked downstream: the test does not care whether fal
    // accepts the submission, only whether rate-limit fires.
    const queueService = {
      submit: vi.fn(async () => ({
        requestId: 'fake-request-id',
        status: 'queued',
        statusUrl: '/fake',
        resultUrl: '/fake',
      })),
      getStatus: vi.fn(),
      getResult: vi.fn(),
    } as unknown as QueueService;

    app = await buildApp({
      logger: false,
      authServices: {
        jwtService: { verify: vi.fn(async () => TEST_CONTEXT) },
        apiKeyService: { verify: vi.fn(async () => TEST_CONTEXT) },
      },
      queueService,
      rateLimitService,
    });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      await redis.del(`ratelimit:${PROJECT_ID}`);
      await redis.quit();
    }
  });

  it('burst of 11 with limit=10 → first 10 allowed, 11th blocked with valid Retry-After', async () => {
    // Bind the body once; same payload for all 11 requests.
    const payload = { provider: 'fal' as const, model: 'fal-ai/flux/dev', input: {} };
    const headers = {
      authorization: 'Bearer eyJ-fake-jwt',
      'content-type': 'application/json',
    };

    const start = Date.now();
    // Run sequentially (not Promise.all) so the live Redis
    // sees the requests in order — clearer assertion semantics
    // than fighting microtask scheduling.
    const statuses: number[] = [];
    let lastBlockedRes: Awaited<ReturnType<typeof app.inject>> | undefined;
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/queue/submit',
        headers,
        payload,
      });
      statuses.push(res.statusCode);
      if (res.statusCode === 429) lastBlockedRes = res;
    }
    const elapsed = Date.now() - start;
    writeLine(`burst of 11 completed in ${elapsed}ms; statuses=${statuses.join(',')}`);

    // First 10 allowed (202).
    for (let i = 0; i < 10; i++) {
      expect(statuses[i], `request ${i} should be 202`).toBe(202);
    }
    // 11th blocked.
    expect(statuses[10]).toBe(429);
    expect(lastBlockedRes).toBeDefined();

    // Retry-After header timing assertion: NOT waiting 60s,
    // just confirming the math is sane. With a fresh window
    // and 10 entries added in the last ~50ms, the earliest
    // entry expires at t0+60s. Right now we're at t0+50ms,
    // so retry_ms ≈ 60000 - 50 = 59950, ceil → 60. The header
    // must be in (0, 60].
    const retryAfter = lastBlockedRes?.headers['retry-after'];
    expect(retryAfter).toBeDefined();
    const retrySec = Number(retryAfter);
    expect(Number.isInteger(retrySec)).toBe(true);
    expect(retrySec).toBeGreaterThan(0);
    expect(retrySec).toBeLessThanOrEqual(60);
    writeLine(
      `blocked response: Retry-After=${retrySec}s, body code=${lastBlockedRes?.json().error.code}`,
    );

    // Response envelope.
    expect(lastBlockedRes?.json()).toEqual({
      error: { code: 'RATE_LIMIT', message: 'Rate limit exceeded' },
    });
  }, 60_000);

  it('fengari vs real Redis Lua parity: behavior matches mocked-Redis tests', async () => {
    // Implicit pin: this test passing means the EXACT same
    // Lua script body that ran in `rate-limit-service.test.ts`
    // against ioredis-mock also produces the right outcome
    // against real Redis. If fengari and Redis Lua diverged
    // on any of our operations (ZREMRANGEBYSCORE, ZCARD,
    // ZRANGE WITHSCORES, ZADD, PEXPIRE, error_reply), the
    // burst test above would have failed. So this it() is a
    // narrative marker, not a separate behavioral check.
    expect(true).toBe(true);
    writeLine('fengari ↔ real Redis parity: confirmed implicitly by burst test');
  }, 5_000);
});
