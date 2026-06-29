import { z } from 'zod';

export const PriceUnit = z.enum([
  'image',
  'megapixel',
  'second',
  // Single flat per-token rate (legacy/simple). LLM chat uses the two
  // split units below — input and output tokens bill at DIFFERENT rates
  // (output is typically several× input), so a single 'token' rate can't
  // express chat economics. A chat model carries TWO pricing rows:
  // (provider, model, 'token_input', rate_in) and (..., 'token_output', rate_out).
  'token',
  'token_input',
  'token_output',
]);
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
  /** Prompt/input token count for `unit: 'token_input'` (LLM chat). Integer. */
  readonly inputTokens?: number;
  /** Completion/output token count for `unit: 'token_output'` (LLM chat). Integer. */
  readonly outputTokens?: number;
}

/**
 * Two-rate pricing for an LLM chat model: the active `token_input` and
 * `token_output` price rules resolved together. Both must exist for the
 * model to be priced — a half-priced model (only input or only output)
 * is treated as unpriced, since a partial cost would understate spend.
 */
export interface ChatPricing {
  readonly inputRate: PriceEntry;
  readonly outputRate: PriceEntry;
}

/** Token usage from an LLM chat response, fed to `calculateChatCost`. */
export interface ChatUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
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
