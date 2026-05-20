import { type Clock, type ProjectId, toProjectId } from '@ai-gateway/shared';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RateLimitReadOnlyCheckResult } from '../auth/rate-limit-service.js';
import type { RedisClient } from '../cache/client.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { StatsRepo, StatsRow } from '../repositories/stats-repo.js';
import { type RateLimitReadOnly, StatsService } from './stats-service.js';

const PROJECT_ID: ProjectId = toProjectId('11111111-1111-1111-1111-111111111111');

// Fixed clock — sliding-window tests assert on the exact ISO
// strings the service emits, so the wall-clock value must be
// deterministic. `2026-05-20T12:00:00Z` is well into the
// month so `30d` doesn't wrap a year boundary in the assertions.
const FIXED_NOW = new Date('2026-05-20T12:00:00.000Z');
function fixedClock(at = FIXED_NOW): Clock {
  return { now: () => at };
}

interface Harness {
  service: StatsService;
  redis: RedisClient;
  repo: { aggregateByPeriod: ReturnType<typeof vi.fn> };
  rateLimit: { readOnlyCheck: ReturnType<typeof vi.fn> };
  metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
  logger: {
    trace: ReturnType<typeof vi.fn>;
    debug: ReturnType<typeof vi.fn>;
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
    fatal: ReturnType<typeof vi.fn>;
    child: ReturnType<typeof vi.fn>;
  };
}

function makeLogger(): Harness['logger'] {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  // child() returns the same logger so assertions still see the calls.
  logger.child.mockReturnValue(logger);
  return logger;
}

function makeHarness(
  opts: { clock?: Clock; topNModels?: number; cacheTtlSec?: number } = {},
): Harness {
  const redis = new RedisMock() as unknown as RedisClient;
  const repo = { aggregateByPeriod: vi.fn() };
  const rateLimit = { readOnlyCheck: vi.fn() };
  const metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> } = {
    inc: vi.fn(),
    observe: vi.fn(),
  } as unknown as MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
  const logger = makeLogger();
  const service = new StatsService({
    statsRepo: repo as unknown as StatsRepo,
    rateLimitService: rateLimit as unknown as RateLimitReadOnly,
    redis,
    metrics,
    clock: opts.clock ?? fixedClock(),
    logger,
    topNModels: opts.topNModels,
    cacheTtlSec: opts.cacheTtlSec,
  });
  return { service, redis, repo, rateLimit, metrics, logger };
}

function row(over: Partial<StatsRow> = {}): StatsRow {
  return {
    status: 'completed',
    model: 'fal-ai/flux/dev',
    request_count: 1,
    total_cost_usd: '0',
    unpriced_count: 0,
    ...over,
  };
}

function rlOk(over: Partial<RateLimitReadOnlyCheckResult> = {}): RateLimitReadOnlyCheckResult {
  return { currentRpm: 1, limitRpm: 60, ...over };
}

