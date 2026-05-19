import { ValidationError } from '@ai-gateway/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { billingReconciliation } from '../db/schema/billing-reconciliation.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import {
  type BillingReconciliationRepo,
  createBillingReconciliationRepo,
} from './billing-reconciliation-repo.js';

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;

describe.skipIf(!POSTGRES_TEST_URL)('BillingReconciliationRepo (integration)', () => {
  let db: TestDbClient;
  let repo: BillingReconciliationRepo;

  beforeAll(() => {
    db = connectTestDb();
    repo = createBillingReconciliationRepo(db);
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  const baseInput = () => ({
    falBilledUsd: '100.0000',
    gatewayRecordedUsd: '99.5000',
    driftPercent: '0.5000',
    driftLevel: 'silent' as const,
    orphanCount: 0,
    details: {},
  });

  describe('upsertByPeriod', () => {
    it('inserts when period_date does not exist', async () => {
      const row = await repo.upsertByPeriod({
        periodDate: '2026-05-18',
        ...baseInput(),
      });
      expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row.periodDate).toBe('2026-05-18');
      expect(row.falBilledUsd).toBe('100.0000');
      expect(row.driftLevel).toBe('silent');
      expect(row.orphanCount).toBe(0);
      expect(row.details).toEqual({});
      expect(row.createdAt).toBeInstanceOf(Date);
    });

    it('updates when period_date already exists (idempotent re-run)', async () => {
      // First run — initial values.
      const first = await repo.upsertByPeriod({
        periodDate: '2026-05-18',
        ...baseInput(),
      });
      const firstCreatedAt = first.createdAt;

      // Second run — different drift, different details, different
      // orphan count. Should overwrite the row in-place.
      await new Promise((r) => setTimeout(r, 10)); // ensure clock advance
      const updated = await repo.upsertByPeriod({
        periodDate: '2026-05-18',
        falBilledUsd: '200.0000',
        gatewayRecordedUsd: '180.0000',
        driftPercent: '10.0000',
        driftLevel: 'significant',
        orphanCount: 3,
        details: { orphans: ['fal-1', 'fal-2', 'fal-3'] },
      });

      expect(updated.id).toBe(first.id); // same row
      expect(updated.falBilledUsd).toBe('200.0000');
      expect(updated.driftLevel).toBe('significant');
      expect(updated.orphanCount).toBe(3);
      expect(updated.details).toEqual({ orphans: ['fal-1', 'fal-2', 'fal-3'] });
      // created_at preserved (audit value for first-write).
      expect(updated.createdAt.getTime()).toBe(firstCreatedAt.getTime());
    });

    it('period_date UNIQUE rejects raw INSERT bypass (DB-level integrity)', async () => {
      // The repo always upserts; this test goes around the repo to
      // pin the DB-level constraint. If anyone adds a future repo
      // method that calls plain INSERT, the UNIQUE constraint is
      // what catches the duplicate.
      await repo.upsertByPeriod({ periodDate: '2026-05-18', ...baseInput() });
      await expect(
        db.db.insert(billingReconciliation).values({
          periodDate: '2026-05-18',
          falBilledUsd: '50.0000',
          gatewayRecordedUsd: '50.0000',
          driftPercent: '0.0000',
          driftLevel: 'silent',
          orphanCount: 0,
          details: {},
        }),
      ).rejects.toThrow(/uq_billing_reconciliation_period_date|duplicate|violates/i);
    });

    it('drift_level pgEnum rejects values outside the bounded set', async () => {
      // pgEnum-vs-text-enum pin per Stage 9 D1 decision B. A raw
      // SQL INSERT with a bogus drift_level value must fail at the
      // DB layer, not silently land.
      await expect(
        db.db.execute(
          `INSERT INTO billing_reconciliation
            (period_date, fal_billed_usd, gateway_recorded_usd, drift_percent, drift_level, orphan_count, details)
            VALUES ('2026-05-18', 100, 100, 0, 'unknown_level', 0, '{}'::jsonb)` as never,
        ),
      ).rejects.toThrow(/invalid input|drift_level|enum/i);
    });

    it('drift_percent accepts NULL (special-case fal=0+gateway>0)', async () => {
      const row = await repo.upsertByPeriod({
        periodDate: '2026-05-18',
        falBilledUsd: '0.0000',
        gatewayRecordedUsd: '5.0000',
        driftPercent: null,
        driftLevel: 'significant',
        orphanCount: 0,
        details: { notes: 'fal returned zero billing, gateway recorded charges' },
      });
      expect(row.driftPercent).toBeNull();
      expect(row.driftLevel).toBe('significant');
    });
  });

  describe('findByPeriodDate', () => {
    it('returns the row when period exists', async () => {
      await repo.upsertByPeriod({ periodDate: '2026-05-18', ...baseInput() });
      const found = await repo.findByPeriodDate('2026-05-18');
      expect(found?.periodDate).toBe('2026-05-18');
      expect(found?.falBilledUsd).toBe('100.0000');
    });

    it('returns null for unknown period', async () => {
      const found = await repo.findByPeriodDate('2026-01-01');
      expect(found).toBeNull();
    });
  });

  describe('latestN', () => {
    it('returns N rows ordered by period_date DESC', async () => {
      await repo.upsertByPeriod({ periodDate: '2026-05-15', ...baseInput() });
      await repo.upsertByPeriod({ periodDate: '2026-05-17', ...baseInput() });
      await repo.upsertByPeriod({ periodDate: '2026-05-16', ...baseInput() });
      const rows = await repo.latestN(2);
      expect(rows.map((r) => r.periodDate)).toEqual(['2026-05-17', '2026-05-16']);
    });

    it('returns fewer rows when fewer exist', async () => {
      await repo.upsertByPeriod({ periodDate: '2026-05-18', ...baseInput() });
      const rows = await repo.latestN(10);
      expect(rows).toHaveLength(1);
    });

    it.each([0, -1, 1.5, Number.NaN])('rejects n=%s with ValidationError', async (n) => {
      await expect(repo.latestN(n)).rejects.toThrow(ValidationError);
    });
  });

  describe('details JSONB — Zod permissive passthrough', () => {
    it('round-trips known fields (orphans + notes) unchanged', async () => {
      const inserted = await repo.upsertByPeriod({
        periodDate: '2026-05-18',
        ...baseInput(),
        details: {
          orphans: ['fal-uuid-1', 'fal-uuid-2'],
          notes: 'operator: manual reconcile after support ticket',
        },
      });
      expect(inserted.details).toEqual({
        orphans: ['fal-uuid-1', 'fal-uuid-2'],
        notes: 'operator: manual reconcile after support ticket',
      });
    });

    it('round-trips UNKNOWN fields via .passthrough() (forward-compat for newer worker versions)', async () => {
      // Pin per repo JSDoc: a newer worker version may write fields
      // we don't know about. The reader MUST NOT strip them; that
      // would silently lose data during rolling deploys.
      //
      // Insert via raw SQL (the typed input doesn't have these
      // fields), then read back via the repo.
      await db.db.insert(billingReconciliation).values({
        periodDate: '2026-05-18',
        falBilledUsd: '100.0000',
        gatewayRecordedUsd: '100.0000',
        driftPercent: '0.0000',
        driftLevel: 'silent',
        orphanCount: 0,
        details: {
          orphans: ['fal-1'],
          futureFieldThatDoesntExistYet: { nested: 'value', n: 42 },
          anotherUnknownField: ['array', 'of', 'strings'],
        },
      });

      const row = await repo.findByPeriodDate('2026-05-18');
      expect(row?.details).toEqual({
        orphans: ['fal-1'],
        futureFieldThatDoesntExistYet: { nested: 'value', n: 42 },
        anotherUnknownField: ['array', 'of', 'strings'],
      });
    });

    it('reads default empty details ({}) when nothing was supplied', async () => {
      // Default '{}'::jsonb on the column itself — bypass via raw
      // SQL (not passing details key at all).
      await db.db.execute(
        `INSERT INTO billing_reconciliation
          (period_date, fal_billed_usd, gateway_recorded_usd, drift_percent, drift_level, orphan_count)
          VALUES ('2026-05-18', 0, 0, 0, 'silent', 0)` as never,
      );
      const row = await repo.findByPeriodDate('2026-05-18');
      expect(row?.details).toEqual({});
    });
  });

  describe('isolation pin', () => {
    it('different period_dates coexist with their own rows', async () => {
      await repo.upsertByPeriod({ periodDate: '2026-05-17', ...baseInput() });
      await repo.upsertByPeriod({ periodDate: '2026-05-18', ...baseInput() });
      const rows = await db.db.select().from(billingReconciliation);
      expect(rows).toHaveLength(2);
      // Defensive: ensure period_date UNIQUE per-day didn't fold
      // distinct days into one.
      const day17 = await repo.findByPeriodDate('2026-05-17');
      const day18 = await repo.findByPeriodDate('2026-05-18');
      expect(day17?.id).not.toBe(day18?.id);
      // Cleanup pin for the test setup itself.
      expect(
        await db.db
          .select()
          .from(billingReconciliation)
          .where(eq(billingReconciliation.periodDate, '2026-05-17')),
      ).toHaveLength(1);
    });
  });
});
