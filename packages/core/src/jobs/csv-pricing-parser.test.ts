import { describe, expect, it } from 'vitest';
import { parsePricingCsv } from './csv-pricing-parser.js';

/**
 * Unit tests for the CSV parser. Pure function — no DB, no fixtures
 * on disk; CSV text passed inline. Integration with the actual
 * upsert path is covered by sync-fal-pricing-from-csv-job.test.ts.
 */

describe('parsePricingCsv — header validation', () => {
  it('accepts the standard header with all 4 columns', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\n',
    );
    expect(result.headerError).toBeNull();
    expect(result.rows).toHaveLength(1);
  });

  it('accepts headers in any column order', () => {
    const result = parsePricingCsv(
      'unit_price_usd,unit,model,provider\n0.025,image,fal-ai/flux/dev,fal\n',
    );
    expect(result.headerError).toBeNull();
    expect(result.rows[0]?.cells).toEqual({
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      unit: 'image',
      unit_price_usd: '0.025',
    });
  });

  it('rejects missing required column', () => {
    const result = parsePricingCsv('provider,model,unit\nfal,fal-ai/flux/dev,image\n');
    expect(result.headerError?.reason).toMatch(/missing: unit_price_usd/);
  });

  it('rejects header with extra/unknown column', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd,notes\nfal,fal-ai/flux/dev,image,0.025,test\n',
    );
    expect(result.headerError?.reason).toMatch(/unexpected: notes/);
  });

  it('rejects header with typo (price_usd instead of unit_price_usd)', () => {
    // The exact typo case called out in §8.1 — operator wrote
    // `price_usd` thinking it was the right name.
    const result = parsePricingCsv(
      'provider,model,unit,price_usd\nfal,fal-ai/flux/dev,image,0.025\n',
    );
    expect(result.headerError?.reason).toMatch(/missing: unit_price_usd/);
    expect(result.headerError?.reason).toMatch(/unexpected: price_usd/);
  });

  it('rejects duplicate column name in header', () => {
    const result = parsePricingCsv('provider,model,model,unit\nfal,a,b,image\n');
    expect(result.headerError?.reason).toMatch(/[Dd]uplicate/);
  });

  it('rejects empty CSV (no header at all)', () => {
    const result = parsePricingCsv('');
    expect(result.headerError?.reason).toMatch(/empty/);
  });
});

describe('parsePricingCsv — BOM + line endings', () => {
  it('strips UTF-8 BOM prefix (some spreadsheet exports include it)', () => {
    const bom = '﻿';
    const result = parsePricingCsv(
      `${bom}provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\n`,
    );
    expect(result.headerError).toBeNull();
    expect(result.rows[0]?.cells?.provider).toBe('fal');
  });

  it('handles CRLF line endings', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd\r\nfal,fal-ai/flux/dev,image,0.025\r\n',
    );
    expect(result.headerError).toBeNull();
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.cells?.provider).toBe('fal');
  });

  it('tolerates trailing empty lines', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\n\n\n',
    );
    expect(result.rows).toHaveLength(1);
  });

  it('header-only file → empty rows array, no header error', () => {
    const result = parsePricingCsv('provider,model,unit,unit_price_usd\n');
    expect(result.headerError).toBeNull();
    expect(result.rows).toEqual([]);
  });
});

describe('parsePricingCsv — row-level cell count', () => {
  it('rejects row with too few cells', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image\n',
    );
    expect(result.rows[0]?.cells).toBeNull();
    expect(result.rows[0]?.errorReason).toMatch(/[Cc]ell count.*expected 4.*got 3/);
  });

  it('rejects row with too many cells', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025,extra\n',
    );
    expect(result.rows[0]?.cells).toBeNull();
    expect(result.rows[0]?.errorReason).toMatch(/expected 4.*got 5/);
  });

  it('1-indexes line numbers (header is line 1, first data row is line 2)', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\nfal,fal-ai/flux/schnell,image,0.003\n',
    );
    expect(result.rows[0]?.lineNumber).toBe(2);
    expect(result.rows[1]?.lineNumber).toBe(3);
  });

  it('preserves a sample of the raw line (bounded at 200 chars)', () => {
    const longModel = `fal-ai/${'x'.repeat(300)}`;
    const result = parsePricingCsv(
      `provider,model,unit,unit_price_usd\nfal,${longModel},image,0.025\n`,
    );
    expect(result.rows[0]?.raw.length).toBeLessThanOrEqual(200);
  });
});

describe('parsePricingCsv — whitespace handling', () => {
  it('trims leading/trailing whitespace from cells', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd\n  fal , fal-ai/flux/dev , image , 0.025 \n',
    );
    expect(result.rows[0]?.cells?.provider).toBe('fal');
    expect(result.rows[0]?.cells?.unit).toBe('image');
  });

  it('skips entirely blank data lines', () => {
    const result = parsePricingCsv(
      'provider,model,unit,unit_price_usd\n\nfal,fal-ai/flux/dev,image,0.025\n   \nfal,fal-ai/flux/schnell,image,0.003\n',
    );
    expect(result.rows).toHaveLength(2);
  });
});