describe('StatsService', () => {
  let h: Harness;

  beforeEach(async () => {
    h = makeHarness();
    await h.redis.flushall();
  });

  afterEach(async () => {
    await h.redis.quit();
  });

  describe('window math (sliding, half-open)', () => {
    it("default period '24h' yields [now-24h, now)", async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(res.period).toBe('24h');
      expect(res.period_end_utc).toBe('2026-05-20T12:00:00.000Z');
      expect(res.period_start_utc).toBe('2026-05-19T12:00:00.000Z');

      // Repo invoked with exact half-open window.
      const arg = h.repo.aggregateByPeriod.mock.calls[0][0];
      expect(arg.startDate.toISOString()).toBe('2026-05-19T12:00:00.000Z');
      expect(arg.endDate.toISOString()).toBe('2026-05-20T12:00:00.000Z');
    });

    it("'7d' window = 7 * 86400000 ms", async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({
        projectId: PROJECT_ID,
        period: '7d',
        limitRpm: null,
      });

      expect(res.period).toBe('7d');
      // 2026-05-20T12:00:00 - 7d → 2026-05-13T12:00:00.
      expect(res.period_start_utc).toBe('2026-05-13T12:00:00.000Z');
    });

    it("'30d' window crosses month boundary correctly", async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({
        projectId: PROJECT_ID,
        period: '30d',
        limitRpm: null,
      });

      expect(res.period).toBe('30d');
      // 30 days back from 2026-05-20T12:00:00 → 2026-04-20T12:00:00.
      expect(res.period_start_utc).toBe('2026-04-20T12:00:00.000Z');
    });
  });

  describe('totals pass — aggregation correctness', () => {
    it('empty rows → all zeros, by_status zeros, total_cost_usd "0.0000"', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk({ currentRpm: 5, limitRpm: 60 }));

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(res.totals).toEqual({
        request_count: 0,
        by_status: { completed: 0, failed: 0, timeout: 0 },
        total_cost_usd: '0.0000',
        unpriced_count: 0,
      });
      expect(res.by_model).toEqual([]);
      expect(res.rate_limit).toEqual({ current_rpm: 5, limit_rpm: 60 });
    });

    it('by_status broken out: sum across statuses equals request_count', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([
        row({ status: 'completed', model: 'm1', request_count: 100, total_cost_usd: '10.0000' }),
        row({ status: 'failed', model: 'm1', request_count: 5, total_cost_usd: '0.5000' }),
        row({ status: 'timeout', model: 'm1', request_count: 2, total_cost_usd: '0.2000' }),
      ]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(res.totals.request_count).toBe(107);
      expect(res.totals.by_status).toEqual({ completed: 100, failed: 5, timeout: 2 });
      // Invariant pinned in §6.6: by_status values sum to request_count.
      const sum =
        res.totals.by_status.completed + res.totals.by_status.failed + res.totals.by_status.timeout;
      expect(sum).toBe(res.totals.request_count);
      expect(res.totals.total_cost_usd).toBe('10.7000');
    });

    it('Decimal precision: 100 rows × 0.0001 sums to 0.0100 (no float drift)', async () => {
      const rows: StatsRow[] = Array.from({ length: 100 }, (_, i) =>
        row({
          status: 'completed',
          model: `m${i % 5}`,
          request_count: 1,
          total_cost_usd: '0.0001',
        }),
      );
      h.repo.aggregateByPeriod.mockResolvedValue(rows);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      // 100 × 0.0001 = exactly 0.0100. JS float would give 0.010000000000000002.
      expect(res.totals.total_cost_usd).toBe('0.0100');
    });

    it('unpriced_count summed; NULL costs (already coerced to "0") still excluded by domain', async () => {
      // NULL handling lives at the SQL layer (sum(cost_usd) skips
      // NULL). StatsRepo coerces NULL → '0' before the service ever
      // sees it. So at this layer: just verify unpriced_count adds.
      h.repo.aggregateByPeriod.mockResolvedValue([
        row({ model: 'm1', request_count: 10, total_cost_usd: '0', unpriced_count: 10 }),
        row({ model: 'm2', request_count: 5, total_cost_usd: '1.0000', unpriced_count: 0 }),
      ]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(res.totals.unpriced_count).toBe(10);
      expect(res.totals.total_cost_usd).toBe('1.0000');
    });
  });

  describe('by_model rollup — top-N + "other"', () => {
    it('≤ topN models → no "other" row, sorted DESC by request_count', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([
        row({ model: 'b', request_count: 50, total_cost_usd: '5.0000' }),
        row({ model: 'a', request_count: 100, total_cost_usd: '10.0000' }),
        row({ model: 'c', request_count: 10, total_cost_usd: '1.0000' }),
      ]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(res.by_model).toEqual([
        { model: 'a', request_count: 100, total_cost_usd: '10.0000', unpriced_count: 0 },
        { model: 'b', request_count: 50, total_cost_usd: '5.0000', unpriced_count: 0 },
        { model: 'c', request_count: 10, total_cost_usd: '1.0000', unpriced_count: 0 },
      ]);
    });

    it('multi-status rows for same model collapse into one by_model entry', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([
        row({ status: 'completed', model: 'x', request_count: 80, total_cost_usd: '8.0000' }),
        row({ status: 'failed', model: 'x', request_count: 20, total_cost_usd: '2.0000' }),
      ]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(res.by_model).toHaveLength(1);
      expect(res.by_model[0]).toEqual({
        model: 'x',
        request_count: 100,
        total_cost_usd: '10.0000',
        unpriced_count: 0,
      });
    });

    it('> topN models → top 10 kept + "other" row with rolled-up sums', async () => {
      // 15 distinct models; counts decreasing 150, 140, … 10.
      const rows: StatsRow[] = Array.from({ length: 15 }, (_, i) =>
        row({
          status: 'completed',
          model: `m${i}`,
          request_count: 150 - i * 10,
          total_cost_usd: '1.0000',
          unpriced_count: i % 3 === 0 ? 1 : 0,
        }),
      );
      h.repo.aggregateByPeriod.mockResolvedValue(rows);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(res.by_model).toHaveLength(11); // 10 + 'other'
      expect(res.by_model[0]).toMatchObject({ model: 'm0', request_count: 150 });
      expect(res.by_model[9]).toMatchObject({ model: 'm9', request_count: 60 });

      const other = res.by_model[10];
      expect(other.model).toBe('other');
      // m10..m14 → counts 50, 40, 30, 20, 10 → sum 150.
      expect(other.request_count).toBe(150);
      // 5 rows × 1.0000 each → 5.0000.
      expect(other.total_cost_usd).toBe('5.0000');
      // m12 is the only `i % 3 === 0` in m10..m14 → unpriced=1.
      expect(other.unpriced_count).toBe(1);
    });

    it("'other' rollup omitted when total models == topN", async () => {
      const rows: StatsRow[] = Array.from({ length: 10 }, (_, i) =>
        row({ model: `m${i}`, request_count: 10 - i }),
      );
      h.repo.aggregateByPeriod.mockResolvedValue(rows);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(res.by_model).toHaveLength(10);
      expect(res.by_model.find((m) => m.model === 'other')).toBeUndefined();
    });
  });

  describe('cache — hit path', () => {
    it('cache hit: returns parsed cached response WITHOUT calling repo/rate-limit', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      // Prime cache.
      const first = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });
      expect(h.repo.aggregateByPeriod).toHaveBeenCalledTimes(1);
      expect(h.rateLimit.readOnlyCheck).toHaveBeenCalledTimes(1);

      // Second call: should hit cache.
      const second = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });
      expect(second).toEqual(first);
      expect(h.repo.aggregateByPeriod).toHaveBeenCalledTimes(1);
      expect(h.rateLimit.readOnlyCheck).toHaveBeenCalledTimes(1);

      // Hit metric incremented.
      expect(h.metrics.inc).toHaveBeenCalledWith('gateway_stats_cache_hits_total', {
        period: '24h',
      });
    });

    it('cache miss path emits gateway_stats_cache_misses_total{period}', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      await h.service.getStats({ projectId: PROJECT_ID, period: '7d', limitRpm: null });

      expect(h.metrics.inc).toHaveBeenCalledWith('gateway_stats_cache_misses_total', {
        period: '7d',
      });
      // And hits MUST NOT be incremented on the miss path.
      expect(h.metrics.inc).not.toHaveBeenCalledWith('gateway_stats_cache_hits_total', {
        period: '7d',
      });
    });

    it('cache hit path does NOT emit miss counter', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      // Prime cache.
      await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });
      h.metrics.inc.mockClear();

      // Second call: hit, no miss emission.
      await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });
      expect(h.metrics.inc).toHaveBeenCalledWith('gateway_stats_cache_hits_total', {
        period: '24h',
      });
      expect(h.metrics.inc).not.toHaveBeenCalledWith('gateway_stats_cache_misses_total', {
        period: '24h',
      });
    });

    it('cache key partitions by (projectId, period)', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      await h.service.getStats({ projectId: PROJECT_ID, period: '24h', limitRpm: null });
      await h.service.getStats({ projectId: PROJECT_ID, period: '7d', limitRpm: null });

      // Two distinct cache keys → repo called twice.
      expect(h.repo.aggregateByPeriod).toHaveBeenCalledTimes(2);

      const stored24 = await h.redis.get(`stats:${PROJECT_ID}:24h`);
      const stored7d = await h.redis.get(`stats:${PROJECT_ID}:7d`);
      expect(stored24).not.toBeNull();
      expect(stored7d).not.toBeNull();
    });
  });

  describe('cache — miss path', () => {
    it('cache miss writes the key with configured TTL', async () => {
      h = makeHarness({ cacheTtlSec: 30 });
      // ioredis-mock shares its store across `new RedisMock()` —
      // wipe the leak from the previous test before continuing.
      await h.redis.flushall();
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });
      const ttl = await h.redis.ttl(`stats:${PROJECT_ID}:24h`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(30);
    });

    it('default cache TTL is 60s', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });
      const ttl = await h.redis.ttl(`stats:${PROJECT_ID}:24h`);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
    });
  });

  describe('cache — corruption handling', () => {
    it('invalid JSON in cache → DEL + corruption metric + DB fallthrough', async () => {
      await h.redis.set(`stats:${PROJECT_ID}:24h`, 'not valid json {{{');
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(h.repo.aggregateByPeriod).toHaveBeenCalledTimes(1);
      expect(h.metrics.inc).toHaveBeenCalledWith('gateway_stats_cache_corruption_total', {
        period: '24h',
      });
      // After DEL + fresh write, value is now the new response —
      // verify it's not the corrupt string anymore.
      const after = await h.redis.get(`stats:${PROJECT_ID}:24h`);
      expect(after).not.toBe('not valid json {{{');
      expect(after).not.toBeNull();
    });

    it('shape mismatch in cache → DEL + corruption metric + DB fallthrough', async () => {
      await h.redis.set(`stats:${PROJECT_ID}:24h`, JSON.stringify({ wrong: 'shape' }));
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(h.repo.aggregateByPeriod).toHaveBeenCalledTimes(1);
      expect(h.metrics.inc).toHaveBeenCalledWith('gateway_stats_cache_corruption_total', {
        period: '24h',
      });
    });
  });

  describe('cache — Redis fail-open', () => {
    it('Redis GET error → log warn, fall through to DB, response served', async () => {
      const repo = { aggregateByPeriod: vi.fn().mockResolvedValue([]) };
      const rateLimit = { readOnlyCheck: vi.fn().mockResolvedValue(rlOk()) };
      const metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> } = {
        inc: vi.fn(),
        observe: vi.fn(),
      } as unknown as MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
      const logger = makeLogger();
      const brokenRedis = {
        get: vi.fn().mockRejectedValue(new Error('CONN-BROKEN')),
        set: vi.fn().mockResolvedValue('OK'),
        del: vi.fn().mockResolvedValue(0),
      } as unknown as RedisClient;
      const service = new StatsService({
        statsRepo: repo as unknown as StatsRepo,
        rateLimitService: rateLimit as unknown as RateLimitReadOnly,
        redis: brokenRedis,
        metrics,
        clock: fixedClock(),
        logger,
      });

      const res = await service.getStats({ projectId: PROJECT_ID, limitRpm: null });
      expect(res.period).toBe('24h');
      expect(repo.aggregateByPeriod).toHaveBeenCalledTimes(1);
      expect(logger.warn).toHaveBeenCalled();
      expect(metrics.inc).toHaveBeenCalledWith('gateway_stats_cache_errors_total', {
        period: '24h',
        op: 'get',
      });
    });

    it('Redis SETEX error → log warn, return response anyway (no throw)', async () => {
      const repo = { aggregateByPeriod: vi.fn().mockResolvedValue([]) };
      const rateLimit = { readOnlyCheck: vi.fn().mockResolvedValue(rlOk()) };
      const metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> } = {
        inc: vi.fn(),
        observe: vi.fn(),
      } as unknown as MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
      const logger = makeLogger();
      const brokenSet = {
        get: vi.fn().mockResolvedValue(null),
        set: vi.fn().mockRejectedValue(new Error('SET-FAILED')),
        del: vi.fn().mockResolvedValue(0),
      } as unknown as RedisClient;
      const service = new StatsService({
        statsRepo: repo as unknown as StatsRepo,
        rateLimitService: rateLimit as unknown as RateLimitReadOnly,
        redis: brokenSet,
        metrics,
        clock: fixedClock(),
        logger,
      });

      // Should NOT throw.
      const res = await service.getStats({ projectId: PROJECT_ID, limitRpm: null });
      expect(res.period).toBe('24h');
      expect(logger.warn).toHaveBeenCalled();
      expect(metrics.inc).toHaveBeenCalledWith('gateway_stats_cache_errors_total', {
        period: '24h',
        op: 'set',
      });
    });
  });

  describe('rate_limit echo', () => {
    it('passes limitRpm through to readOnlyCheck and echoes both fields', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue({ currentRpm: 8, limitRpm: 120 });

      const res = await h.service.getStats({ projectId: PROJECT_ID, limitRpm: 120 });

      expect(h.rateLimit.readOnlyCheck).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        limitRpm: 120,
      });
      expect(res.rate_limit).toEqual({ current_rpm: 8, limit_rpm: 120 });
    });

    it('null limitRpm forwarded to RL (fall through to default)', async () => {
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk({ limitRpm: 60 }));

      await h.service.getStats({ projectId: PROJECT_ID, limitRpm: null });

      expect(h.rateLimit.readOnlyCheck).toHaveBeenCalledWith({
        projectId: PROJECT_ID,
        limitRpm: null,
      });
    });
  });

  describe('error propagation', () => {
    it('StatsRepo errors bubble (no swallow)', async () => {
      h.repo.aggregateByPeriod.mockRejectedValue(new Error('CH-down'));
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      await expect(h.service.getStats({ projectId: PROJECT_ID, limitRpm: null })).rejects.toThrow(
        'CH-down',
      );
    });
  });

  describe('signal forwarding', () => {
    it('outer signal forwarded to statsRepo.aggregateByPeriod', async () => {
      const ac = new AbortController();
      h.repo.aggregateByPeriod.mockResolvedValue([]);
      h.rateLimit.readOnlyCheck.mockResolvedValue(rlOk());

      await h.service.getStats({
        projectId: PROJECT_ID,
        limitRpm: null,
        signal: ac.signal,
      });

      const call = h.repo.aggregateByPeriod.mock.calls[0][0];
      expect(call.signal).toBe(ac.signal);
    });
  });
});
