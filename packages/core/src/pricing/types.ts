import { z } from 'zod';

export const PriceUnit = z.enum(['image', 'megapixel', 'second', 'token']);
export type PriceUnit = z.infer<typeof PriceUnit>;

/**
 * Runtime schema for cached price entries. Used by PricingService to validate
 * values read from Redis before trusting them (CLAUDE.md §4.3 — Redis is
 * external data, never bypass Zod). Corrupted entries are DELed and the
 * lookup falls through to the database.
 */
export const PriceEntrySchema = z.object({
  provider: z.string(),
  model: z.string(),
  unit: PriceUnit,
  /** Per-unit price as a Decimal-compatible string (avoid number precision loss). */
  unitPriceUsd: z.string(),
});

export type PriceEntry = Readonly<z.infer<typeof PriceEntrySchema>>;

/**
 * Usage signals provided by the caller of `PricingService.calculateCost`.
 * Each field is optional; the one matching `PriceEntry.unit` is consulted.
 *
 * Mixed `number` / `string` types are intentional: integer counts stay as
 * `number` because there's no precision risk, while fractional metrics are
 * strings to bypass JS float and reach Decimal.js intact.
 */
export interface UsageMetrics {
  /** Whole-number image count for `unit: 'image'`. Integer in domain. */
  readonly numImagesOutput?: number;
  /**
   * Megapixel count for `unit: 'megapixel'`. String preserves fractional
   * precision (e.g. `'1.234'`); never round through JS float before reaching
   * Decimal.
   */
  readonly megapixels?: string;
  /**
   * Duration in seconds for `unit: 'second'`. String for the same
   * precision reason as megapixels (e.g. `'12.5'`, `'0.123'`).
   */
  readonly seconds?: string;
  /** Whole-number token count for `unit: 'token'`. Integer in domain. */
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
