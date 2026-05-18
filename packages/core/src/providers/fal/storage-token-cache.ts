import { type Clock, systemClock } from '@ai-gateway/shared';
import { z } from 'zod';
import type { RedisClient } from '../../cache/client.js';
import type { Logger } from '../../observability/logger.js';
import type { MetricsRecorder } from '../../observability/metrics/recorder.js';

/**
 * Atomic cached structure. The whole record is stored under a SINGLE
 * Redis key as a JSON value, so it's impossible to observe the
 * half-cached state where `baseUrl` is fresh and `token` is stale (or
 * vice-versa). If we ever see one field, we see all three (or
 * nothing).
 *
 * `expiresAt` is preserved from fal's response so consumers can
 * compute remaining TTL without re-querying Redis.
 */
export interface CachedStorageToken {
  readonly token: string;
  readonly tokenType: 'Bearer';
  readonly baseUrl: string;
  /** ISO-8601 datetime as returned by fal. */
  readonly expiresAt: string;
}

const CachedStorageTokenSchema = z.object({
  token: z.string().min(1),
  tokenType: z.literal('Bearer'),
  baseUrl: z.string().url(),
  expiresAt: z.string().datetime({ offset: true }),
});

export const DEFAULT_REDIS_KEY = 'fal:storage:token';
export const DEFAULT_SAFETY_MARGIN_MS = 5 * 60 * 1000; // 5 minutes
export const DEFAULT_CAP_MS = 24 * 60 * 60 * 1000; // 24 hours

export interface StorageTokenCacheOptions {
  readonly redis: RedisClient;
  readonly clock?: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRecorder;
  /** Redis key. Defaults to `fal:storage:token`. */
  readonly key?: string;
  /**
   * Subtracted from `expires_at` when computing TTL so we never
   * serve a token that's about to expire mid-upload.
   */
  readonly safetyMarginMs?: number;
  /**
   * Hard cap on the Redis TTL even if fal returns a far-future
   * `expires_at`. Defends against fal changing the issued TTL
   * unexpectedly (observed today: 30 days — too long to cache
   * given force-rotation cannot reach us if compromised).
   */
  readonly capMs?: number;
}

/**
 * Atomic cache for the fal storage token + base_url + expires_at
 * triple. See ARCHITECTURE.md §9.4.
 */
export interface StorageTokenCache {
  /**
   * Returns the cached token if present and unexpired; null on
   * cache miss OR corrupted JSON (corrupted entries are DELed
   * defensively, same pattern as PricingService).
   */
  get(): Promise<CachedStorageToken | null>;
  /**
   * Stores the token with TTL = min(expiresAt - now - safetyMargin, cap).
   * If the computed TTL is ≤ 0 (token already past safety margin)
   * the cache write is skipped — callers will mint a fresh token
   * on the next call rather than store a value about to expire.
   */
  set(value: CachedStorageToken): Promise<void>;
}

export function createRedisStorageTokenCache(options: StorageTokenCacheOptions): StorageTokenCache {
  const redis = options.redis;
  const clock = options.clock ?? systemClock;
  const logger = options.logger;
  const metrics = options.metrics;
  const key = options.key ?? DEFAULT_REDIS_KEY;
  const safetyMarginMs = options.safetyMarginMs ?? DEFAULT_SAFETY_MARGIN_MS;
  const capMs = options.capMs ?? DEFAULT_CAP_MS;

  return {
    async get() {
      const raw = await redis.get(key);
      if (raw === null) return null;

      let json: unknown;
      try {
        json = JSON.parse(raw);
      } catch {
        await safeDel(redis, key, logger, 'json_parse');
        metrics?.inc('storage_cache_corruption_total', { reason: 'json_parse' });
        return null;
      }

      const parsed = CachedStorageTokenSchema.safeParse(json);
      if (!parsed.success) {
        await safeDel(redis, key, logger, 'schema');
        metrics?.inc('storage_cache_corruption_total', { reason: 'schema' });
        return null;
      }
      return parsed.data;
    },

    async set(value) {
      // Compute remaining TTL in ms; reject negatives and apply
      // the 24h cap so a fal TTL drift can't make us cache for
      // arbitrarily long.
      const expiresAtMs = Date.parse(value.expiresAt);
      const remainingMs = expiresAtMs - clock.now().getTime() - safetyMarginMs;
      if (remainingMs <= 0) {
        logger?.warn(
          {
            event: 'storage_token_cache_skip',
            expiresAt: value.expiresAt,
            safetyMarginMs,
          },
          'StorageTokenCache.set: computed TTL ≤ 0, skipping write',
        );
        return;
      }
      const ttlMs = Math.min(remainingMs, capMs);
      // ioredis SET supports `PX` for millisecond-precision TTL.
      // Single SET — write is atomic at the Redis-protocol level,
      // so concurrent readers can't observe a partially-written
      // value (which is the "atomic cache" invariant from §9.4).
      await redis.set(key, JSON.stringify(value), 'PX', ttlMs);
    },
  };
}

async function safeDel(
  redis: RedisClient,
  key: string,
  logger: Logger | undefined,
  reason: string,
): Promise<void> {
  try {
    await redis.del(key);
  } catch (err) {
    logger?.warn(
      { event: 'storage_token_cache_del_failed', key, reason, err },
      'StorageTokenCache: failed to DEL corrupted entry',
    );
  }
}
