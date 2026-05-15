import { ValidationError } from '@ai-gateway/shared';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RedisClient } from './client.js';
import { createLpopBatcher } from './lpop-batcher.js';

interface CountAwareFake {
  fake: RedisClient;
  callCount: () => number;
  lastCountArg: () => number | undefined;
}

/**
 * Fake that fully supports `lpop(key, count)`. Tracks call count and the
 * last `count` argument so tests can assert the native path is taken.
 */
function makeCountSupportingFake(lists: Record<string, string[]>): CountAwareFake {
  let calls = 0;
  let lastCount: number | undefined;
  const fake = {
    async lpop(key: string, count?: number): Promise<string | string[] | null> {
      calls++;
      lastCount = count;
      const list = lists[key] ?? [];
      if (count === undefined) {
        return list.shift() ?? null;
      }
      if (list.length === 0) return null;
      return list.splice(0, count);
    },
  };
  return {
    fake: fake as unknown as RedisClient,
    callCount: () => calls,
    lastCountArg: () => lastCount,
  };
}

/**
 * Fake that throws when the count argument is provided (simulates a Redis
 * client that doesn't implement the count overload).
 */
function makeThrowingFake(lists: Record<string, string[]>): CountAwareFake {
  let calls = 0;
  let lastCount: number | undefined;
  const fake = {
    async lpop(key: string, count?: number): Promise<string | null> {
      calls++;
      lastCount = count;
      if (count !== undefined) {
        throw new TypeError('count overload not supported');
      }
      const list = lists[key] ?? [];
      return list.shift() ?? null;
    },
  };
  return {
    fake: fake as unknown as RedisClient,
    callCount: () => calls,
    lastCountArg: () => lastCount,
  };
}

/**
 * Fake that returns an unexpected shape (number, object) on count call —
 * exercises the non-throw "unsupported" detection branch.
 */
function makeWeirdShapeFake(lists: Record<string, string[]>): CountAwareFake {
  let calls = 0;
  let lastCount: number | undefined;
  const fake = {
    async lpop(key: string, count?: number): Promise<unknown> {
      calls++;
      lastCount = count;
      if (count !== undefined) {
        // Weird shape — not a string, not an array, not null.
        return { weird: 'response' };
      }
      const list = lists[key] ?? [];
      return list.shift() ?? null;
    },
  };
  return {
    fake: fake as unknown as RedisClient,
    callCount: () => calls,
    lastCountArg: () => lastCount,
  };
}

