import { randomBytes } from 'node:crypto';
import { type Clock, type ProjectId, ValidationError, systemClock } from '@ai-gateway/shared';
import type { RedisClient } from '../cache/client.js';
import type { Logger } from '../observability/logger.js';
import type { AuthSource } from './types.js';

/**
 * Atomic sliding-window rate-limit Lua script. Runs entirely
 * Redis-side via `redis.defineCommand` → EVALSHA, so the
 * remove-expired / count / add / set-TTL sequence is a single
 * indivisible operation across concurrent callers.
 *
 * Exported for the snapshot test in `rate-limit-service.test.ts`.
 * A silent refactor that changes the script body would otherwise
 * pass type-check and unit tests; the snapshot fails fast.
 *
 * ### Algorithm (sliding window 60s)
 *
 * KEYS[1] = ratelimit:{project_id}
 * ARGV[1] = now_ms
 * ARGV[2] = window_ms
 * ARGV[3] = limit (positive integer)
 * ARGV[4] = unique suffix — 4 random bytes hex; defends against
 *           ZADD member-collision when two requests arrive in the
 *           same millisecond (member = `<now>:<suffix>`).
 *
 * Returns `{ allowed_flag, retry_ms }`:
 *   allowed_flag = 1 → request added, ZSET TTL refreshed.
 *   allowed_flag = 0 → limit hit, retry_ms = time until oldest
 *                       entry expires. Caller converts to seconds.
 *
 * The PEXPIRE on every successful ADD provides Redis-side GC of
 * stale project keys (projects that go silent for >window_ms
 * have their ZSET dropped automatically — no separate sweeper
 * needed on MVP; see TODO #25 for the long-tail).
 */
export const RATE_LIMIT_LUA_SCRIPT = `local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
if not now or not window or not limit then
  return redis.error_reply('rateLimitCheck: ARGV[1..3] must all be numeric')
end
local cutoff = now - window

redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)
if count >= limit then
  local earliest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
  local retryMs = window
  if #earliest >= 2 then
    retryMs = (tonumber(earliest[2]) + window) - now
  end
  return { 0, retryMs }
end
redis.call('ZADD', key, now, now .. ':' .. ARGV[4])
redis.call('PEXPIRE', key, window)
return { 1, 0 }`;

export const WINDOW_MS = 60_000;
export const DEFAULT_RPM = 60;
const KEY_PREFIX = 'ratelimit:';

/**
 * Augments the ioredis client type with the custom command we
 * register via `defineCommand`. ioredis's type definitions don't
 * surface the dynamic property, so we narrow once at the
 * service boundary.
 */
type RedisWithRateLimit = RedisClient & {
  rateLimitCheck(
    key: string,
    now: string | number,
    windowMs: string | number,
    limit: string | number,
    suffix: string,
  ): Promise<[number, number]>;
};

export interface RateLimitDecision {
  readonly allowed: boolean;
  /** Seconds until the oldest entry frees a slot. Only set when `allowed === false`. */
  readonly retryAfterSec?: number;
}

export interface RateLimitConsumeInput {
  /** Branded project id — matches `request.authContext.project.id`. */
  readonly projectId: ProjectId;
  /**
   * Per-project override from `projects.rate_limit_rpm`. `null` →
   * fall through to the service's `defaultRpm`.
   */
  readonly limitRpm: number | null;
  /**
   * Forwarded to the structured log only — the service does NOT
   * emit metrics (the plugin layer does that, owns `auth_source`
   * cardinality). See ARCHITECTURE.md §7.4 "observability" split.
   */
  readonly authSource: AuthSource;
}

export interface RateLimitServiceOptions {
  readonly redis: RedisClient;
  /**
   * Override the 60 RPM default. Stage 12 can wire env to here
   * for cluster-wide tuning without code change. Tests pass
   * explicit values for deterministic-limit assertions.
   */
  readonly defaultRpm?: number;
  /** Injectable for tests. Defaults to `systemClock`. */
  readonly clock?: Clock;
  readonly logger?: Logger;
}

