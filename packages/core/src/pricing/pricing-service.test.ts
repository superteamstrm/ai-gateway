import RedisMock from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../cache/client.js';
import type { Pricing } from '../db/schema/pricing.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { PricingRepo } from '../repositories/pricing-repo.js';
import { PricingService } from './pricing-service.js';
import type { PriceEntry } from './types.js';

interface Harness {
  service: PricingService;
  redis: RedisClient;
  repo: {
    findActive: ReturnType<typeof vi.fn>;
    findActiveByUnit: ReturnType<typeof vi.fn>;
  };
  metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
}

function makePricingRow(overrides: Partial<Pricing> = {}): Pricing {
  return {
    id: 'row-id',
    provider: 'fal',
    model: 'flux',
    unit: 'image',
    unitPriceUsd: '0.01000000',
    source: 'auto',
    effectiveFrom: new Date('2025-01-01'),
    notes: null,
    ...overrides,
  };
}

function makeHarness(): Harness {
  const redis = new RedisMock() as unknown as RedisClient;
  const repo = { findActive: vi.fn(), findActiveByUnit: vi.fn() };
  const metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> } = { inc: vi.fn() };
  const service = new PricingService({
    pricingRepo: repo as unknown as PricingRepo,
    redis,
    metrics,
  });
  return { service, redis, repo, metrics };
}

function priceEntry(unit: PriceEntry['unit'], unitPriceUsd: string): PriceEntry {
  return { provider: 'fal', model: 'm', unit, unitPriceUsd };
}

