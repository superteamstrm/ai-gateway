import { z } from 'zod';

export const PriceUnit = z.enum(['image', 'megapixel', 'second', 'token']);
export type PriceUnit = z.infer<typeof PriceUnit>;

export interface PriceEntry {
  readonly provider: string;
  readonly model: string;
  readonly unit: PriceUnit;
  /** Per-unit price as a Decimal-compatible string (avoid number precision loss). */
  readonly unitPriceUsd: string;
}

/**
 * Usage signals provided by the caller of `PricingService.calculateCost`.
 * Each field is optional; the one matching `PriceEntry.unit` is the one
 * that's consulted.
 */
export interface UsageMetrics {
  readonly numImagesOutput?: number;
  readonly megapixels?: string;
  readonly seconds?: string;
  readonly tokens?: number;
}

export type CostCalculation =
  | {
      readonly costUsd: string;
      readonly isUnpriced: false;
      readonly errorReason: null;
    }
  | {
      readonly costUsd: null;
      readonly isUnpriced: true;
      readonly errorReason: 'no_price' | `missing_metric:${PriceUnit}`;
    };
