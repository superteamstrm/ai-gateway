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

  it('returns null when no rule exists for (provider, model)', async () => {
    expect(await repo.findActive('fal', 'unknown-model')).toBeNull();
  });

  it('returns the latest active rule when multiple exist for the same model', async () => {
    const past = new Date('2024-01-01T00:00:00Z');
    const recent = new Date('2025-06-01T00:00:00Z');

    await db.db.insert(pricing).values([
      {
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.01',
        effectiveFrom: past,
      },
      {
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.02',
        effectiveFrom: recent,
      },
    ]);

    const active = await repo.findActive('fal', 'flux');
    expect(active).not.toBeNull();
    expect(active?.unitPriceUsd).toBe('0.02000000');
    expect(active?.effectiveFrom.toISOString()).toBe(recent.toISOString());
  });

  it('ignores rules whose effective_from is still in the future', async () => {
    const past = new Date('2024-01-01T00:00:00Z');
    const future = new Date(Date.now() + 1000 * 60 * 60 * 24 * 365); // +1 year

    await db.db.insert(pricing).values([
      {
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.01',
        effectiveFrom: past,
      },
      {
        provider: 'fal',
        model: 'flux',
        unit: 'image',
        unitPriceUsd: '0.99',
        effectiveFrom: future,
      },
    ]);

    const active = await repo.findActive('fal', 'flux');
    expect(active?.unitPriceUsd).toBe('0.01000000');
  });

  it('isolates rules across (provider, model) combinations', async () => {
    await db.db.insert(pricing).values([
      { provider: 'fal', model: 'flux', unit: 'image', unitPriceUsd: '0.01' },
      { provider: 'replicate', model: 'flux', unit: 'image', unitPriceUsd: '0.02' },
      { provider: 'fal', model: 'sd', unit: 'image', unitPriceUsd: '0.03' },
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
    });
    const active = await repo.findActive('fal', 'precise');
    expect(active?.unitPriceUsd).toBe('0.00000123');
  });
});
