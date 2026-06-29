import { Decimal } from 'decimal.js';
import type { RedisClient } from '../cache/client.js';
import { CacheTimeoutError, withTimeout, withTimeoutOrNull } from '../cache/with-timeout.js';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { PricingRepo } from '../repositories/pricing-repo.js';
import {
  type ChatPricing,
  type ChatUsage,
  type CostCalculation,
  type PriceEntry,
  PriceEntrySchema,
  type PriceUnit,
  type UsageMetrics,
} from './types.js';

export interface PricingServiceOptions {
  readonly pricingRepo: PricingRepo;
  readonly redis: RedisClient;
  readonly metrics: MetricsRecorder;
  /** Positive-cache TTL in seconds (default 300, per ARCHITECTURE.md §5.3). */
  readonly cacheTtlSec?: number;
  /** Negative-cache TTL in seconds (default 60). */
  readonly negativeCacheTtlSec?: number;
  /**
   * Stage 11 C6 — optional logger for cache-timeout warns. The
   * `metrics` field (already mandatory) routes the
   * `pricing_cache_timeout_total{op}` counter regardless.
   */
  readonly logger?: Logger;
  /** Default 50 ms — TODO #7 read budget. */
  readonly cacheReadTimeoutMs?: number;
  /** Default 200 ms — TODO #7 write budget. */
  readonly cacheWriteTimeoutMs?: number;
}

const DEFAULT_CACHE_READ_MS = 50;
const DEFAULT_CACHE_WRITE_MS = 200;

const NEGATIVE_SENTINEL = 'null';

/**
 * Looks up active price rules and computes per-request costs. Two-tier cache:
 * positive entries live 5 minutes, negative entries (model not in `pricing`)
 * live 1 minute. On a fresh DB hit the negative entry — if any — is
 * defensively DELed so subsequent reads converge.
 *
 * ## Stale negative cache during transition
 *
 * If a model is missing in DB (negative cache populated), then admin inserts
 * a price within the 60s window, `getPrice` keeps returning null until the
 * negative TTL expires or an operator manually DELs the key. This is
 * intentional — the negative cache prevents N concurrent misses from each
 * hitting the DB. See `pricing-service.test.ts` "documents behavior under
 * stale negative cache during transition" for the live test.
 *
 * ## Thundering herd allowance
 *
 * N concurrent `getPrice` calls for an uncached (provider, model) ALL miss
 * positive AND negative cache, then ALL hit `pricingRepo.findActive` in
 * parallel. Cost: N redundant DB queries instead of 1. With the
 * (provider, model, effective_from DESC) index, each query is a single
 * index lookup — duplicate work is cheap. If Stage 9 introduces expensive
 * cache misses we'll layer singleflight (one in-flight DB request per key,
 * others await the same promise) on top. No work needed today.
 *
 * ## Cache corruption handling
 *
 * Cached values are validated via Zod (`PriceEntrySchema` for positive,
 * literal `'null'` sentinel for negative). On parse failure the corrupted
 * key is DELed, `pricing_cache_corruption_total{provider}` is incremented,
 * and the lookup falls through to the database — clients never observe
 * garbage from cache.
 */
export class PricingService {
  private readonly pricingRepo: PricingRepo;
  private readonly redis: RedisClient;
  private readonly metrics: MetricsRecorder;
  private readonly cacheTtlSec: number;
  private readonly negativeCacheTtlSec: number;
  private readonly logger: Logger | undefined;
  private readonly cacheReadMs: number;
  private readonly cacheWriteMs: number;

  constructor(options: PricingServiceOptions) {
    this.pricingRepo = options.pricingRepo;
    this.redis = options.redis;
    this.metrics = options.metrics;
    this.cacheTtlSec = options.cacheTtlSec ?? 300;
    this.negativeCacheTtlSec = options.negativeCacheTtlSec ?? 60;
    this.logger = options.logger;
    this.cacheReadMs = options.cacheReadTimeoutMs ?? DEFAULT_CACHE_READ_MS;
    this.cacheWriteMs = options.cacheWriteTimeoutMs ?? DEFAULT_CACHE_WRITE_MS;
  }

