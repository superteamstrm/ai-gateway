import { ValidationError } from '@ai-gateway/shared';
import { and, desc, eq, lte, max, sql } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import type * as schema from '../db/schema/index.js';
import { type Pricing, pricing } from '../db/schema/pricing.js';
import type { PriceUnit } from '../pricing/types.js';

export type PricingRepoDbClient = DbClient<typeof schema>;

export type PriceSource = 'auto' | 'manual';

export interface UpsertAutoRowInput {
  readonly provider: string;
  readonly model: string;
  readonly unit: PriceUnit;
  readonly unitPriceUsd: string;
  /**
   * Optional override; default `now()`. SyncFalPricingJob omits
   * this so each successful sync touches `effective_from` — that's
   * how `lastSyncAt()` knows when we last reached the fal API
   * cleanly (see `lastSyncAt` invariant below).
   */
  readonly effectiveFrom?: Date;
}

export interface PricingRepo {
  /**
   * Returns the active price rule for `(provider, model)`, applying
   * the Stage 9 side-channel read-preference (manual > auto, then
   * freshest `effective_from`).
   *
   * Query: `ORDER BY source DESC, effective_from DESC LIMIT 1`.
   * `source DESC` puts 'manual' before 'auto' alphabetically;
   * `idx_pricing_lookup` covers this directly. **The alphabetic
   * ordering is a lexicographic shortcut — see the source column
   * JSDoc in pricing.ts schema for the trap and TODO #39 for the
   * CASE-expression rewrite plan.**
   *
   * Future-dated rules (`effective_from > now()`) are ignored so
   * operator-manual rows can be future-dated (manual override
   * activates at a specific time). Auto rows from sync are always
   * stamped `now()`, so the filter is a no-op for them.
   *
   * **Returns `null` when:**
   *   - No row exists for `(provider, model)` at any source.
   *   - All rows for `(provider, model)` are future-dated.
   *
   * Caller MUST handle null — `PricingService.getPrice` interprets
   * it as "unpriced model" and triggers the negative-cache path.
   * Throwing on null would be wrong: a missing price is a normal
   * state for a brand-new model that fal added before our sync ran.
   */
  findActive(provider: string, model: string): Promise<Pricing | null>;

  /**
   * Like `findActive`, but narrowed to a single `unit`. Used for LLM chat
   * two-rate pricing, where one model carries separate `token_input` and
   * `token_output` rows — `findActive` (no unit filter, LIMIT 1) would
   * return an arbitrary one of them. Applies the same side-channel
   * read-preference (manual > auto, then freshest `effective_from`) and the
   * same future-dated filter. Returns `null` when no active row exists for
   * `(provider, model, unit)`.
   */
  findActiveByUnit(provider: string, model: string, unit: PriceUnit): Promise<Pricing | null>;

  /**
   * UPSERT an `auto`-sourced price row. Conflict target is the
   * side-channel UNIQUE `(provider, model, unit, source)` — the
   * row narrows to `source='auto'` because that's what we hard-
   * code on INSERT.
   *
   * **Manual immutability invariant (Stage 9 D1 decision I):**
   *
   *   This method ONLY ever touches `source='auto'` rows. The
   *   UPSERT's conflict target hits the auto-row's
   *   (provider, model, unit, 'auto') slot; manual rows live at
   *   a DIFFERENT slot `(provider, model, unit, 'manual')` and
   *   are never read or written by this method. If you ever
   *   extend this to accept a `source` parameter, you've broken
   *   the invariant — the manual override is supposed to be
   *   operator-owned, not programmatically writable from a sync
   *   job.
   *
   * Returns the persisted row (whether inserted or updated).
   */
  upsertAutoRow(input: UpsertAutoRowInput): Promise<Pricing>;

