import type { Clock } from '@ai-gateway/shared';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../../cache/client.js';
import {
  type CachedStorageToken,
  DEFAULT_CAP_MS,
  DEFAULT_REDIS_KEY,
  DEFAULT_SAFETY_MARGIN_MS,
  createRedisStorageTokenCache,
} from './storage-token-cache.js';

const FIXED_NOW = new Date('2026-05-18T12:00:00.000Z');
const fixedClock: Clock = { now: () => FIXED_NOW };

function makeValidToken(overrides: Partial<CachedStorageToken> = {}): CachedStorageToken {
  return {
    token: 'eyJhbG.fake.token',
    tokenType: 'Bearer',
    baseUrl: 'https://v3b.fal.media',
    expiresAt: '2026-05-18T13:00:00.000+00:00', // 1h after FIXED_NOW
    ...overrides,
  };
}

function makeLogger() {
  return {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn() as ReturnType<typeof vi.fn>,
  };
}

describe('createRedisStorageTokenCache', () => {
  let redis: RedisClient;

  beforeEach(async () => {
    redis = new (RedisMock as unknown as new () => RedisClient)();
    // ioredis-mock shares state across instances — explicit FLUSHALL
    // so tests can't leak the previous test's keys.
    await redis.flushall();
  });

  afterEach(async () => {
    await redis.quit();
  });

  describe('atomic round-trip', () => {
    it('stores and returns the full triple under ONE redis key (atomic invariant)', async () => {
      // Regression pin for "token + base_url cached АТОМАРНО" —
      // a future refactor that splits the cache into separate keys
      // for token / baseUrl / expiresAt would break this assertion
      // immediately. Verifies by reading the raw key from Redis
      // and confirming the JSON contains all three fields.
      const cache = createRedisStorageTokenCache({ redis, clock: fixedClock });
      const value = makeValidToken();

      await cache.set(value);

      const raw = await redis.get(DEFAULT_REDIS_KEY);
      expect(raw).toBeTruthy();
      const parsed = JSON.parse(raw as string);
      expect(parsed.token).toBe(value.token);
      expect(parsed.tokenType).toBe('Bearer');
      expect(parsed.baseUrl).toBe(value.baseUrl);
      expect(parsed.expiresAt).toBe(value.expiresAt);

      const roundTrip = await cache.get();
      expect(roundTrip).toEqual(value);
    });

    it('returns null on cache miss (no key set)', async () => {
      const cache = createRedisStorageTokenCache({ redis, clock: fixedClock });
      expect(await cache.get()).toBeNull();
    });
  });

  describe('TTL computation', () => {
    it('standard case: TTL = (expires_at - now - safety_margin)', async () => {
      // expires_at = now + 1h, safetyMargin default 5min → TTL = 55min.
      const cache = createRedisStorageTokenCache({ redis, clock: fixedClock });
      await cache.set(makeValidToken());
      const pttl = await redis.pttl(DEFAULT_REDIS_KEY);
      // Allow ±1s wiggle for mock clock.
      const expectedMs = 60 * 60 * 1000 - DEFAULT_SAFETY_MARGIN_MS;
      expect(pttl).toBeGreaterThan(expectedMs - 1000);
      expect(pttl).toBeLessThanOrEqual(expectedMs);
    });

    it('caps TTL at 24h even when fal returns far-future expires_at', async () => {
      // fal observed today returning 30d TTL — too long to cache.
      // The 24h cap defends against that and against any future
      // TTL change in fal API.
      const farFuture = new Date(FIXED_NOW.getTime() + 30 * 24 * 60 * 60 * 1000); // +30d
      const cache = createRedisStorageTokenCache({ redis, clock: fixedClock });
      await cache.set(makeValidToken({ expiresAt: farFuture.toISOString() }));
      const pttl = await redis.pttl(DEFAULT_REDIS_KEY);
      expect(pttl).toBeLessThanOrEqual(DEFAULT_CAP_MS);
      // And not absurdly less — should be very close to the cap.
      expect(pttl).toBeGreaterThan(DEFAULT_CAP_MS - 1000);
    });

    it('skips write entirely when computed TTL ≤ 0 (token already past safety margin)', async () => {
      // expires_at = now + 1min < safetyMargin (5min) → TTL ≤ 0.
      // The set() must NOT write to Redis — caching a value that's
      // about to expire makes the next caller mint a fresh token
      // anyway, and the stored value would only confuse debugging.
      const logger = makeLogger();
      const tooSoon = new Date(FIXED_NOW.getTime() + 60 * 1000); // +1min
      const cache = createRedisStorageTokenCache({ redis, clock: fixedClock, logger });
      await cache.set(makeValidToken({ expiresAt: tooSoon.toISOString() }));

      expect(await redis.get(DEFAULT_REDIS_KEY)).toBeNull();
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'storage_token_cache_skip' }),
        expect.stringContaining('TTL ≤ 0'),
      );
    });

    it('honors custom safetyMarginMs and capMs options', async () => {
      const cache = createRedisStorageTokenCache({
        redis,
        clock: fixedClock,
        safetyMarginMs: 60_000, // 1min
        capMs: 30 * 60 * 1000, // 30min cap
      });
      // expires_at = now + 1h. With 1min safety margin → remaining
      // 59min. Capped at 30min.
      await cache.set(makeValidToken());
      const pttl = await redis.pttl(DEFAULT_REDIS_KEY);
      expect(pttl).toBeLessThanOrEqual(30 * 60 * 1000);
      expect(pttl).toBeGreaterThan(30 * 60 * 1000 - 1000);
    });
  });

  describe('corruption handling', () => {
    it('DELs the key and returns null when stored JSON is malformed', async () => {
      // Mirror PricingService's corruption-safe pattern. A garbage
      // entry in Redis (deploy version skew, manual write, etc)
      // must not crash callers — DEL and fall through.
      const logger = makeLogger();
      const metrics = { inc: vi.fn(), observe: vi.fn() };
      await redis.set(DEFAULT_REDIS_KEY, 'not json at all');
      const cache = createRedisStorageTokenCache({ redis, clock: fixedClock, logger, metrics });

      expect(await cache.get()).toBeNull();
      expect(await redis.get(DEFAULT_REDIS_KEY)).toBeNull();
      expect(metrics.inc).toHaveBeenCalledWith('storage_cache_corruption_total', {
        reason: 'json_parse',
      });
    });

    it('DELs the key when JSON parses but schema validation fails', async () => {
      const logger = makeLogger();
      const metrics = { inc: vi.fn(), observe: vi.fn() };
      // Valid JSON, wrong shape — missing required fields.
      await redis.set(DEFAULT_REDIS_KEY, JSON.stringify({ token: 'only-token' }));
      const cache = createRedisStorageTokenCache({ redis, clock: fixedClock, logger, metrics });

      expect(await cache.get()).toBeNull();
      expect(await redis.get(DEFAULT_REDIS_KEY)).toBeNull();
      expect(metrics.inc).toHaveBeenCalledWith('storage_cache_corruption_total', {
        reason: 'schema',
      });
    });

    it('DELs when token_type is not literal Bearer (defensive schema check)', async () => {
      // Schema declares `tokenType: literal('Bearer')`. If fal flips
      // to a different scheme and our cache somehow ends up with
      // the old value, we MUST refuse to serve it — wrong auth
      // header on the upload call would fail anyway, no point
      // caching a value we can't use.
      await redis.set(
        DEFAULT_REDIS_KEY,
        JSON.stringify({
          token: 'x',
          tokenType: 'Token', // not 'Bearer'
          baseUrl: 'https://v3b.fal.media',
          expiresAt: '2026-05-18T13:00:00.000+00:00',
        }),
      );
      const cache = createRedisStorageTokenCache({ redis, clock: fixedClock });
      expect(await cache.get()).toBeNull();
    });
  });

  describe('custom key', () => {
    it('uses the provided redis key instead of the default', async () => {
      const cache = createRedisStorageTokenCache({
        redis,
        clock: fixedClock,
        key: 'custom:storage:token',
      });
      await cache.set(makeValidToken());
      expect(await redis.get('custom:storage:token')).toBeTruthy();
      expect(await redis.get(DEFAULT_REDIS_KEY)).toBeNull();
    });
  });
});