/**
 * Sliding-window rate limiter, scoped per project.
 *
 * Service responsibilities:
 *   - Atomic ZSET check via Lua (consume).
 *   - Structured warn-level log on every block, with projectId in
 *     the payload (operator-readable; cardinality safe in logs).
 *
 * NOT in this service:
 *   - Metric emission (cardinality-bounded counter lives in the
 *     gateway plugin where `auth_source` is request-scoped).
 *   - Decision-tree on what to do with the block (the plugin
 *     throws `RateLimitError` with `retryAfterSec`; the error
 *     plugin handles HTTP shape + Retry-After header).
 */
export class RateLimitService {
  protected readonly redis: RedisWithRateLimit;
  protected readonly defaultRpm: number;
  protected readonly clock: Clock;
  protected readonly logger: Logger | undefined;

  constructor(options: RateLimitServiceOptions) {
    this.defaultRpm = options.defaultRpm ?? DEFAULT_RPM;
    if (!Number.isSafeInteger(this.defaultRpm) || this.defaultRpm < 1) {
      throw new ValidationError(
        `RateLimitService: defaultRpm must be a positive integer, got ${this.defaultRpm}`,
      );
    }
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;

    // Register the Lua script as a custom command. ioredis caches
    // the SHA internally and auto-reloads via EVAL on NOSCRIPT
    // errors (e.g. Redis restart drops the script cache). One-time
    // registration here; the script is reused across all calls.
    const redisRaw = options.redis;
    if (!hasRateLimitCheck(redisRaw)) {
      redisRaw.defineCommand('rateLimitCheck', {
        numberOfKeys: 1,
        lua: RATE_LIMIT_LUA_SCRIPT,
      });
    }
    this.redis = redisRaw as RedisWithRateLimit;
  }

  /**
   * Probes the rate-limit ZSET for the project. Atomic — concurrent
   * callers can't both see "under limit" and both add. The Lua
   * script's window-prune + count + add are one operation.
   *
   * Returns `{allowed: true}` when there's quota; `{allowed: false,
   * retryAfterSec}` when blocked. The caller (plugin) is responsible
   * for translating `false` into a thrown `RateLimitError` with the
   * `retryAfterSec` plumbed through.
   *
   * Throws `ValidationError` only on misconfiguration (limit < 1) —
   * NEVER on Redis errors. A Redis failure propagates as-is so the
   * caller can decide fail-open vs fail-closed (Stage 7 C3 plugin
   * fails closed: a Redis error becomes a 5xx, not a free pass).
   */
  async consume(input: RateLimitConsumeInput): Promise<RateLimitDecision> {
    const limit = input.limitRpm ?? this.defaultRpm;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new ValidationError(
        `RateLimitService.consume: limit must be a positive integer, got ${limit}`,
      );
    }

    const now = this.clock.now().getTime();
    const key = `${KEY_PREFIX}${input.projectId}`;
    // 4 bytes = 32 bits = ~1-in-4B collision probability for two
    // requests arriving in the same ms with the same suffix. Vastly
    // improbable for our 60-RPM window; pick something cheap.
    const suffix = randomBytes(4).toString('hex');

    const [allowedFlag, retryMs] = await this.redis.rateLimitCheck(
      key,
      now,
      WINDOW_MS,
      limit,
      suffix,
    );

    if (allowedFlag === 1) {
      return { allowed: true };
    }

    // Floor to 1 second minimum — Retry-After: 0 would tell clients
    // to retry immediately, defeating the point. The script's retryMs
    // should always be > 0 in practice (there's at least one entry
    // within the window blocking us); the clamp is a defensive
    // belt-and-suspenders.
    const retryAfterSec = Math.max(1, Math.ceil(retryMs / 1000));

    this.logger?.warn(
      {
        event: 'rate_limit_blocked',
        projectId: input.projectId,
        authSource: input.authSource,
        limitRpm: limit,
        retryAfterSec,
      },
      'rate limit exceeded',
    );

    return { allowed: false, retryAfterSec };
  }
}

function hasRateLimitCheck(redis: RedisClient): redis is RedisWithRateLimit {
  return typeof (redis as { rateLimitCheck?: unknown }).rateLimitCheck === 'function';
}
