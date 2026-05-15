import { sql } from 'drizzle-orm';
import { index, numeric, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

export const pricing = pgTable(
  'pricing',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    unit: text('unit', { enum: ['image', 'megapixel', 'second', 'token'] }).notNull(),
    unitPriceUsd: numeric('unit_price_usd', { precision: 12, scale: 8 }).notNull(),
    source: text('source', { enum: ['auto', 'manual'] })
      .notNull()
      .default('auto'),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull().defaultNow(),
    notes: text('notes'),
  },
  (table) => [
    unique('uq_pricing_provider_model_effective').on(
      table.provider,
      table.model,
      table.effectiveFrom,
    ),
    index('idx_pricing_lookup').on(table.provider, table.model, sql`${table.effectiveFrom} DESC`),
  ],
);

export type Pricing = typeof pricing.$inferSelect;
export type NewPricing = typeof pricing.$inferInsert;
