import { ValidationError as _ValidationError } from '@ai-gateway/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { pricing } from '../db/schema/pricing.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import { type PricingRepo, createPricingRepo } from './pricing-repo.js';

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;

describe.skipIf(!POSTGRES_TEST_URL)('PricingRepo (integration)', () => {
  let db: TestDbClient;
  let repo: PricingRepo;

  beforeAll(() => {
    db = connectTestDb();
    repo = createPricingRepo(db);
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await truncateAllTables(db);
  });

  describe('findActive — read-preference (Stage 9 side-channel)', () => {
    it('returns null when no rule exists for (provider, model)', async () => {
      expect(await repo.findActive('fal', 'unknown-model')).toBeNull();
    });

    it('prefers manual over auto for the same (provider, model, unit)', async () => {
      // Both rows coexist — UNIQUE is on the 4-tuple. Read-preference
      // ORDER BY source DESC puts manual first.
      await db.db.insert(pricing).values([
        {
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.01',
          source: 'auto',
        },
        {
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.99',
          source: 'manual',
          notes: 'operator override after pricing dispute',
        },
      ]);

      const active = await repo.findActive('fal', 'flux');
      expect(active?.unitPriceUsd).toBe('0.99000000');
      expect(active?.source).toBe('manual');
    });

    it('falls back to auto when no manual override exists', async () => {
      await db.db.insert(pricing).values({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.02',
        source: 'auto',
      });
      const active = await repo.findActive('fal', 'flux');
      expect(active?.unitPriceUsd).toBe('0.02000000');
      expect(active?.source).toBe('auto');
    });

    it('ignores future-dated rules (manual OR auto)', async () => {
      const future = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000);
      await db.db.insert(pricing).values([
        // Active auto row.
        {
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.01',
          source: 'auto',
        },
        // Future-dated manual override (scheduled). Same (provider,
        // model, unit, 'manual') so doesn't conflict with auto row.
        {
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.99',
          source: 'manual',
          effectiveFrom: future,
        },
      ]);
      // findActive must skip the future-dated manual override and
      // return the current auto row.
      const active = await repo.findActive('fal', 'flux');
      expect(active?.unitPriceUsd).toBe('0.01000000');
      expect(active?.source).toBe('auto');
    });

    it('isolates rules across (provider, model) combinations', async () => {
      await db.db.insert(pricing).values([
        { provider: 'fal', model: 'flux', unit: 'image', unitPriceUsd: '0.01', source: 'auto' },
        {
          provider: 'replicate',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.02',
          source: 'auto',
        },
        { provider: 'fal', model: 'sd', unit: 'image', unitPriceUsd: '0.03', source: 'auto' },
      ]);
      expect((await repo.findActive('fal', 'flux'))?.unitPriceUsd).toBe('0.01000000');
      expect((await repo.findActive('replicate', 'flux'))?.unitPriceUsd).toBe('0.02000000');
      expect((await repo.findActive('fal', 'sd'))?.unitPriceUsd).toBe('0.03000000');
      expect(await repo.findActive('replicate', 'sd')).toBeNull();
    });

    it('persists numeric(12,8) precision through round-trip', async () => {
      await db.db.insert(pricing).values({
        provider: 'fal',
        model: 'precise',
        unit: 'token',
        unitPriceUsd: '0.00000123', // 8 decimal places
        source: 'auto',
      });
      const active = await repo.findActive('fal', 'precise');
      expect(active?.unitPriceUsd).toBe('0.00000123');
    });
  });

  describe('findActiveByUnit — per-unit lookup (LLM chat two-rate)', () => {
    it('returns the row matching the requested unit, not an arbitrary one', async () => {
      // A chat model carries two rows under the same (provider, model).
      // findActive (unit-blind, LIMIT 1) would return whichever sorts first;
      // findActiveByUnit must pick the exact unit asked for.
      await db.db.insert(pricing).values([
        {
          provider: 'google',
          model: 'gemini-3-flash',
          unit: 'token_input',
          unitPriceUsd: '0.0000003',
          source: 'auto',
        },
        {
          provider: 'google',
          model: 'gemini-3-flash',
          unit: 'token_output',
          unitPriceUsd: '0.0000025',
          source: 'auto',
        },
      ]);

      const input = await repo.findActiveByUnit('google', 'gemini-3-flash', 'token_input');
      const output = await repo.findActiveByUnit('google', 'gemini-3-flash', 'token_output');
      expect(input?.unit).toBe('token_input');
      expect(input?.unitPriceUsd).toBe('0.00000030');
      expect(output?.unit).toBe('token_output');
      expect(output?.unitPriceUsd).toBe('0.00000250');
    });

    it('returns null when the unit has no row', async () => {
      await db.db.insert(pricing).values({
        provider: 'google',
        model: 'gemini-3-flash',
        unit: 'token_input',
        unitPriceUsd: '0.0000003',
        source: 'auto',
      });
      expect(await repo.findActiveByUnit('google', 'gemini-3-flash', 'token_output')).toBeNull();
    });

    it('applies the manual > auto read-preference per unit', async () => {
      await db.db.insert(pricing).values([
        {
          provider: 'google',
          model: 'gemini-3-flash',
          unit: 'token_output',
          unitPriceUsd: '0.0000025',
          source: 'auto',
        },
        {
          provider: 'google',
          model: 'gemini-3-flash',
          unit: 'token_output',
          unitPriceUsd: '0.0000030',
          source: 'manual',
        },
      ]);
      const active = await repo.findActiveByUnit('google', 'gemini-3-flash', 'token_output');
      expect(active?.source).toBe('manual');
      expect(active?.unitPriceUsd).toBe('0.00000300');
    });
  });

  describe('upsertAutoRow — UPSERT semantics + manual immutability', () => {
    it('inserts when no auto row exists', async () => {
      const row = await repo.upsertAutoRow({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.01',
      });
      expect(row.source).toBe('auto');
      expect(row.unitPriceUsd).toBe('0.01000000');
      // effectiveFrom default = now()
      expect(row.effectiveFrom).toBeInstanceOf(Date);
      expect(Math.abs(row.effectiveFrom.getTime() - Date.now())).toBeLessThan(2000);
    });

    it('updates existing auto row in place (price change scenario)', async () => {
      const first = await repo.upsertAutoRow({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.01',
      });
      // Yield so the second effectiveFrom is strictly later.
      await new Promise((r) => setTimeout(r, 10));
      const second = await repo.upsertAutoRow({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.02',
      });
      expect(second.id).toBe(first.id); // overwrite in place, NOT new row
      expect(second.unitPriceUsd).toBe('0.02000000');
      expect(second.effectiveFrom.getTime()).toBeGreaterThan(first.effectiveFrom.getTime());
    });

    it('manual row coexists and is NEVER touched by upsertAutoRow (immutability invariant)', async () => {
      // Operator added a manual override.
      await db.db.insert(pricing).values({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.99',
        source: 'manual',
        notes: 'operator pricing dispute resolution',
      });
      // Sync job upserts the auto row (different price from manual).
      await repo.upsertAutoRow({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.01',
      });
      // Both rows must exist.
      const allRows = await db.db.select().from(pricing);
      expect(allRows).toHaveLength(2);
      // Manual row unchanged.
      const manual = allRows.find((r) => r.source === 'manual');
      expect(manual?.unitPriceUsd).toBe('0.99000000');
      expect(manual?.notes).toBe('operator pricing dispute resolution');
      // Auto row at its expected value.
      const auto = allRows.find((r) => r.source === 'auto');
      expect(auto?.unitPriceUsd).toBe('0.01000000');
    });

    it('accepts custom effectiveFrom override', async () => {
      const customDate = new Date('2026-03-15T12:00:00Z');
      const row = await repo.upsertAutoRow({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.01',
        effectiveFrom: customDate,
      });
      expect(row.effectiveFrom.toISOString()).toBe(customDate.toISOString());
    });
  });

  describe('side-channel UNIQUE — DB-level integrity', () => {
    it('rejects raw INSERT duplicating (provider, model, unit, source=auto)', async () => {
      // The repo upserts; bypass with raw insert to pin the
      // DB-level constraint. A future repo method that calls
      // plain insert would be caught here.
      await db.db.insert(pricing).values({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.01',
        source: 'auto',
      });
      await expect(
        db.db.insert(pricing).values({
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.02',
          source: 'auto',
        }),
      ).rejects.toThrow(/uq_pricing_side_channel|duplicate|violates/i);
    });

    it('rejects raw INSERT duplicating (provider, model, unit, source=manual)', async () => {
      // Manual rows also subject to the UNIQUE — operator can't
      // accidentally double-write a manual override via raw SQL.
      await db.db.insert(pricing).values({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.50',
        source: 'manual',
      });
      await expect(
        db.db.insert(pricing).values({
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.60',
          source: 'manual',
        }),
      ).rejects.toThrow(/uq_pricing_side_channel|duplicate|violates/i);
    });

    it('allows manual + auto for the same (provider, model, unit) — that IS the design', async () => {
      // The whole point of side-channel: TWO rows for the same
      // (provider, model, unit), distinguished by source.
      await expect(
        db.db.insert(pricing).values([
          {
            provider: 'fal',
            model: 'flux',
            unit: 'image',
            unitPriceUsd: '0.01',
            source: 'auto',
          },
          {
            provider: 'fal',
            model: 'flux',
            unit: 'image',
            unitPriceUsd: '0.99',
            source: 'manual',
          },
        ]),
      ).resolves.toBeDefined();
    });
  });

  describe('findBySource', () => {
    it('returns rows of the given source, ordered (provider, model, unit)', async () => {
      await db.db.insert(pricing).values([
        { provider: 'fal', model: 'sd', unit: 'image', unitPriceUsd: '0.03', source: 'auto' },
        { provider: 'fal', model: 'flux', unit: 'image', unitPriceUsd: '0.01', source: 'auto' },
        {
          provider: 'fal',
          model: 'flux',
          unit: 'megapixel',
          unitPriceUsd: '0.005',
          source: 'auto',
        },
        { provider: 'fal', model: 'flux', unit: 'image', unitPriceUsd: '0.99', source: 'manual' },
      ]);
      const autoRows = await repo.findBySource('auto');
      expect(autoRows).toHaveLength(3);
      expect(autoRows.map((r) => `${r.model}/${r.unit}`)).toEqual([
        'flux/image',
        'flux/megapixel',
        'sd/image',
      ]);
      const manualRows = await repo.findBySource('manual');
      expect(manualRows).toHaveLength(1);
      expect(manualRows[0]?.unitPriceUsd).toBe('0.99000000');
    });

    it('returns empty array when no rows of that source exist', async () => {
      await db.db.insert(pricing).values({
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.01',
        source: 'auto',
      });
      const manualRows = await repo.findBySource('manual');
      expect(manualRows).toEqual([]);
    });
  });

  describe('lastSyncAt — F1 startup-catchup correctness', () => {
    it('returns null when no auto rows exist (fresh deploy path)', async () => {
      expect(await repo.lastSyncAt()).toBeNull();
    });

    it('returns max(effective_from) over auto rows', async () => {
      const earlier = new Date('2026-05-15T06:00:00Z');
      const later = new Date('2026-05-18T06:00:00Z');
      await db.db.insert(pricing).values([
        {
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.01',
          source: 'auto',
          effectiveFrom: earlier,
        },
        {
          provider: 'fal',
          model: 'sd',
          unit: 'image',
          unitPriceUsd: '0.02',
          source: 'auto',
          effectiveFrom: later,
        },
      ]);
      const ts = await repo.lastSyncAt();
      expect(ts?.toISOString()).toBe(later.toISOString());
    });

    it('IGNORES manual rows when computing last sync (success-only invariant)', async () => {
      // Critical: a manual row's effective_from must NOT show up
      // as "last sync time" — that would falsely tell F1 catchup
      // "we synced recently" and skip the actual sync.
      const autoEarly = new Date('2026-05-15T06:00:00Z');
      const manualLate = new Date('2026-05-19T12:00:00Z');
      await db.db.insert(pricing).values([
        {
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.01',
          source: 'auto',
          effectiveFrom: autoEarly,
        },
        {
          provider: 'fal',
          model: 'flux',
          unit: 'image',
          unitPriceUsd: '0.99',
          source: 'manual',
          effectiveFrom: manualLate,
        },
      ]);
      const ts = await repo.lastSyncAt();
      // Must return the auto value, NOT the manual one.
      expect(ts?.toISOString()).toBe(autoEarly.toISOString());
    });
  });
});

// Silence unused-import warning — kept for future test additions that
// need to assert thrown ValidationError shape.
void _ValidationError;
