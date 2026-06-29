import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pricing } from '../db/schema/pricing.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import { createPricingRepo } from '../repositories/pricing-repo.js';
import { SyncFalPricingFromCsvJob } from './sync-fal-pricing-from-csv-job.js';

/**
 * Integration tests for the CSV-import job — real Postgres, real
 * `pricing` table writes, real temp-file CSV fixtures.
 *
 * What's mocked: nothing functional. Metrics is a vi.fn spy for
 * label-assertion only.
 */

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;

describe.skipIf(!POSTGRES_TEST_URL)('SyncFalPricingFromCsvJob (integration)', () => {
  let db: TestDbClient;
  let tmpDir: string;
  let job: SyncFalPricingFromCsvJob;
  let metrics: { inc: ReturnType<typeof vi.fn>; observe: ReturnType<typeof vi.fn> };

  beforeAll(async () => {
    db = connectTestDb();
    tmpDir = await mkdtemp(join(tmpdir(), 'csv-pricing-test-'));
  });

  afterAll(async () => {
    await db.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    metrics = { inc: vi.fn(), observe: vi.fn() };
    job = new SyncFalPricingFromCsvJob({
      pricingRepo: createPricingRepo(db),
      metrics,
    });
  });

  /** Helper: write `text` to a temp file in tmpDir, return path. */
  async function csv(name: string, text: string): Promise<string> {
    const path = join(tmpDir, name);
    await writeFile(path, text, 'utf8');
    return path;
  }

  describe('file-level failures (status=fail)', () => {
    it('non-existent file → status=fail reason=file_io_error', async () => {
      const result = await job.run(join(tmpDir, 'does-not-exist.csv'));
      expect(result.status).toBe('fail');
      expect(result.details.fileError).toMatch(/read failed|ENOENT/);
    });

    it('header missing required column → status=fail reason=csv_header_invalid', async () => {
      const path = await csv('bad-header.csv', 'provider,model,unit\nfal,fal-ai/flux/dev,image\n');
      const result = await job.run(path);
      expect(result.status).toBe('fail');
      expect(result.details.fileError).toMatch(/missing: unit_price_usd/);
    });
  });

  describe('empty/skip path', () => {
    it('header-only CSV → status=skipped, no DB writes', async () => {
      const path = await csv('header-only.csv', 'provider,model,unit,unit_price_usd\n');
      const result = await job.run(path);
      expect(result.status).toBe('skipped');
      expect(result.details.counts).toEqual({
        inserted: 0,
        updated: 0,
        unchanged: 0,
        row_rejected: 0,
      });
      const rows = await db.db.select().from(pricing);
      expect(rows).toEqual([]);
    });
  });

  describe('happy path — all rows valid', () => {
    it('3 fresh rows → status=success, all inserted, all in DB', async () => {
      const path = await csv(
        'fresh.csv',
        [
          'provider,model,unit,unit_price_usd',
          'fal,fal-ai/flux/dev,image,0.025',
          'fal,fal-ai/flux/schnell,image,0.003',
          'fal,fal-ai/whisper,second,0.0001',
        ]
          .join('\n')
          .concat('\n'),
      );
      const result = await job.run(path);
      expect(result.status).toBe('success');
      expect(result.details.counts).toMatchObject({
        inserted: 3,
        updated: 0,
        unchanged: 0,
        row_rejected: 0,
      });
      const rows = await db.db.select().from(pricing);
      expect(rows).toHaveLength(3);
      expect(rows.every((r) => r.source === 'auto')).toBe(true);
    });

    it('BOM-prefixed CSV parsed cleanly (Excel export simulation)', async () => {
      const bom = '﻿';
      const path = await csv(
        'bom.csv',
        `${bom}provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\n`,
      );
      const result = await job.run(path);
      expect(result.status).toBe('success');
      expect(result.details.counts.inserted).toBe(1);
    });

    it('updates existing auto row when price differs (price change scenario)', async () => {
      // Pre-seed with auto price = 0.01.
      await createPricingRepo(db).upsertAutoRow({
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        unit: 'image',
        unitPriceUsd: '0.01',
      });
      // CSV has new price = 0.025.
      const path = await csv(
        'update.csv',
        'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\n',
      );
      const result = await job.run(path);
      expect(result.status).toBe('success');
      expect(result.details.counts).toMatchObject({
        inserted: 0,
        updated: 1,
        unchanged: 0,
        row_rejected: 0,
      });
      const rows = await db.db.select().from(pricing);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.unitPriceUsd).toBe('0.02500000');
    });

    it('marks unchanged when CSV price matches existing (Decimal-equality, not string)', async () => {
      // Pre-seed with '0.025' — DB normalizes to '0.02500000'.
      await createPricingRepo(db).upsertAutoRow({
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        unit: 'image',
        unitPriceUsd: '0.025',
      });
      const path = await csv(
        'unchanged.csv',
        'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\n',
      );
      const result = await job.run(path);
      expect(result.status).toBe('success');
      expect(result.details.counts).toMatchObject({
        unchanged: 1,
        updated: 0,
        inserted: 0,
      });
    });

    it('manual row coexists — auto row inserted alongside, manual NEVER touched', async () => {
      // Operator added a manual override.
      await db.db.insert(pricing).values({
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        unit: 'image',
        unitPriceUsd: '0.99',
        source: 'manual',
        notes: 'operator pricing dispute',
      });
      // CSV import adds the auto row at the standard fal price.
      const path = await csv(
        'with-manual.csv',
        'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\n',
      );
      const result = await job.run(path);
      expect(result.status).toBe('success');
      // BOTH rows exist now.
      const rows = await db.db.select().from(pricing);
      expect(rows).toHaveLength(2);
      const manual = rows.find((r) => r.source === 'manual');
      expect(manual?.unitPriceUsd).toBe('0.99000000');
      expect(manual?.notes).toBe('operator pricing dispute');
      const auto = rows.find((r) => r.source === 'auto');
      expect(auto?.unitPriceUsd).toBe('0.02500000');
    });
  });

  describe('partial reject (status=partial)', () => {
    it('mix of valid + invalid rows → status=partial, valid rows persisted', async () => {
      const path = await csv(
        'partial.csv',
        [
          'provider,model,unit,unit_price_usd',
          'fal,fal-ai/flux/dev,image,0.025', // valid
          'replicate,foo,image,0.01', // invalid: provider != 'fal'
          'fal,fal-ai/sd,image,not-a-number', // invalid: price unparseable
          'fal,fal-ai/whisper,second,0.0001', // valid
        ]
          .join('\n')
          .concat('\n'),
      );
      const result = await job.run(path);
      expect(result.status).toBe('partial');
      expect(result.details.counts).toMatchObject({
        inserted: 2,
        row_rejected: 2,
      });
      // Valid rows IN DB.
      const rows = await db.db.select().from(pricing);
      expect(rows).toHaveLength(2);
      // Rejected rows have errorReason populated.
      const rejected = result.details.rows.filter((r) => r.outcome === 'row_rejected');
      expect(rejected).toHaveLength(2);
      expect(rejected[0]?.errorReason).toBeDefined();
      expect(rejected[0]?.lineNumber).toBeGreaterThan(1); // header is line 1
    });

    it('accepts google chat rows (provider=google, token_input/token_output)', async () => {
      // Regression: the CSV row schema must accept the chat provider + the
      // two-rate token units, not just fal. (These were rejected before the
      // schema widened from z.literal("fal") + a hardcoded 4-unit enum.)
      const path = await csv(
        'gemini.csv',
        [
          'provider,model,unit,unit_price_usd',
          'google,gemini-3.5-flash,token_input,0.0000015',
          'google,gemini-3.5-flash,token_output,0.000009',
        ]
          .join('\n')
          .concat('\n'),
      );
      const result = await job.run(path);
      expect(result.status).toBe('success');
      expect(result.details.counts).toMatchObject({ inserted: 2, row_rejected: 0 });
      const rows = await db.db.select().from(pricing).orderBy(pricing.unit);
      expect(rows.map((r) => [r.provider, r.model, r.unit, r.unitPriceUsd])).toEqual([
        ['google', 'gemini-3.5-flash', 'token_input', '0.00000150'],
        ['google', 'gemini-3.5-flash', 'token_output', '0.00000900'],
      ]);
    });

    it('rejects rows with > 8 decimal places (NUMERIC(12,8) precision constraint)', async () => {
      const path = await csv(
        'precision.csv',
        [
          'provider,model,unit,unit_price_usd',
          'fal,fal-ai/flux/dev,image,0.123456789', // 9 decimal places → reject
          'fal,fal-ai/flux/dev,megapixel,0.12345678', // 8 decimal places → accept
        ]
          .join('\n')
          .concat('\n'),
      );
      const result = await job.run(path);
      expect(result.details.counts).toMatchObject({ inserted: 1, row_rejected: 1 });
    });

    it('rejects rows with negative price', async () => {
      const path = await csv(
        'negative.csv',
        'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,-0.01\n',
      );
      const result = await job.run(path);
      expect(result.status).toBe('partial');
      expect(result.details.counts.row_rejected).toBe(1);
    });

    it('rejects rows with zero price (sentinel guard)', async () => {
      const path = await csv(
        'zero.csv',
        'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0\n',
      );
      const result = await job.run(path);
      expect(result.details.counts.row_rejected).toBe(1);
    });

    it('rejects rows with bad unit enum value', async () => {
      const path = await csv(
        'bad-unit.csv',
        'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,unknown_unit,0.025\n',
      );
      const result = await job.run(path);
      expect(result.details.counts.row_rejected).toBe(1);
      expect(result.details.rows[0]?.errorReason).toMatch(/unit/i);
    });

    it('rejects rows with cell-count mismatch (parser-level)', async () => {
      const path = await csv(
        'short.csv',
        'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image\n',
      );
      const result = await job.run(path);
      expect(result.details.counts.row_rejected).toBe(1);
      expect(result.details.rows[0]?.errorReason).toMatch(/[Cc]ell count/);
    });
  });

  describe('duplicate handling within same CSV', () => {
    it('REJECT BOTH occurrences; non-duplicate sibling rows are unaffected', async () => {
      // Per C6 decision: "first wins" / "take last" both assign
      // semantic meaning to row order, which CSV doesn't have.
      // Safe operator-facing behavior: ALL duplicates rejected
      // so the operator must dedupe before re-running. Money-
      // related data warrants the conservative semantic.
      const path = await csv(
        'dup.csv',
        [
          'provider,model,unit,unit_price_usd',
          'fal,fal-ai/flux/dev,image,0.025', // duplicate #1 — rejected
          'fal,fal-ai/flux/dev,image,0.99', // duplicate #2 — rejected
          'fal,fal-ai/flux/dev,megapixel,0.05', // different unit — OK
        ]
          .join('\n')
          .concat('\n'),
      );
      const result = await job.run(path);
      expect(result.status).toBe('partial'); // 2 row_rejected
      expect(result.details.counts).toMatchObject({
        inserted: 1, // only the megapixel row
        row_rejected: 2, // BOTH image rows
      });
      const rows = await db.db.select().from(pricing);
      expect(rows).toHaveLength(1);
      expect(rows[0]?.unit).toBe('megapixel');
      expect(rows[0]?.unitPriceUsd).toBe('0.05000000');
      // Both rejected rows carry the diagnostic.
      const rejected = result.details.rows.filter((r) => r.outcome === 'row_rejected');
      expect(rejected).toHaveLength(2);
      for (const r of rejected) {
        expect(r.errorReason).toMatch(/duplicate.*ALL occurrences/);
      }
    });

    it('3+ occurrences of the same key — all rejected, no partial salvage', async () => {
      // Defensive pin: bug-class "I only reject duplicates after
      // the second one" would let occurrences 3, 4, 5 land.
      // Pre-scan approach catches all of them regardless.
      const path = await csv(
        'triple-dup.csv',
        [
          'provider,model,unit,unit_price_usd',
          'fal,fal-ai/flux/dev,image,0.025',
          'fal,fal-ai/flux/dev,image,0.030',
          'fal,fal-ai/flux/dev,image,0.040',
        ]
          .join('\n')
          .concat('\n'),
      );
      const result = await job.run(path);
      expect(result.details.counts).toMatchObject({
        inserted: 0,
        updated: 0,
        unchanged: 0,
        row_rejected: 3,
      });
      const rows = await db.db.select().from(pricing);
      expect(rows).toHaveLength(0);
    });
  });

  describe('metric emission', () => {
    it('each row outcome increments worker_pricing_sync_outcomes_total exactly once with bounded label', async () => {
      const path = await csv(
        'metrics.csv',
        [
          'provider,model,unit,unit_price_usd',
          'fal,fal-ai/flux/dev,image,0.025', // inserted
          'replicate,bad,image,0.01', // row_rejected
        ]
          .join('\n')
          .concat('\n'),
      );
      await job.run(path);
      // One inc per row outcome.
      const calls = metrics.inc.mock.calls.filter(
        ([n]: [string]) => n === 'worker_pricing_sync_outcomes_total',
      );
      expect(calls).toHaveLength(2);
      const outcomes = calls.map(([, labels]: [string, Record<string, string>]) => labels.outcome);
      expect(new Set(outcomes)).toEqual(new Set(['inserted', 'row_rejected']));
    });
  });
});