  /** Bounded helpers for the common Redis ops — wrap once per method. */
  private cacheGet(key: string): Promise<string | null> {
    return withTimeoutOrNull(this.redis.get(key), {
      ms: this.cacheReadMs,
      service: 'pricing',
      op: 'get',
      metrics: this.metrics,
      logger: this.logger,
    });
  }
  private async cacheDel(key: string): Promise<void> {
    try {
      await withTimeout(this.redis.del(key), {
        ms: this.cacheReadMs,
        service: 'pricing',
        op: 'del',
        metrics: this.metrics,
        logger: this.logger,
      });
    } catch (err) {
      if (!(err instanceof CacheTimeoutError)) throw err;
      // DEL timeout: log already emitted by withTimeout; TTL will
      // clean up eventually. Suppressing here keeps the corruption-
      // recovery / defensive-DEL paths from blocking the read.
    }
  }
  private async cacheSet(key: string, value: string, ttlSec: number): Promise<void> {
    try {
      await withTimeout(this.redis.set(key, value, 'EX', ttlSec), {
        ms: this.cacheWriteMs,
        service: 'pricing',
        op: 'set',
        metrics: this.metrics,
        logger: this.logger,
      });
    } catch (err) {
      if (!(err instanceof CacheTimeoutError)) throw err;
      // SET timeout: warm cache is a latency optimization, not
      // correctness. Caller already has the value.
    }
  }

  async getPrice(provider: string, model: string): Promise<PriceEntry | null> {
    return this.resolvePrice({
      provider,
      positiveKey: `pricing:${provider}:${model}`,
      negativeKey: `pricing:unpriced:${provider}:${model}`,
      fetchRow: () => this.pricingRepo.findActive(provider, model),
    });
  }

  /**
   * Like `getPrice`, but resolves the active rule for a SPECIFIC unit. Used
   * for LLM chat two-rate pricing (`token_input` / `token_output`), where a
   * single model carries two rows and the unit-blind `getPrice` would return
   * an arbitrary one. Cache keys are unit-suffixed so the input and output
   * rates cache independently and never collide with `getPrice`'s key.
   */
  async getPriceByUnit(
    provider: string,
    model: string,
    unit: PriceUnit,
  ): Promise<PriceEntry | null> {
    return this.resolvePrice({
      provider,
      positiveKey: `pricing:${provider}:${model}:${unit}`,
      negativeKey: `pricing:unpriced:${provider}:${model}:${unit}`,
      fetchRow: () => this.pricingRepo.findActiveByUnit(provider, model, unit),
    });
  }

  /**
   * Resolves BOTH the input and output token rates for an LLM chat model.
   * Returns `null` if EITHER is missing — a half-priced model would
   * understate spend, so it's treated as fully unpriced (the caller records
   * `is_unpriced` and the operator's CSV is missing a row).
   */
  async getChatPricing(provider: string, model: string): Promise<ChatPricing | null> {
    const [inputRate, outputRate] = await Promise.all([
      this.getPriceByUnit(provider, model, 'token_input'),
      this.getPriceByUnit(provider, model, 'token_output'),
    ]);
    if (inputRate === null || outputRate === null) {
      return null;
    }
    return { inputRate, outputRate };
  }

