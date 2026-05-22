import { randomBytes } from 'node:crypto';
import { type Clock, type ProjectId, ValidationError, systemClock } from '@ai-gateway/shared';
import type { RedisClient } from '../cache/client.js';
import { withTimeout } from '../cache/with-timeout.js';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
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

/**
 * Companion Lua script — sliding-window COUNT (no consume).
 *
 * Stage 10 C1: powers `RateLimitService.readOnlyCheck`. The
 * `/v1/stats/me` endpoint shows operators their current usage
 * (`rate_limit.current_rpm`) without incrementing the counter
 * they're observing.
 *
 * ### Why a separate script instead of `ZCARD` directly
 *
 * The bare `ZCARD` of the rate-limit key would count entries
 * **including stale ones** that are older than `window_ms`.
 * The consume() script removes them via `ZREMRANGEBYSCORE`
 * BEFORE counting, so a read-only check that doesn't do the
 * same prune reports a different (inflated) "current rpm"
 * than what consume() will actually see on the next request.
 *
 * The ZREMRANGEBYSCORE in this read-only path is **idempotent
 * cleanup** — it removes entries that would've been removed
 * by the next consume() anyway. No semantic side-effect on
 * rate-limit behavior; the only observable change is the
 * Redis key gets slightly smaller. Acceptable.
 *
 * KEYS[1] = ratelimit:{project_id}
 * ARGV[1] = now_ms
 * ARGV[2] = window_ms
 *
 * Returns the current count of entries in the window as a
 * single integer.
 */
export const RATE_LIMIT_COUNT_LUA_SCRIPT = `local key = KEYS[1]
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
if not now or not window then
  return redis.error_reply('rateLimitCount: ARGV[1..2] must all be numeric')
end
local cutoff = now - window
redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
return redis.call('ZCARD', key)`;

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
  rateLimitCount(key: string, now: string | number, windowMs: string | number): Promise<number>;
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

export interface RateLimitReadOnlyCheckInput {
  /** Branded project id — matches `request.authContext.project.id`. */
  readonly projectId: ProjectId;
  /**
   * Per-project override from `projects.rate_limit_rpm`. `null` →
   * fall through to the service's `defaultRpm`. Returned in the
   * response shape so callers don't have to re-derive it.
   */
  readonly limitRpm: number | null;
}

export interface RateLimitReadOnlyCheckResult {
  /**
   * Current count of requests in the sliding window for the
   * project. **Includes any consume() call that has ALREADY
   * landed in the ZSET** — when the rate-limit plugin runs
   * BEFORE the stats handler (which is the standard auth-plugin
   * scope shape, Stage 5 + 7), the consume() entry for the
   * `/v1/stats/me` request itself is already in the ZSET by
   * the time readOnlyCheck runs. The response shape's
   * `current_rpm` therefore reflects "your current usage
   * INCLUDING this fetch."
   *
   * Pinned by ARCHITECTURE.md §6.6 rate_limit field semantics
   * (decision item 4 from Stage 10 chat). Operators see real
   * usage; off-by-one matches reality.
   */
  readonly currentRpm: number;
  /** Effective limit (per-project override or default). */
  readonly limitRpm: number;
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
  /**
   * Stage 11 C6 — optional metrics for Lua script wall-clock
   * timeouts. Emits `rate_limit_cache_timeout_total{op}` on
   * timeout (op='eval' for both rateLimitCheck and rateLimitCount).
   */
  readonly metrics?: MetricsRecorder;
  /**
   * Wall-clock budget for the consume Lua script (default 50 ms —
   * TODO #7). On timeout, `consume` THROWS — the rate-limit plugin
   * fails-closed per ARCHITECTURE.md §7.4 (Redis error → 5xx,
   * never a free pass).
   */
  readonly consumeTimeoutMs?: number;
  /**
   * Wall-clock budget for the readOnlyCheck Lua script (default
   * 50 ms). On timeout, `readOnlyCheck` THROWS — the stats endpoint
   * surfaces this to the operator rather than silently lying about
   * usage.
   */
  readonly readOnlyCheckTimeoutMs?: number;
}

