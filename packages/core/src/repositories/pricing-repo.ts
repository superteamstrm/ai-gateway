import { and, desc, eq, lte, sql } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import type * as schema from '../db/schema/index.js';
import { type Pricing, pricing } from '../db/schema/pricing.js';

export type PricingRepoDbClient = DbClient<typeof schema>;

export interface PricingRepo {
  /**
   * Returns the active price rule for (provider, model) — the row with the
   * latest `effective_from <= now()`, or null if no rule applies yet.
   *
   * Future-dated rules (effective_from > now()) are intentionally ignored so
   * scheduled price changes can be inserted in advance without taking effect.
   */
  findActive(provider: string, model: string): Promise<Pricing | null>;
}

export function createPricingRepo(client: PricingRepoDbClient): PricingRepo {
  return {
    async findActive(provider, model) {
      const rows = await client.db
        .select()
        .from(pricing)
        .where(
          and(
            eq(pricing.provider, provider),
            eq(pricing.model, model),
            lte(pricing.effectiveFrom, sql`now()`),
          ),
        )
        .orderBy(desc(pricing.effectiveFrom))
        .limit(1);
      return rows[0] ?? null;
    },
  };
}
