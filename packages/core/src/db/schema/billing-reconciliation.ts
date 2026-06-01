import { sql } from 'drizzle-orm';
import {
  date,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * Drift severity enum — declared as a real Postgres ENUM via `pgEnum`
 * (Stage 9 D1 decision B; closes half of TODO #17 for this column).
 *
 * Why pgEnum and not Drizzle's inline `text({ enum: [...] })`:
 *
 * Inline text-enum lives ONLY in TypeScript — the DB column is plain
 * TEXT NOT NULL with no CHECK constraint, so any raw SQL path
 * (manual UPDATE, copy-pasted migration, future reporting tool)
 * could write a garbage value and Postgres would accept. For a new
 * table being created from scratch in this commit, the cost of
 * using a real ENUM is zero — no backfill, no two-phase ALTER. We
 * take the integrity win.
 *
 * Adding a 5th value later requires `ALTER TYPE drift_level ADD VALUE
 * '...'` (single statement, online). Removing or renaming requires
 * a multi-step type-swap migration — same as text-enum + CHECK
 * would, so no asymmetry.
 */
export const driftLevel = pgEnum('drift_level', ['silent', 'moderate', 'significant', 'critical']);

/**
 * Per-day billing reconciliation row. One row per UTC calendar day
 * (`period_date` UNIQUE — see ARCHITECTURE.md §8.4 decision G).
 *
 * Written by `ReconcileFromManualEntryJob` via the operator CLI
 * (`pnpm reconcile:enter-manual`) — NOT a scheduled daily job (Stage 9
 * pivot: fal exposes no Usage API, TODO #40). Can be safely re-run
 * (operator correction, retry after fix) — the `upsertByPeriod` repo
 * method uses `INSERT ... ON CONFLICT (period_date) DO UPDATE` to make
 * re-runs idempotent, preserving the prior snapshot in
 * `details.history[]`.
 *
 * ## Columns
 *
 * - `period_date` (DATE, UNIQUE): UTC calendar day this row covers.
 *   `DATE` type (not TIMESTAMP) — there's no time-of-day semantic;
 *   we always reconcile a full UTC day at a time. UNIQUE is the
 *   load-bearing invariant — multiple rows for the same day would
 *   make "what was yesterday's drift" ambiguous and break dashboards.
 *
 *   **UTC INVARIANT (LOAD-BEARING — DO NOT VIOLATE)**: this column
 *   MUST ALWAYS hold a UTC calendar date. Postgres `DATE` type has
 *   no timezone — the literal '2026-05-18' could in principle be
 *   interpreted as the operator's local timezone, but in this
 *   schema it is ALWAYS UTC. Sources of truth that observe this
 *   invariant:
 *     1. `ReconcileFromManualEntryJob` (Stage 9 C7) takes the
 *        operator-supplied `YYYY-MM-DD` and builds a half-open UTC
 *        window via `nextUtcDay` — pure UTC, no local-time path.
 *     2. The ClickHouse aggregate (`StatsRepo.aggregateBillableTotals`)
 *        binds those boundaries as `DateTime64(3)`; the `ts` column
 *        is UTC, so the comparison is UTC-on-UTC.
 *     3. `docs/operator-runbook.md` (Stage 9 C6) explicit "always
 *        use UTC" warning for manual SQL inserts.
 *   A future migration or operator SQL that interprets the
 *   period_date in local timezone would silently break the
 *   reconcile invariant — TWO days of fal data would land on the
 *   same `period_date` in a non-UTC operator's view, and the row
 *   for the next day would already "exist" by the operator's
 *   reckoning when it shouldn't yet. Defense: this comment + the
 *   operator runbook. No CHECK constraint enforces it (Postgres
 *   has no way to express "string must be a UTC date string"),
 *   so this is a documentation-discipline invariant.
 *
 * - `fal_billed_usd` / `gateway_recorded_usd` (NUMERIC(14,4)): money.
 *   Precision 14, scale 4 — covers up to ~10B USD per day with
 *   ten-thousandths-of-a-cent precision. Drift computation in
 *   Decimal.js (see the `decimal.js` import in ReconcileFromManualEntryJob)
 *   never touches JS floats.
 *
 *   **Precision asymmetry vs `pricing.unit_price_usd` (intentional)**:
 *   `pricing.unit_price_usd` is NUMERIC(12,8) — 8 decimal places of
 *   sub-cent precision, needed for per-token prices like
 *   $0.00000125. These are MULTIPLIED by usage counts (e.g.
 *   1M tokens × $0.00000125 = $1.25) and the product lands in
 *   ClickHouse `request_events.cost_usd` at full precision.
 *   Reconcile aggregates those products into a daily total —
 *   sum-of-multiplications carries enough mantissa to be accurate
 *   to a fraction of a cent. NUMERIC(14,4) on the OUTPUT side
 *   matches operator-facing dashboard precision (no human reads
 *   "$1234.56781234"). Round-to-4 happens at INSERT time via
 *   Postgres's NUMERIC cast; Decimal.js arithmetic in the job
 *   preserves full precision through the aggregation, only
 *   rounded once at the SQL boundary. If the round affects more
 *   than a few cents per day at MVP scale, something is wrong
 *   elsewhere (per-row cost_usd has bugs, not this column).
 *
 * - `drift_percent` (NUMERIC(8,4), nullable): signed percent
 *   `(fal - gateway) / fal × 100`. NULLABLE because the special-case
 *   "fal=0 and gateway>0" branch (§8.4) has no meaningful percentage
 *   — drift is undefined; we classify as 'significant' via
 *   `drift_level` and leave `drift_percent` NULL for the dashboard
 *   to display "n/a" rather than a fake number.
 *
 * - `drift_level` (drift_level ENUM): the bounded classification.
 *   See §8.4 thresholds.
 *
 * - `orphan_count` (INTEGER, default 0): count of fal-billed
 *   external_ids missing from our `requests` table. Cross-referenced
 *   via `requestsRepo.findByExternalIds` per Stage 9 D1 decision E
 *   (Postgres source of truth, NOT ClickHouse). Closes #15 path —
 *   30 consecutive days of zero orphans → TODO #15 closure.
 *
 * - `details` (JSONB, default '{}'): unbounded forensic payload.
 *   Repo validates with Zod on READ (not on write — write goes
 *   through typed input), permissive `.passthrough()` for forward-
 *   compat. Today contains `{ orphans: string[] }`; future versions
 *   may add per-model breakdowns, error notes, etc.
 *
 * - `created_at`: wall-clock insertion time. Distinct from
 *   `period_date` — a job that runs at 06:30 UTC on May 19 to
 *   reconcile May 18 will have `period_date = '2026-05-18'` and
 *   `created_at = '2026-05-19T06:30:xx'`. Useful for "when did we
 *   actually compute this" vs "what day does this cover."
 *
 * ## Indexes
 *
 * `unique(period_date)` auto-creates a B-tree covering both lookup
 * patterns we have (findByPeriodDate exact match + latestN ORDER BY
 * period_date DESC). No separate index needed. JSONB GIN index on
 * `details` deferred until orphan-listing queries become a real
 * thing — at MVP scale we expect <100 rows total per year and a seq
 * scan is fine.
 */
export const billingReconciliation = pgTable(
  'billing_reconciliation',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    periodDate: date('period_date').notNull(),
    falBilledUsd: numeric('fal_billed_usd', { precision: 14, scale: 4 }).notNull(),
    gatewayRecordedUsd: numeric('gateway_recorded_usd', { precision: 14, scale: 4 }).notNull(),
    driftPercent: numeric('drift_percent', { precision: 8, scale: 4 }),
    driftLevel: driftLevel('drift_level').notNull(),
    orphanCount: integer('orphan_count').notNull().default(0),
    details: jsonb('details').notNull().default(sql`'{}'::jsonb`),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // One row per UTC day. Re-runs (manual, retry after fix) MUST
    // upsert via INSERT...ON CONFLICT (period_date) DO UPDATE.
    unique('uq_billing_reconciliation_period_date').on(table.periodDate),
  ],
);

export type BillingReconciliationRow = typeof billingReconciliation.$inferSelect;
export type NewBillingReconciliationRow = typeof billingReconciliation.$inferInsert;