const DEFAULT_LUA_TIMEOUT_MS = 50;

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
  protected readonly metrics: MetricsRecorder | undefined;
  protected readonly consumeTimeoutMs: number;
  protected readonly readOnlyCheckTimeoutMs: number;

  constructor(options: RateLimitServiceOptions) {
    this.defaultRpm = options.defaultRpm ?? DEFAULT_RPM;
    if (!Number.isSafeInteger(this.defaultRpm) || this.defaultRpm < 1) {
      throw new ValidationError(
        `RateLimitService: defaultRpm must be a positive integer, got ${this.defaultRpm}`,
      );
    }
    this.clock = options.clock ?? systemClock;
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.consumeTimeoutMs = options.consumeTimeoutMs ?? DEFAULT_LUA_TIMEOUT_MS;
    this.readOnlyCheckTimeoutMs = options.readOnlyCheckTimeoutMs ?? DEFAULT_LUA_TIMEOUT_MS;

    // Register both Lua scripts as custom commands. ioredis caches
    // the SHA internally and auto-reloads via EVAL on NOSCRIPT
    // errors (e.g. Redis restart drops the script cache). One-time
    // registration here; scripts are reused across all calls.
    const redisRaw = options.redis;
    if (!hasRateLimitCheck(redisRaw)) {
      redisRaw.defineCommand('rateLimitCheck', {
        numberOfKeys: 1,
        lua: RATE_LIMIT_LUA_SCRIPT,
      });
    }
    if (!hasRateLimitCount(redisRaw)) {
      redisRaw.defineCommand('rateLimitCount', {
        numberOfKeys: 1,
        lua: RATE_LIMIT_COUNT_LUA_SCRIPT,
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

    // Stage 11 C6 — Lua wall-clock timeout. On timeout the rate-
    // limit plugin treats this as a Redis error and fails CLOSED
    // (5xx) per the §7.4 contract; we throw to propagate.
    //
    // op='check' (mutating) — distinct from op='count' in
    // readOnlyCheck so operators see "writes slow" vs "reads slow"
    // patterns separately on the dashboard (Stage 11 C14 alert
    // rules + observability-recipes Stage 9 section).
    const [allowedFlag, retryMs] = await withTimeout(
      this.redis.rateLimitCheck(key, now, WINDOW_MS, limit, suffix),
      {
        ms: this.consumeTimeoutMs,
        service: 'rate_limit',
        op: 'check',
        metrics: this.metrics,
        logger: this.logger,
      },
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

  /**
   * Non-mutating sliding-window count for the project. Used by
   * the `/v1/stats/me` endpoint (Stage 10) to surface
   * `rate_limit.current_rpm` without polluting the rate-limit
   * ZSET — calling `consume()` here would inflate the count
   * for every operator who looks at their own stats.
   *
   * ## Atomicity
   *
   * The companion Lua script `rateLimitCount` runs
   * `ZREMRANGEBYSCORE` + `ZCARD` as one indivisible Redis op,
   * just like `consume()` does. A concurrent consume() running
   * between this method's prune and count would either:
   *   - land BEFORE: cleanup is a no-op; count reflects post-
   *     consume value (slightly higher, by 1).
   *   - land AFTER: count reflects pre-consume value (slightly
   *     lower, by 1).
   * Either way the value is bounded to ±1 from "ground truth at
   * exact request time" — acceptable for the stats-display
   * use case where the cache TTL (60s) makes precision below
   * that meaningless.
   *
   * ## Cleanup side-effect
   *
   * `ZREMRANGEBYSCORE` evicts entries older than the window.
   * This is the SAME cleanup the next `consume()` would do —
   * idempotent, no semantic side-effect on rate-limit
   * decisions. The only observable difference is that calling
   * `readOnlyCheck` slightly reduces Redis memory pressure
   * (good).
   *
   * ## Returned `currentRpm` includes this stats fetch
   *
   * See `RateLimitReadOnlyCheckResult.currentRpm` JSDoc + §6.6
   * `rate_limit` field semantics. The rate-limit plugin runs
   * BEFORE the stats handler in the standard plugin scope, so
   * the consume() entry for the stats request itself is
   * already in the ZSET when this method reads it. Operators
   * see their REAL current usage, including the call asking
   * the question. Off-by-one is correct.
   */
  async readOnlyCheck(input: RateLimitReadOnlyCheckInput): Promise<RateLimitReadOnlyCheckResult> {
    const limit = input.limitRpm ?? this.defaultRpm;
    if (!Number.isSafeInteger(limit) || limit < 1) {
      throw new ValidationError(
        `RateLimitService.readOnlyCheck: limit must be a positive integer, got ${limit}`,
      );
    }

    const now = this.clock.now().getTime();
    const key = `${KEY_PREFIX}${input.projectId}`;

    // Same wall-clock contract as consume(). Timeout throws —
    // caller (StatsService) lets it bubble through; the route
    // surfaces a 5xx instead of a silent zero.
    //
    // op='count' (read-only) — see consume's matching JSDoc for
    // the diagnostic-split rationale.
    const currentRpm = await withTimeout(this.redis.rateLimitCount(key, now, WINDOW_MS), {
      ms: this.readOnlyCheckTimeoutMs,
      service: 'rate_limit',
      op: 'count',
      metrics: this.metrics,
      logger: this.logger,
    });

    return { currentRpm, limitRpm: limit };
  }
}

function hasRateLimitCheck(redis: RedisClient): redis is RedisWithRateLimit {
  return typeof (redis as { rateLimitCheck?: unknown }).rateLimitCheck === 'function';
}

function hasRateLimitCount(redis: RedisClient): boolean {
  return typeof (redis as { rateLimitCount?: unknown }).rateLimitCount === 'function';
}
