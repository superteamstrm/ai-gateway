import { Decimal } from 'decimal.js';
import type { RedisClient } from '../cache/client.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { PricingRepo } from '../repositories/pricing-repo.js';
import type { CostCalculation, PriceEntry, PriceUnit, UsageMetrics } from './types.js';

export interface PricingServiceOptions {
  readonly pricingRepo: PricingRepo;
  readonly redis: RedisClient;
  readonly metrics: MetricsRecorder;
  /** Positive-cache TTL in seconds (default 300, per ARCHITECTURE.md §5.3). */
  readonly cacheTtlSec?: number;
  /** Negative-cache TTL in seconds (default 60). */
  readonly negativeCacheTtlSec?: number;
}

const NEGATIVE_SENTINEL = 'null';

/**
 * Looks up active price rules and computes per-request costs. Two-tier cache:
 * positive entries live 5 minutes, negative entries (model not in `pricing`)
 * live 1 minute. On a fresh DB hit the negative entry — if any — is
 * defensively DELed so subsequent reads converge.
 *
 * Stale negative cache during a transition (model is missing in DB, then
 * admin inserts a price within the 60s window) intentionally wins until the
 * negative entry's TTL expires. See pricing-service.test.ts for a documented
 * test of this behavior.
 */
export class PricingService {
  private readonly pricingRepo: PricingRepo;
  private readonly redis: RedisClient;
  private readonly metrics: MetricsRecorder;
  private readonly cacheTtlSec: number;
  private readonly negativeCacheTtlSec: number;

  constructor(options: PricingServiceOptions) {
    this.pricingRepo = options.pricingRepo;
    this.redis = options.redis;
    this.metrics = options.metrics;
    this.cacheTtlSec = options.cacheTtlSec ?? 300;
    this.negativeCacheTtlSec = options.negativeCacheTtlSec ?? 60;
  }

  async getPrice(provider: string, model: string): Promise<PriceEntry | null> {
    const positiveKey = `pricing:${provider}:${model}`;
    const negativeKey = `pricing:unpriced:${provider}:${model}`;

    const cached = await this.redis.get(positiveKey);
    if (cached) {
      return JSON.parse(cached) as PriceEntry;
    }

    const negative = await this.redis.get(negativeKey);
    if (negative) {
      return null;
    }

    const row = await this.pricingRepo.findActive(provider, model);
    if (!row) {
      await this.redis.set(negativeKey, NEGATIVE_SENTINEL, 'EX', this.negativeCacheTtlSec);
      // provider is bounded (today: 'fal'); never put `model` here — unbounded
      // model strings would explode Prometheus cardinality.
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
    await this.redis.del(negativeKey);
    await this.redis.set(positiveKey, JSON.stringify(entry), 'EX', this.cacheTtlSec);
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
}

const METRIC_PICKERS: Record<PriceUnit, (u: UsageMetrics) => Decimal | null> = {
  image: (u) => (u.numImagesOutput !== undefined ? new Decimal(u.numImagesOutput) : null),
  megapixel: (u) => (u.megapixels !== undefined ? new Decimal(u.megapixels) : null),
  second: (u) => (u.seconds !== undefined ? new Decimal(u.seconds) : null),
  token: (u) => (u.tokens !== undefined ? new Decimal(u.tokens) : null),
};

function pickMetric(unit: PriceUnit, usage: UsageMetrics): Decimal | null {
  return METRIC_PICKERS[unit](usage);
}
