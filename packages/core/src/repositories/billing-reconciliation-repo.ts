import { ValidationError } from '@ai-gateway/shared';
import { desc, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { DbClient } from '../db/client.js';
import {
  type BillingReconciliationRow,
  billingReconciliation,
} from '../db/schema/billing-reconciliation.js';
import type * as schema from '../db/schema/index.js';

export type BillingReconciliationRepoDbClient = DbClient<typeof schema>;

/**
 * Drift severity classification — mirrors the `drift_level` pgEnum.
 * Re-exported as a TypeScript type so consumers (jobs, alerting
 * code) don't have to import from the schema layer for the value
 * shape alone.
 */
export type DriftLevel = 'silent' | 'moderate' | 'significant' | 'critical';

/**
 * Zod schema for the `details` JSONB column.
 *
 * **Permissive `.passthrough()` by design.** Two reasons:
 *
 * 1. Forward-compat. A future Stage may add fields (per-model
 *    breakdown, error annotations, manual notes from operator runs).
 *    A strict schema would reject those when a NEW worker reads
 *    rows written by a NEWER worker after a rolling deploy mid-day
 *    — we don't want the reader to crash on data it doesn't
 *    understand.
 *
 * 2. Operator-friendliness. Operators may add ad-hoc notes via
 *    SQL UPDATE (see `docs/operator-runbook.md` from C6) — fields
 *    like `details.operator_note = 'manually corrected after fal
 *    support ticket #1234'`. The repo shouldn't strip those.
 *
 * The KNOWN fields are typed (orphans, notes) so downstream
 * consumers get inference. Unknown fields pass through verbatim
 * via the `.passthrough()` shape.
 */
/**
 * Per-row entry in `details.history[]` recorded on each re-run
 * (Stage 9 C7 idempotency-with-audit-trail). Schema defined
 * inline so the array shape stays narrow.
 */
const BillingReconciliationHistoryEntrySchema = z
  .object({
    fal_billed_usd: z.string(),
    gateway_recorded_usd: z.string(),
    drift_percent: z.string().nullable(),
    drift_level: z.enum(['silent', 'moderate', 'significant', 'critical']),
    entered_at: z.string(), // ISO-8601 UTC
    cli_version: z.string().optional(),
    operator_note: z.string().optional(),
  })
  .passthrough();

export const BillingReconciliationDetailsSchema = z
  .object({
    /**
     * Provenance — `'manual_cli'` for Stage 9 C7 entries.
     * When fal exposes an API (TODO #40), the automated job
     * writes `'fal_usage_api'`. Bounded enum; new sources
     * add explicit values.
     */
    source: z.enum(['manual_cli', 'fal_usage_api']).optional(),
    /** Wall-clock ISO-8601 UTC at which the entry was made. */
    entered_at: z.string().optional(),
    /** Semver from `packages/scripts/package.json` at write-time. */
    cli_version: z.string().optional(),
    /** Free-form `--note` flag from the CLI. */
    operator_note: z.string().optional(),
    /**
     * Stage 9 C7 idempotency-with-audit-trail: when an operator
     * re-runs `reconcile:enter-manual` for the same `period_date`
     * (corrected fal-billed value, additional note), the PREVIOUS
     * snapshot of `(fal_billed_usd, gateway_recorded_usd, drift_*,
     * entered_at)` is pushed onto this array BEFORE the new
     * row overwrites the parent columns. Operators can see "what
     * we used to think" alongside "what we believe now."
     */
    history: z.array(BillingReconciliationHistoryEntrySchema).optional(),
    /**
     * fal-billed `request_id` values with no matching
     * `requests.external_id` in Postgres. Stage 9 D1 designed
     * this for the orphan-detection closure path; the Stage 9
     * pivot revoked the automated orphan detection (no fal Usage
     * API). Field kept on the schema so operator manual entries
     * CAN write it if they do the cross-reference by hand.
     * Empty/missing means zero orphans.
     */
    orphans: z.array(z.string()).optional(),
    /**
     * Legacy free-form text. Predates Stage 9 C7's `operator_note`
     * field; kept for backward-compat. New writes should use
     * `operator_note` instead.
     */
    notes: z.string().optional(),
  })
  .passthrough();

export type BillingReconciliationHistoryEntry = z.infer<
  typeof BillingReconciliationHistoryEntrySchema
>;

export type BillingReconciliationDetails = z.infer<typeof BillingReconciliationDetailsSchema>;

/**
 * Caller-facing reconciliation row — Drizzle's raw select shape
 * narrowed to typed `driftLevel` + Zod-validated `details`.
 * Numeric / date columns stay as strings (Drizzle's default for
 * NUMERIC / DATE — preserves precision; never converted to JS
 * floats).
 */
export interface BillingReconciliation {
  readonly id: string;
  readonly periodDate: string; // ISO date 'YYYY-MM-DD'
  readonly falBilledUsd: string; // Decimal string
  readonly gatewayRecordedUsd: string;
  readonly driftPercent: string | null;
  readonly driftLevel: DriftLevel;
  readonly orphanCount: number;
  readonly details: BillingReconciliationDetails;
  readonly createdAt: Date;
}

/**
 * Input to `upsertByPeriod`. `periodDate` is a string in ISO
 * `YYYY-MM-DD` form (DATE column). `details` is the typed shape
 * — caller assembles it; repo serializes to JSONB.
 */
export interface UpsertBillingReconciliationInput {
  readonly periodDate: string;
  readonly falBilledUsd: string;
  readonly gatewayRecordedUsd: string;
  readonly driftPercent: string | null;
  readonly driftLevel: DriftLevel;
  readonly orphanCount: number;
  readonly details: BillingReconciliationDetails;
}

export interface BillingReconciliationRepo {
  /**
   * Idempotent upsert by `period_date`. Re-runs for the same UTC
   * day (manual operator trigger, retry after fix) overwrite the
   * existing row — `INSERT ... ON CONFLICT (period_date) DO UPDATE`.
   *
   * Side effect: `created_at` is NOT updated on conflict — the
   * column reflects when the row was FIRST written (audit value
   * for "when did we first have data for May 18"). If you need
   * "when was this row last updated" semantics, add an
   * `updated_at` column in a future migration.
   */
  upsertByPeriod(input: UpsertBillingReconciliationInput): Promise<BillingReconciliation>;

  /**
   * Exact-match lookup. `null` for "no row for this date" — distinct
   * from "row exists but empty details" (which would be a valid
   * non-null row with `details = {}`).
   */
  findByPeriodDate(periodDate: string): Promise<BillingReconciliation | null>;

  /**
   * Latest N rows by `period_date DESC`. Used by Stage 10+ stats
   * API and Stage 11 dashboards to render the last K days at a
   * glance.
   *
   * Caller MUST pass a positive integer — repo throws
   * ValidationError on bad input rather than silently capping.
   */
  latestN(n: number): Promise<readonly BillingReconciliation[]>;
}

export function createBillingReconciliationRepo(
  client: BillingReconciliationRepoDbClient,
): BillingReconciliationRepo {
  return {
    async upsertByPeriod(input) {
      // ON CONFLICT (period_date) DO UPDATE — idempotent re-runs.
      // We intentionally DO NOT include `created_at` in the
      // SET clause so it preserves the first-insert timestamp.
      const [row] = await client.db
        .insert(billingReconciliation)
        .values({
          periodDate: input.periodDate,
          falBilledUsd: input.falBilledUsd,
          gatewayRecordedUsd: input.gatewayRecordedUsd,
          driftPercent: input.driftPercent,
          driftLevel: input.driftLevel,
          orphanCount: input.orphanCount,
          details: input.details,
        })
        .onConflictDoUpdate({
          target: billingReconciliation.periodDate,
          set: {
            falBilledUsd: input.falBilledUsd,
            gatewayRecordedUsd: input.gatewayRecordedUsd,
            driftPercent: input.driftPercent,
            driftLevel: input.driftLevel,
            orphanCount: input.orphanCount,
            details: input.details,
          },
        })
        .returning();
      if (!row) {
        throw new ValidationError(
          'BillingReconciliationRepo.upsertByPeriod: RETURNING produced no row',
        );
      }
      return toBillingReconciliation(row);
    },

    async findByPeriodDate(periodDate) {
      const rows = await client.db
        .select()
        .from(billingReconciliation)
        .where(eq(billingReconciliation.periodDate, periodDate))
        .limit(1);
      return rows[0] ? toBillingReconciliation(rows[0]) : null;
    },

    async latestN(n) {
      if (!Number.isSafeInteger(n) || n < 1) {
        throw new ValidationError(
          `BillingReconciliationRepo.latestN: n must be a positive integer, got ${String(n)}`,
        );
      }
      const rows = await client.db
        .select()
        .from(billingReconciliation)
        .orderBy(desc(billingReconciliation.periodDate))
        .limit(n);
      return rows.map(toBillingReconciliation);
    },
  };
}

/**
 * Narrows Drizzle's raw row (`details: unknown`) into our typed
 * shape. Zod parses `details` permissively (`.passthrough()`) so
 * unknown fields written by a newer worker version round-trip
 * intact.
 *
 * On Zod parse failure — should be impossible since the column is
 * NOT NULL DEFAULT '{}'::jsonb and writes go through this same
 * typed shape — we throw rather than silently coerce. A typed
 * crash is a better signal than a half-empty `details` object
 * propagating to dashboards.
 */
function toBillingReconciliation(row: BillingReconciliationRow): BillingReconciliation {
  const detailsParsed = BillingReconciliationDetailsSchema.safeParse(row.details ?? {});
  if (!detailsParsed.success) {
    throw new ValidationError(
      `BillingReconciliationRepo: malformed details JSONB on row ${row.id}: ${detailsParsed.error.message}`,
    );
  }
  return {
    id: row.id,
    // Drizzle returns `date` columns as strings; preserve verbatim.
    periodDate: row.periodDate,
    falBilledUsd: row.falBilledUsd,
    gatewayRecordedUsd: row.gatewayRecordedUsd,
    driftPercent: row.driftPercent,
    driftLevel: row.driftLevel,
    orphanCount: row.orphanCount,
    details: detailsParsed.data,
    createdAt: row.createdAt,
  };
}