  /**
   * Returns all rows of the given source, ordered by
   * `(provider, model, unit)` for deterministic diff comparison
   * in SyncFalPricingJob.
   *
   * **Default usage**: `findBySource('auto')` — the sync job
   * diffs fal's response against the current auto rows to decide
   * insert/update/unchanged/removed outcomes. `findBySource('manual')`
   * is reserved for future admin UI / operator tooling.
   */
  findBySource(source: PriceSource): Promise<readonly Pricing[]>;

  /**
   * Wall-clock time of the most recent successful sync, derived as
   * `MAX(effective_from)` over `source='auto'` rows.
   *
   * **Success-only invariant (Stage 9 D1 decision C):**
   *
   *   `effective_from` is touched ONLY by `upsertAutoRow` on
   *   successful UPSERTs. SyncFalPricingJob returning `fail` MUST
   *   NOT call this method — the field stays at its last
   *   successful value. This is what enables F1 startup-catchup
   *   correctness: a worker booting up sees the LAST KNOWN GOOD
   *   sync timestamp, not "the last attempt". A failed sync run
   *   should NOT make the next worker boot skip its catchup.
   *
   * Returns `null` when the table has no auto rows yet (fresh
   * deploy, before the first sync run completed) — F1 startup
   * catchup interprets `null` the same as `> 24h ago`: run
   * synchronously now.
   */
  lastSyncAt(): Promise<Date | null>;
}

export function createPricingRepo(client: PricingRepoDbClient): PricingRepo {
  return {
    async findActive(provider, model) {
      // Read-preference per Stage 9 D1 §8.1:
      //   manual rows always win; tie-break by effective_from DESC.
      // `idx_pricing_lookup` (provider, model, source DESC,
      // effective_from DESC) covers this query directly.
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
        .orderBy(desc(pricing.source), desc(pricing.effectiveFrom))
        .limit(1);
      return rows[0] ?? null;
    },

    async findActiveByUnit(provider, model, unit) {
      // Same read-preference + future-dated filter as findActive, plus a
      // unit predicate. idx_pricing_lookup still covers the leading
      // (provider, model) columns; the unit equality is a cheap residual
      // filter on the matched rows.
      const rows = await client.db
        .select()
        .from(pricing)
        .where(
          and(
            eq(pricing.provider, provider),
            eq(pricing.model, model),
            eq(pricing.unit, unit),
            lte(pricing.effectiveFrom, sql`now()`),
          ),
        )
        .orderBy(desc(pricing.source), desc(pricing.effectiveFrom))
        .limit(1);
      return rows[0] ?? null;
    },

    async upsertAutoRow(input) {
      // Conflict target: the side-channel UNIQUE narrowed to the
      // 'auto' slot (we hard-code source='auto' on INSERT). Manual
      // rows are at a different slot and are never touched here.
      const effectiveFrom = input.effectiveFrom ?? new Date();
      const [row] = await client.db
        .insert(pricing)
        .values({
          provider: input.provider,
          model: input.model,
          unit: input.unit,
          unitPriceUsd: input.unitPriceUsd,
          source: 'auto',
          effectiveFrom,
        })
        .onConflictDoUpdate({
          target: [pricing.provider, pricing.model, pricing.unit, pricing.source],
          set: {
            unitPriceUsd: input.unitPriceUsd,
            effectiveFrom,
          },
        })
        .returning();
      if (!row) {
        throw new ValidationError('PricingRepo.upsertAutoRow: RETURNING produced no row');
      }
      return row;
    },

    async findBySource(source) {
      const rows = await client.db
        .select()
        .from(pricing)
        .where(eq(pricing.source, source))
        .orderBy(pricing.provider, pricing.model, pricing.unit);
      return rows;
    },

    async lastSyncAt() {
      const [row] = await client.db
        .select({ lastSyncAt: max(pricing.effectiveFrom) })
        .from(pricing)
        .where(eq(pricing.source, 'auto'));
      return row?.lastSyncAt ?? null;
    },
  };
}
