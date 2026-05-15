import { ValidationError } from '@ai-gateway/shared';
import type { RedisClient } from './client.js';

export interface LpopBatcher {
  /**
   * Pops up to `count` items from the head of `key` as `string[]`.
   *
   * Implementation strategy:
   * - **Native path** (Redis 6.2+ and conforming clients): a single call to
   *   `redis.lpop(key, count)` returning `string[] | null`. Atomic.
   * - **Fallback path** (older Redis or non-conforming mocks): `count` ×
   *   single `redis.lpop(key)` calls in a loop. NOT atomic — a crash mid-
   *   loop loses any items already popped.
   *
   * The fallback decision is detected once per `LpopBatcher` instance: the
   * first time `tryNative` returns an unsupported shape (or throws), the
   * instance flips into fallback mode and stays there for the lifetime of
   * the batcher. No re-probing.
   *
   * **Known limitation**: if a non-conforming client returns a single string
   * (legacy `LPOP key` behavior) when called with the count argument, that
   * one item is lost — the native probe pops it from Redis but our code
   * cannot tell array-of-1 from single-string apart. Real ioredis is
   * conformant, so this only affects deliberately broken mocks.
   *
   * @throws ValidationError if `count` is not a non-negative safe integer.
   */
  lpopBatch(key: string, count: number): Promise<string[]>;
}

type TryNativeResult =
  | { readonly kind: 'ok'; readonly values: string[] }
  | { readonly kind: 'unsupported' };

/**
 * Generic Redis utility that abstracts away `LPOP key count` support
 * detection. Used by ClickHouseStatsWriter (C10) to drain the stats buffer
 * in batches.
 *
 * Closure on `useFallback` carries the support decision across calls.
 */
export function createLpopBatcher(redis: RedisClient): LpopBatcher {
  let useFallback = false;

  async function tryNative(key: string, count: number): Promise<TryNativeResult> {
    try {
      const result = await redis.lpop(key, count);
      if (result === null) {
        return { kind: 'ok', values: [] };
      }
      if (Array.isArray(result)) {
        return { kind: 'ok', values: result };
      }
      return { kind: 'unsupported' };
    } catch {
      return { kind: 'unsupported' };
    }
  }

  async function loopFallback(key: string, count: number): Promise<string[]> {
    const out: string[] = [];
    for (let i = 0; i < count; i++) {
      const value = await redis.lpop(key);
      if (value === null) break;
      out.push(value);
    }
    return out;
  }

  return {
    async lpopBatch(key, count) {
      if (!Number.isSafeInteger(count) || count < 0) {
        throw new ValidationError(
          `lpopBatch: count must be a non-negative integer, got ${String(count)}`,
        );
      }
      if (count === 0) {
        return [];
      }
      if (!useFallback) {
        const native = await tryNative(key, count);
        if (native.kind === 'ok') {
          return native.values;
        }
        useFallback = true;
      }
      return loopFallback(key, count);
    },
  };
}