  /**
   * Shared cache+DB resolution for a single price rule. `getPrice` and
   * `getPriceByUnit` differ ONLY in the cache keys and the DB fetch — the
   * two-tier cache logic (positive/negative, corruption recovery, defensive
   * DEL) is identical, so it lives here once.
   */
  private async resolvePrice(opts: {
    readonly provider: string;
    readonly positiveKey: string;
    readonly negativeKey: string;
    readonly fetchRow: () => Promise<{
      readonly provider: string;
      readonly model: string;
      readonly unit: PriceUnit;
      readonly unitPriceUsd: string;
    } | null>;
  }): Promise<PriceEntry | null> {
    const { provider, positiveKey, negativeKey, fetchRow } = opts;

    const cached = await this.cacheGet(positiveKey);
    if (cached !== null) {
      const parsed = parseCachedPriceEntry(cached);
      if (parsed !== null) {
        return parsed;
      }
      // Corrupted positive cache: invalid JSON or shape mismatch. Clean it
      // up and fall through to DB so clients never see garbage.
      await this.cacheDel(positiveKey);
      this.metrics.inc('pricing_cache_corruption_total', { provider });
    }

    const negative = await this.cacheGet(negativeKey);
    if (negative !== null) {
      if (negative === NEGATIVE_SENTINEL) {
        return null;
      }
      // Corrupted negative cache: anything other than the literal sentinel.
      await this.cacheDel(negativeKey);
      this.metrics.inc('pricing_cache_corruption_total', { provider });
    }

    const row = await fetchRow();
    if (!row) {
      await this.cacheSet(negativeKey, NEGATIVE_SENTINEL, this.negativeCacheTtlSec);
      // provider is bounded (today: 'fal'/'google'); never put `model` here —
      // unbounded model strings would explode Prometheus cardinality.
      this.metrics.inc('pricing_unpriced_total', { provider });
      return null;
    }

    const entry: PriceEntry = {
      provider: row.provider,
      model: row.model,
      unit: row.unit,
      unitPriceUsd: row.unitPriceUsd,
    };
    // Defensive DEL: idempotent if no negative key exists. Guards against a
    // stale negative entry surviving e.g. a cross-instance race.
    await this.cacheDel(negativeKey);
    await this.cacheSet(positiveKey, JSON.stringify(entry), this.cacheTtlSec);
    return entry;
  }

  calculateCost(price: PriceEntry | null, usage: UsageMetrics): CostCalculation {
    if (price === null) {
      return { costUsd: null, isUnpriced: true, errorReason: 'no_price' };
    }
    const metric = pickMetric(price.unit, usage);
    if (metric === null) {
      return {
        costUsd: null,
        isUnpriced: true,
        errorReason: `missing_metric:${price.unit}`,
      };
    }
    const cost = new Decimal(price.unitPriceUsd).mul(metric);
    return { costUsd: cost.toFixed(), isUnpriced: false, errorReason: null };
  }

  /**
   * Two-rate LLM chat cost: `inputTokens * inputRate + outputTokens *
   * outputRate`. Both rates come from `getChatPricing` (which guarantees
   * both exist); the matching usage metric is always supplied here, so the
   * sub-calculations can't be unpriced — but we still narrow defensively.
   * A `null` pricing (model missing a token rate) → unpriced, mirroring
   * `calculateCost`'s `no_price`.
   */
  calculateChatCost(pricing: ChatPricing | null, usage: ChatUsage): CostCalculation {
    if (pricing === null) {
      return { costUsd: null, isUnpriced: true, errorReason: 'no_price' };
    }
    const inCost = this.calculateCost(pricing.inputRate, { inputTokens: usage.inputTokens });
    const outCost = this.calculateCost(pricing.outputRate, { outputTokens: usage.outputTokens });
    if (inCost.isUnpriced || outCost.isUnpriced) {
      return { costUsd: null, isUnpriced: true, errorReason: 'no_price' };
    }
    const total = new Decimal(inCost.costUsd).add(outCost.costUsd);
    return { costUsd: total.toFixed(), isUnpriced: false, errorReason: null };
  }
}

const METRIC_PICKERS: Record<PriceUnit, (u: UsageMetrics) => Decimal | null> = {
  image: (u) => (u.numImagesOutput !== undefined ? new Decimal(u.numImagesOutput) : null),
  megapixel: (u) => (u.megapixels !== undefined ? new Decimal(u.megapixels) : null),
  second: (u) => (u.seconds !== undefined ? new Decimal(u.seconds) : null),
  token: (u) => (u.tokens !== undefined ? new Decimal(u.tokens) : null),
  token_input: (u) => (u.inputTokens !== undefined ? new Decimal(u.inputTokens) : null),
  token_output: (u) => (u.outputTokens !== undefined ? new Decimal(u.outputTokens) : null),
};

function pickMetric(unit: PriceUnit, usage: UsageMetrics): Decimal | null {
  return METRIC_PICKERS[unit](usage);
}

function parseCachedPriceEntry(value: string): PriceEntry | null {
  let json: unknown;
  try {
    json = JSON.parse(value);
  } catch {
    return null;
  }
  const result = PriceEntrySchema.safeParse(json);
  return result.success ? result.data : null;
}