describe('PricingService', () => {
  let h: Harness;

  beforeEach(async () => {
    h = makeHarness();
    await h.redis.flushall();
  });

  afterEach(async () => {
    await h.redis.quit();
  });

  describe('getPrice', () => {
    it('positive cache hit: skips repo and returns cached PriceEntry', async () => {
      const entry: PriceEntry = priceEntry('image', '0.01000000');
      await h.redis.set('pricing:fal:flux', JSON.stringify(entry));

      const result = await h.service.getPrice('fal', 'flux');
      expect(result).toEqual(entry);
      expect(h.repo.findActive).not.toHaveBeenCalled();
    });

    it('negative cache hit: skips repo and returns null', async () => {
      await h.redis.set('pricing:unpriced:fal:unknown', 'null');

      const result = await h.service.getPrice('fal', 'unknown');
      expect(result).toBeNull();
      expect(h.repo.findActive).not.toHaveBeenCalled();
    });

    it('miss + DB hit: returns price, populates positive cache, no unpriced metric', async () => {
      h.repo.findActive.mockResolvedValueOnce(makePricingRow());

      const result = await h.service.getPrice('fal', 'flux');
      expect(result?.unitPriceUsd).toBe('0.01000000');
      expect(h.repo.findActive).toHaveBeenCalledTimes(1);

      const cached = await h.redis.get('pricing:fal:flux');
      expect(cached).toBeTruthy();
      expect(JSON.parse(cached as string).unitPriceUsd).toBe('0.01000000');

      expect(h.metrics.inc).not.toHaveBeenCalledWith('pricing_unpriced_total', expect.anything());
    });

    it('miss + DB miss: sets negative cache and increments pricing_unpriced_total{provider}', async () => {
      h.repo.findActive.mockResolvedValueOnce(null);

      const result = await h.service.getPrice('fal', 'unknown');
      expect(result).toBeNull();
      expect(h.repo.findActive).toHaveBeenCalledTimes(1);

      expect(await h.redis.get('pricing:unpriced:fal:unknown')).toBe('null');

      expect(h.metrics.inc).toHaveBeenCalledWith('pricing_unpriced_total', { provider: 'fal' });
      expect(h.metrics.inc).toHaveBeenCalledTimes(1);
      // Cardinality guard: model never leaks into labels.
      const callLabels = h.metrics.inc.mock.calls[0]?.[1] as Record<string, string>;
      expect(callLabels).not.toHaveProperty('model');
    });

    it('DEL transition: on DB hit, defensively removes the negative cache key', async () => {
      h.repo.findActive.mockResolvedValueOnce(makePricingRow({ model: 'edge' }));

      const delSpy = vi.spyOn(h.redis, 'del');
      await h.service.getPrice('fal', 'edge');
      expect(delSpy).toHaveBeenCalledWith('pricing:unpriced:fal:edge');
    });

    it('documents behavior under stale negative cache during transition', async () => {
      // Phase 1: DB returns null, negative cache is set with TTL 60s.
      h.repo.findActive.mockResolvedValueOnce(null);
      expect(await h.service.getPrice('fal', 'model-x')).toBeNull();
      expect(h.repo.findActive).toHaveBeenCalledTimes(1);

      // Phase 2: admin inserts a real price; repo would now return a row.
      h.repo.findActive.mockResolvedValue(
        makePricingRow({ model: 'model-x', unitPriceUsd: '0.99000000' }),
      );

      // getPrice still returns null — negative cache wins, DB not consulted
      // again. This is the documented "stale negative" behavior for the
      // 60-second negative TTL window. Recovery options: wait for TTL to
      // expire, or operator manually DELs the negative key.
      expect(await h.service.getPrice('fal', 'model-x')).toBeNull();
      expect(h.repo.findActive).toHaveBeenCalledTimes(1);

      // Simulating TTL expiry via manual DEL.
      await h.redis.del('pricing:unpriced:fal:model-x');

      const recovered = await h.service.getPrice('fal', 'model-x');
      expect(recovered?.unitPriceUsd).toBe('0.99000000');
      expect(h.repo.findActive).toHaveBeenCalledTimes(2);
    });

    it('corrupted positive cache (invalid JSON): DELs key, increments corruption metric, falls through to DB', async () => {
      await h.redis.set('pricing:fal:flux', 'not-valid-json');
      h.repo.findActive.mockResolvedValueOnce(makePricingRow());

      const result = await h.service.getPrice('fal', 'flux');
      expect(result?.unitPriceUsd).toBe('0.01000000');
      expect(h.repo.findActive).toHaveBeenCalledTimes(1);

      // Positive cache was DELed during corruption handling, then re-SET
      // by the DB-hit path. New value parses cleanly.
      const fresh = await h.redis.get('pricing:fal:flux');
      expect(fresh).toBeTruthy();
      expect(JSON.parse(fresh as string).unitPriceUsd).toBe('0.01000000');

      expect(h.metrics.inc).toHaveBeenCalledWith('pricing_cache_corruption_total', {
        provider: 'fal',
      });
    });

    it('corrupted positive cache (schema mismatch): same DEL + metric + fallback', async () => {
      // Valid JSON but wrong shape — Zod schema rejects.
      await h.redis.set('pricing:fal:flux', JSON.stringify({ foo: 'bar' }));
      h.repo.findActive.mockResolvedValueOnce(makePricingRow());

      const result = await h.service.getPrice('fal', 'flux');
      expect(result?.unitPriceUsd).toBe('0.01000000');
      expect(h.metrics.inc).toHaveBeenCalledWith('pricing_cache_corruption_total', {
        provider: 'fal',
      });
    });

    it('corrupted negative cache (non-sentinel value): DEL + metric + fallback', async () => {
      await h.redis.set('pricing:unpriced:fal:flux', 'not-a-sentinel');
      h.repo.findActive.mockResolvedValueOnce(makePricingRow());

      const result = await h.service.getPrice('fal', 'flux');
      expect(result?.unitPriceUsd).toBe('0.01000000');
      expect(h.metrics.inc).toHaveBeenCalledWith('pricing_cache_corruption_total', {
        provider: 'fal',
      });
    });

    it('respects custom cacheTtlSec and negativeCacheTtlSec', async () => {
      const redis = new RedisMock() as unknown as RedisClient;
      await redis.flushall();
      const repo = { findActive: vi.fn(), findActiveByUnit: vi.fn() };
      const metrics: MetricsRecorder = { inc: vi.fn() };
      const service = new PricingService({
        pricingRepo: repo as unknown as PricingRepo,
        redis,
        metrics,
        cacheTtlSec: 100,
        negativeCacheTtlSec: 20,
      });

      repo.findActive.mockResolvedValueOnce(makePricingRow());
      await service.getPrice('fal', 'flux');
      const positiveTtl = await redis.ttl('pricing:fal:flux');
      expect(positiveTtl).toBeGreaterThan(0);
      expect(positiveTtl).toBeLessThanOrEqual(100);

      repo.findActive.mockResolvedValueOnce(null);
      await service.getPrice('fal', 'unknown');
      const negativeTtl = await redis.ttl('pricing:unpriced:fal:unknown');
      expect(negativeTtl).toBeGreaterThan(0);
      expect(negativeTtl).toBeLessThanOrEqual(20);

      await redis.quit();
    });
  });

  describe('calculateCost', () => {
    it('no_price when price is null', () => {
      expect(h.service.calculateCost(null, {})).toEqual({
        costUsd: null,
        isUnpriced: true,
        errorReason: 'no_price',
      });
    });

    it('image unit: multiplies by numImagesOutput', () => {
      const result = h.service.calculateCost(priceEntry('image', '0.01'), {
        numImagesOutput: 4,
      });
      expect(result).toEqual({ costUsd: '0.04', isUnpriced: false, errorReason: null });
    });

    it('megapixel unit: multiplies by megapixels (Decimal-precise)', () => {
      const result = h.service.calculateCost(priceEntry('megapixel', '0.005'), {
        megapixels: '1.234',
      });
      // 0.005 * 1.234 = 0.00617
      expect(result.costUsd).toBe('0.00617');
      expect(result.isUnpriced).toBe(false);
    });

    it('second unit: multiplies by seconds', () => {
      const result = h.service.calculateCost(priceEntry('second', '0.001'), {
        seconds: '12.5',
      });
      // 0.001 * 12.5 = 0.0125
      expect(result.costUsd).toBe('0.0125');
    });

    it('token unit: multiplies by tokens', () => {
      const result = h.service.calculateCost(priceEntry('token', '0.000002'), {
        tokens: 1000,
      });
      // 0.000002 * 1000 = 0.002
      expect(result.costUsd).toBe('0.002');
    });

    it('missing_metric:image when numImagesOutput is absent', () => {
      const result = h.service.calculateCost(priceEntry('image', '0.01'), {});
      expect(result).toEqual({
        costUsd: null,
        isUnpriced: true,
        errorReason: 'missing_metric:image',
      });
    });

    it('missing_metric:megapixel when megapixels is absent', () => {
      const result = h.service.calculateCost(priceEntry('megapixel', '0.005'), {});
      expect(result.errorReason).toBe('missing_metric:megapixel');
    });

    it('missing_metric:second when seconds is absent', () => {
      const result = h.service.calculateCost(priceEntry('second', '0.001'), {});
      expect(result.errorReason).toBe('missing_metric:second');
    });

    it('missing_metric:token when tokens is absent', () => {
      const result = h.service.calculateCost(priceEntry('token', '0.000002'), {});
      expect(result.errorReason).toBe('missing_metric:token');
    });

    it('Decimal precision: 0.000001 × 1_000_000 == "1" exact (no float drift)', () => {
      const result = h.service.calculateCost(priceEntry('token', '0.000001'), {
        tokens: 1_000_000,
      });
      expect(result.costUsd).toBe('1');
    });

    it('Decimal precision: 1.23456789 × 3 == "3.70370367" exact', () => {
      const result = h.service.calculateCost(priceEntry('image', '1.23456789'), {
        numImagesOutput: 3,
      });
      expect(result.costUsd).toBe('3.70370367');
    });
  });

  describe('calculateChatCost — two-rate token pricing', () => {
    const chatPricing = {
      inputRate: priceEntry('token_input', '0.0000003'),
      outputRate: priceEntry('token_output', '0.0000025'),
    };

    it('sums input*rate_in + output*rate_out', () => {
      const result = h.service.calculateChatCost(chatPricing, {
        inputTokens: 1000,
        outputTokens: 500,
      });
      // 1000*0.0000003 + 500*0.0000025 = 0.0003 + 0.00125 = 0.00155
      expect(result).toEqual({ costUsd: '0.00155', isUnpriced: false, errorReason: null });
    });

    it('no_price when pricing is null (model missing a token rate)', () => {
      expect(h.service.calculateChatCost(null, { inputTokens: 10, outputTokens: 5 })).toEqual({
        costUsd: null,
        isUnpriced: true,
        errorReason: 'no_price',
      });
    });

    it('zero tokens → zero cost (priced, not unpriced)', () => {
      const result = h.service.calculateChatCost(chatPricing, {
        inputTokens: 0,
        outputTokens: 0,
      });
      expect(result).toEqual({ costUsd: '0', isUnpriced: false, errorReason: null });
    });

    it('Decimal-precise on tiny per-token rates (no float drift)', () => {
      const result = h.service.calculateChatCost(
        {
          inputRate: priceEntry('token_input', '0.0000001'),
          outputRate: priceEntry('token_output', '0.0000001'),
        },
        { inputTokens: 1_000_000, outputTokens: 1_000_000 },
      );
      // 0.0000001*1e6 + 0.0000001*1e6 = 0.1 + 0.1 = 0.2
      expect(result.costUsd).toBe('0.2');
    });
  });

  describe('getChatPricing — resolves both token rates', () => {
    it('returns both rates when token_input and token_output exist', async () => {
      h.repo.findActiveByUnit.mockImplementation(async (_p: string, _m: string, unit: string) =>
        unit === 'token_input'
          ? makePricingRow({ unit: 'token_input', unitPriceUsd: '0.00000030' })
          : makePricingRow({ unit: 'token_output', unitPriceUsd: '0.00000250' }),
      );
      const pricing = await h.service.getChatPricing('google', 'gemini-3-flash');
      expect(pricing?.inputRate.unit).toBe('token_input');
      expect(pricing?.inputRate.unitPriceUsd).toBe('0.00000030');
      expect(pricing?.outputRate.unit).toBe('token_output');
      expect(pricing?.outputRate.unitPriceUsd).toBe('0.00000250');
    });

    it('returns null when the output rate is missing (half-priced → unpriced)', async () => {
      h.repo.findActiveByUnit.mockImplementation(async (_p: string, _m: string, unit: string) =>
        unit === 'token_input' ? makePricingRow({ unit: 'token_input' }) : null,
      );
      expect(await h.service.getChatPricing('google', 'gemini-3-flash')).toBeNull();
    });

    it('caches each rate under a unit-suffixed key (no collision with getPrice)', async () => {
      h.repo.findActiveByUnit.mockImplementation(async (_p: string, _m: string, unit: string) =>
        makePricingRow({ unit: unit as Pricing['unit'], unitPriceUsd: '0.00000010' }),
      );
      await h.service.getChatPricing('google', 'gemini-3-flash');
      expect(await h.redis.get('pricing:google:gemini-3-flash:token_input')).not.toBeNull();
      expect(await h.redis.get('pricing:google:gemini-3-flash:token_output')).not.toBeNull();
      // getPrice's unit-blind key must NOT be populated by chat lookups.
      expect(await h.redis.get('pricing:google:gemini-3-flash')).toBeNull();
    });
  });
});
