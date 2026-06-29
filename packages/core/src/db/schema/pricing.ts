import { sql } from 'drizzle-orm';
import { index, numeric, pgTable, text, timestamp, unique, uuid } from 'drizzle-orm/pg-core';

/**
 * Pricing table — per-(provider, model, unit, source) price rule.
 *
 * ## Side-channel PK model (Stage 9 D1 decision A)
 *
 * The UNIQUE constraint is on `(provider, model, unit, source)` —
 * NOT on `(provider, model, effective_from)` as it was pre-Stage 9.
 * `source` distinguishes two coexisting rows:
 *
 *   - `source = 'auto'`   — last value written by the CSV import
 *                           (`SyncFalPricingFromCsvJob` /
 *                           `pnpm sync:pricing-from-csv`)
 *   - `source = 'manual'` — operator override (added via direct SQL,
 *                           see `docs/operator-runbook.md`)
 *
 * Read preference (gateway `PricingService.getPrice`):
 *
 *   ORDER BY (source = 'manual') DESC, effective_from DESC LIMIT 1
 *
 * Manual rows always win; the trail of "what's the current auto
 * price vs what the operator overrode it with" is visible in ONE
 * SELECT without a JOIN.
 *
 * ## Historical trail trade-off
 *
 * Pre-Stage 9 the UNIQUE was on `(provider, model, effective_from)`,
 * which let multiple auto rows coexist as a price history. That's
 * gone — the CSV import (`SyncFalPricingFromCsvJob`, via the repo's
 * `upsertAutoRow`) UPSERTs the auto row in place when the operator
 * imports a new price (see ARCHITECTURE.md §8.1). Historical pricing
 * is available via:
 *
 *   - `request_events.cost_usd` in ClickHouse (each request stamps
 *     its cost at time of recording)
 *   - `billing_reconciliation` daily rows (Stage 9 C2)
 *   - per-row CSV-import outcomes logged by `SyncFalPricingFromCsvJob`
 *     (`inserted` / `updated` / `unchanged` / `row_rejected`)
 *
 * Per-row pricing-version archaeology is intentionally NOT
 * preserved — the simpler invariant (one auto + at most one manual)
 * beats the more elaborate one (N historical auto rows).
 *
 * ## PK is `id` (surrogate), NOT the composite key
 *
 * The semantic invariant (one row per (provider, model, unit,
 * source) tuple) is enforced by the UNIQUE constraint, not by the
 * PK. Keeping `id` as PK:
 *
 *   1. Smaller migration diff from pre-Stage 9 (no PK column drop,
 *      no FK cascade impact).
 *   2. Drizzle's $inferSelect surfaces a convenient `id` field on
 *      callers; composite PKs in Drizzle require row-tuple syntax
 *      that's noisier at call sites.
 *   3. UPSERT via `ON CONFLICT (provider, model, unit, source) DO
 *      UPDATE` uses the UNIQUE constraint as the conflict target;
 *      either PK shape would work.
 *
 * If a future requirement needs the composite PK explicitly
 * (e.g. FK from another table that needs to reference one rule by
 * its semantic key, not by its surrogate id), it's a small follow-up
 * migration. Today no such consumer exists.
 */
export const pricing = pgTable(
  'pricing',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    unit: text('unit', {
      enum: ['image', 'megapixel', 'second', 'token', 'token_input', 'token_output'],
    }).notNull(),
    unitPriceUsd: numeric('unit_price_usd', { precision: 12, scale: 8 }).notNull(),
    /**
     * Source of the price rule.
     *
     * **⚠ LEXICOGRAPHIC DEPENDENCY (do not add values without
     * re-reading `idx_pricing_lookup` + `findActive` together):**
     *
     * The `findActive` query orders `ORDER BY source DESC,
     * effective_from DESC LIMIT 1`. Postgres compares text values
     * lexicographically, so `'manual' DESC` → `'manual' > 'auto'`
     * → manual rows come first. The whole side-channel
     * read-preference relies on this alphabetic ordering.
     *
     * Adding a THIRD value would silently invert priority depending
     * on where it lands in the alphabet:
     *   - `'imported'` → `'manual' > 'imported' > 'auto'` (manual
     *      still wins, imported is between — but is that what you
     *      want?)
     *   - `'overlay'` → `'overlay' > 'manual' > 'auto'` (overlay
     *      now wins over manual — operator overrides silently
     *      stop taking effect)
     *   - `'system'`  → `'system' > 'manual' > 'auto'` (same
     *      problem — system wins over manual)
     *
     * If a third source is genuinely needed, the right move is to
     * rewrite the index ON expression and the findActive ORDER BY
     * to use an explicit CASE: `ORDER BY CASE source WHEN 'manual'
     * THEN 0 WHEN 'auto' THEN 1 ELSE 2 END ASC` (tracked in
     * TODO #39). The lexicographic shortcut is a Stage-9
     * pragmatism, not a robust invariant.
     */
    source: text('source', { enum: ['auto', 'manual'] })
      .notNull()
      .default('auto'),
    effectiveFrom: timestamp('effective_from', { withTimezone: true }).notNull().defaultNow(),
    notes: text('notes'),
  },
  (table) => [
    // Side-channel uniqueness — Stage 9 D1 decision A.
    unique('uq_pricing_side_channel').on(table.provider, table.model, table.unit, table.source),
    // Index for `PricingService.getPrice`'s read-preference query.
    // `source DESC` puts 'manual' before 'auto' alphabetically.
    // `effective_from DESC` keeps the "freshest update wins" tie-
    // break (irrelevant given the UNIQUE constraint above, but
    // doesn't cost anything and matches the ORDER BY exactly).
    index('idx_pricing_lookup').on(
      table.provider,
      table.model,
      sql`${table.source} DESC`,
      sql`${table.effectiveFrom} DESC`,
    ),
  ],
);

export type Pricing = typeof pricing.$inferSelect;
export type NewPricing = typeof pricing.$inferInsert;