describe('createLpopBatcher', () => {
  describe('native happy path', () => {
    it('uses lpop(key, count) once and returns the array', async () => {
      const { fake, callCount, lastCountArg } = makeCountSupportingFake({
        q: ['a', 'b', 'c', 'd'],
      });
      const batcher = createLpopBatcher(fake);
      const result = await batcher.lpopBatch('q', 3);
      expect(result).toEqual(['a', 'b', 'c']);
      expect(callCount()).toBe(1);
      expect(lastCountArg()).toBe(3);
    });

    it('returns fewer items when the list is shorter than count', async () => {
      const { fake } = makeCountSupportingFake({ q: ['only'] });
      const batcher = createLpopBatcher(fake);
      const result = await batcher.lpopBatch('q', 5);
      expect(result).toEqual(['only']);
    });

    it('returns [] when the list is empty (native null path)', async () => {
      const { fake } = makeCountSupportingFake({});
      const batcher = createLpopBatcher(fake);
      expect(await batcher.lpopBatch('q', 3)).toEqual([]);
    });

    it('count=1 returns string[] of length 1, NOT a nested array', async () => {
      const { fake } = makeCountSupportingFake({ q: ['x'] });
      const batcher = createLpopBatcher(fake);
      const result = await batcher.lpopBatch('q', 1);
      expect(result).toEqual(['x']);
      expect(Array.isArray(result[0])).toBe(false);
    });
  });

  describe('fallback path (throwing client)', () => {
    it('switches to loop when lpop(key, count) throws', async () => {
      const { fake, callCount } = makeThrowingFake({ q: ['a', 'b', 'c', 'd'] });
      const batcher = createLpopBatcher(fake);
      const result = await batcher.lpopBatch('q', 3);
      expect(result).toEqual(['a', 'b', 'c']);
      // 1 throwing probe call + 3 single LPOP calls = 4
      expect(callCount()).toBe(4);
    });

    it('fallback returns fewer items when list is shorter than count', async () => {
      const { fake } = makeThrowingFake({ q: ['solo'] });
      const batcher = createLpopBatcher(fake);
      expect(await batcher.lpopBatch('q', 5)).toEqual(['solo']);
    });

    it('fallback returns [] for empty list', async () => {
      const { fake } = makeThrowingFake({});
      const batcher = createLpopBatcher(fake);
      expect(await batcher.lpopBatch('q', 3)).toEqual([]);
    });

    it('count=1 fallback returns single-element array', async () => {
      const { fake } = makeThrowingFake({ q: ['x'] });
      const batcher = createLpopBatcher(fake);
      const result = await batcher.lpopBatch('q', 1);
      expect(result).toEqual(['x']);
    });
  });

  describe('fallback path (weird-shape client)', () => {
    it('switches to loop when lpop returns a non-array, non-string, non-null shape', async () => {
      const { fake, callCount } = makeWeirdShapeFake({ q: ['a', 'b'] });
      const batcher = createLpopBatcher(fake);
      const result = await batcher.lpopBatch('q', 2);
      expect(result).toEqual(['a', 'b']);
      // 1 weird probe + 2 single LPOPs = 3
      expect(callCount()).toBe(3);
    });
  });

  describe('useFallback caching across calls', () => {
    it('after first fallback, subsequent calls skip the native probe', async () => {
      const { fake, callCount, lastCountArg } = makeThrowingFake({
        q: ['a', 'b', 'c', 'd', 'e', 'f'],
      });
      const batcher = createLpopBatcher(fake);

      // First call: 1 probe + 2 single LPOPs = 3 calls.
      await batcher.lpopBatch('q', 2);
      const afterFirst = callCount();
      expect(afterFirst).toBe(3);

      // Second call: NO probe — straight to loop = 2 calls.
      await batcher.lpopBatch('q', 2);
      const afterSecond = callCount();
      expect(afterSecond - afterFirst).toBe(2);
      // Last call should be a single-arg LPOP (no count arg).
      expect(lastCountArg()).toBeUndefined();
    });

    it('once useFallback is on, every call is loop-only regardless of count', async () => {
      const { fake, callCount } = makeThrowingFake({
        q: Array.from({ length: 10 }, (_, i) => `x${i}`),
      });
      const batcher = createLpopBatcher(fake);

      // Trigger fallback.
      await batcher.lpopBatch('q', 1);
      const baseline = callCount();

      // Subsequent calls: no probes, just loops.
      await batcher.lpopBatch('q', 5);
      expect(callCount() - baseline).toBe(5);
    });
  });

  describe('edge cases — count validation', () => {
    it('count=0 returns [] without any Redis call', async () => {
      const { fake, callCount } = makeCountSupportingFake({ q: ['a'] });
      const batcher = createLpopBatcher(fake);
      const result = await batcher.lpopBatch('q', 0);
      expect(result).toEqual([]);
      expect(callCount()).toBe(0);
    });

    it('count<0 throws ValidationError', async () => {
      const batcher = createLpopBatcher({} as RedisClient);
      await expect(batcher.lpopBatch('q', -1)).rejects.toThrow(ValidationError);
    });

    it('count=NaN throws ValidationError', async () => {
      const batcher = createLpopBatcher({} as RedisClient);
      await expect(batcher.lpopBatch('q', Number.NaN)).rejects.toThrow(ValidationError);
    });

    it('count=Infinity throws ValidationError', async () => {
      const batcher = createLpopBatcher({} as RedisClient);
      await expect(batcher.lpopBatch('q', Number.POSITIVE_INFINITY)).rejects.toThrow(
        ValidationError,
      );
    });

    it('count=fractional throws ValidationError', async () => {
      const batcher = createLpopBatcher({} as RedisClient);
      await expect(batcher.lpopBatch('q', 1.5)).rejects.toThrow(ValidationError);
    });
  });

  describe('smoke test with real ioredis-mock', () => {
    let redis: RedisClient;

    beforeEach(async () => {
      redis = new RedisMock() as unknown as RedisClient;
      await redis.flushall();
    });

    afterEach(async () => {
      await redis.quit();
    });

    it('drains a real ioredis-mock list correctly (real-world conformance)', async () => {
      // Seed with 5 items (LPUSH stacks newest-first; for FIFO drain we want
      // to LPUSH in reverse so LPOP yields items in insertion order).
      for (const v of ['e', 'd', 'c', 'b', 'a']) {
        await redis.lpush('q', v);
      }

      const batcher = createLpopBatcher(redis);
      const first = await batcher.lpopBatch('q', 3);
      expect(first).toEqual(['a', 'b', 'c']);

      const second = await batcher.lpopBatch('q', 5);
      // List has 2 remaining items.
      expect(second).toEqual(['d', 'e']);

      const third = await batcher.lpopBatch('q', 1);
      expect(third).toEqual([]);
    });
  });
});
