/**
 * Minimal CSV parser for the pricing-import workflow (Stage 9 C5).
 *
 * ## Why hand-written, not a library
 *
 * Per CLAUDE.md §14 ("без явного разрешения не крупные зависимости"),
 * pulling a full CSV library for this narrow format (4 known columns,
 * no quoted values needed in our domain) is more dep weight than it's
 * worth. Hand-written stays ~80 lines, zero transitive deps.
 *
 * ## Format accepted
 *
 *   - UTF-8 encoding; optional BOM prefix tolerated.
 *   - LF or CRLF line endings.
 *   - Header row mandatory.
 *   - Columns in any ORDER but exact set: `provider`, `model`,
 *     `unit`, `unit_price_usd`.
 *   - NO quoted values. Cell values cannot contain commas — fine
 *     because our domain (fal model names like `fal-ai/flux/dev`,
 *     unit enums, Decimal strings) never needs them.
 *   - Trailing empty lines tolerated.
 *
 * ## Header validation = file-level
 *
 * Strict header check — missing required column, extra column, or
 * misspelled column (e.g. `price_usd` instead of `unit_price_usd`)
 * fails the WHOLE FILE. Reasoning per ARCHITECTURE.md §8.1: a
 * header typo affects every row identically, so a row-level
 * "rejected" outcome on every line would just be noise. Operator
 * fixes the header once and re-runs.
 *
 * ## Row validation = row-level
 *
 * Cell-count mismatch (line has wrong number of commas), Zod
 * validation failure on cell content (bad unit enum, malformed
 * Decimal) — these are PER-ROW rejections. The job continues
 * processing subsequent rows so a 1000-row CSV with 1 bad row
 * doesn't fail entirely.
 */

const REQUIRED_HEADERS = ['provider', 'model', 'unit', 'unit_price_usd'] as const;
type RequiredHeader = (typeof REQUIRED_HEADERS)[number];

export interface CsvParseHeaderError {
  readonly kind: 'header_invalid';
  readonly reason: string;
  readonly headerLine: string;
}

export interface CsvParseRow {
  /** 1-indexed line number; header is line 1, first data row is line 2. */
  readonly lineNumber: number;
  /** Raw line content (trimmed of trailing \r\n; first 200 chars max). */
  readonly raw: string;
  /**
   * Parsed cell values keyed by canonical header name. Only present
   * when the line had the expected cell count. `null` when the line
   * was malformed (wrong cell count) — caller treats those as
   * row-level rejections.
   */
  readonly cells: Readonly<Record<RequiredHeader, string>> | null;
  /** Diagnostic when cells is null. */
  readonly errorReason?: string;
}

export interface CsvParseResult {
  readonly headerError: CsvParseHeaderError | null;
  readonly rows: readonly CsvParseRow[];
}

const MAX_RAW_SAMPLE = 200;

/**
 * Parses CSV text into rows. Does NOT touch the DB or validate
 * cell semantics — that's the job's responsibility (Zod schema
 * over the cells map). This parser only:
 *
 *   - Strips BOM if present.
 *   - Validates header against `REQUIRED_HEADERS`.
 *   - Splits lines on `\n` (with `\r` tolerated).
 *   - Splits cells on `,` (no escaping; trims each cell of
 *     leading/trailing whitespace).
 *   - Returns each non-header non-empty line as a `CsvParseRow`.
 */
export function parsePricingCsv(text: string): CsvParseResult {
  // Strip UTF-8 BOM if present. Some spreadsheet exports include it.
  const cleaned = text.startsWith('﻿') ? text.slice(1) : text;
  const lines = cleaned.split('\n').map((line) => line.replace(/\r$/, ''));

  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) {
    return {
      headerError: {
        kind: 'header_invalid',
        reason: 'CSV is empty (no header line)',
        headerLine: '',
      },
      rows: [],
    };
  }

  const headerLine = lines[0] ?? '';
  const headerCells = headerLine.split(',').map((c) => c.trim());

  // Strict header validation: must be exactly the required set,
  // any order. Reject extras AND missing.
  const headerSet = new Set(headerCells);
  if (headerSet.size !== headerCells.length) {
    return {
      headerError: {
        kind: 'header_invalid',
        reason: `Duplicate column in header: ${JSON.stringify(headerCells)}`,
        headerLine: headerLine.slice(0, MAX_RAW_SAMPLE),
      },
      rows: [],
    };
  }
  const missing = REQUIRED_HEADERS.filter((h) => !headerSet.has(h));
  const extra = headerCells.filter((c) => !REQUIRED_HEADERS.includes(c as RequiredHeader));
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) parts.push(`missing: ${missing.join(', ')}`);
    if (extra.length > 0) parts.push(`unexpected: ${extra.join(', ')}`);
    return {
      headerError: {
        kind: 'header_invalid',
        reason: `Header columns do not match required set [${REQUIRED_HEADERS.join(', ')}]; ${parts.join('; ')}`,
        headerLine: headerLine.slice(0, MAX_RAW_SAMPLE),
      },
      rows: [],
    };
  }

  // Index lookup for header → cell-index. Header order may vary,
  // so we map by name.
  const headerIndex = new Map<string, number>();
  headerCells.forEach((h, i) => headerIndex.set(h, i));

  const rows: CsvParseRow[] = [];
  for (let i = 1; i < lines.length; i++) {
    const rawLine = lines[i] ?? '';
    // Skip blank lines (trailing newline at EOF is common).
    if (rawLine.trim() === '') continue;

    const cells = rawLine.split(',').map((c) => c.trim());
    if (cells.length !== headerCells.length) {
      rows.push({
        lineNumber: i + 1, // 1-indexed; header is line 1
        raw: rawLine.slice(0, MAX_RAW_SAMPLE),
        cells: null,
        errorReason: `Cell count mismatch: expected ${headerCells.length}, got ${cells.length}`,
      });
      continue;
    }

    rows.push({
      lineNumber: i + 1,
      raw: rawLine.slice(0, MAX_RAW_SAMPLE),
      cells: {
        provider: cells[headerIndex.get('provider') as number] ?? '',
        model: cells[headerIndex.get('model') as number] ?? '',
        unit: cells[headerIndex.get('unit') as number] ?? '',
        unit_price_usd: cells[headerIndex.get('unit_price_usd') as number] ?? '',
      },
    });
  }

  return { headerError: null, rows };
}
