import { readFile } from 'node:fs/promises';
import { Decimal } from 'decimal.js';
import { z } from 'zod';
import type { Logger } from '../observability/logger.js';
import { noopMetricsRecorder } from '../observability/metrics/noop.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import { PriceUnit } from '../pricing/types.js';
import type { PricingRepo } from '../repositories/pricing-repo.js';
import { type CsvParseRow, parsePricingCsv } from './csv-pricing-parser.js';
import type { JobResult } from './types.js';

/**
 * Row-level outcome label. Bounded enum — Stage 11 dashboards
 * group by this; adding a 6th value means revisiting cardinality
 * budget in §11.2.
 */
export type CsvRowOutcome = 'inserted' | 'updated' | 'unchanged' | 'row_rejected';

export interface CsvRowResult {
  readonly lineNumber: number;
  readonly outcome: CsvRowOutcome;
  /** Only for `row_rejected` — first 200 chars of the offending line. */
  readonly raw?: string;
  /** Only for `row_rejected` — human-readable reason for the rejection. */
  readonly errorReason?: string;
}

/**
 * Zod schema for one parsed CSV row. Validates cell-content
 * semantics — the CSV parser only validates header + cell count.
 *
 * - `provider` ∈ {'fal', 'google'}. fal = image/queue models; google =
 *   Gemini chat (token_input/token_output rows). Adding a third provider
 *   means widening this enum.
 * - `model` non-empty string. fal model names like
 *   `fal-ai/flux/dev` contain slashes — accepted. Gemini model ids
 *   (`gemini-3.5-flash`) too.
 * - `unit` ∈ the shared `PriceUnit` enum (matches the `pricing.unit`
 *   column) — image/megapixel/second/token for fal, token_input/
 *   token_output for chat. Imported from pricing/types so it can't drift
 *   from the lookup side (PricingService).
 * - `unit_price_usd` is a Decimal-parseable string, positive, ≤ 8
 *   decimal places (matches NUMERIC(12,8) precision). String — no
 *   float literals, ever; operators write the precise value.
 */
const CsvRowSchema = z.object({
  provider: z.enum(['fal', 'google']),
  model: z.string().min(1),
  unit: PriceUnit,
  unit_price_usd: z.string().refine(
    (s) => {
      try {
        const d = new Decimal(s);
        if (!d.isFinite()) return false;
        if (d.isNegative() || d.isZero()) return false;
        if (d.decimalPlaces() > 8) return false;
        return true;
      } catch {
        return false;
      }
    },
    {
      message: 'unit_price_usd must be a positive Decimal-parseable string with ≤ 8 decimal places',
    },
  ),
});
type ValidRow = z.infer<typeof CsvRowSchema>;

export interface SyncFalPricingFromCsvJobOptions {
  readonly pricingRepo: PricingRepo;
  readonly logger?: Logger;
  readonly metrics?: MetricsRecorder;
}

interface JobDetails {
  readonly csvPath: string;
  readonly counts: {
    readonly inserted: number;
    readonly updated: number;
    readonly unchanged: number;
    readonly row_rejected: number;
  };
  readonly rows: readonly CsvRowResult[];
  /** Present when the WHOLE job failed (file unreadable or header invalid). */
  readonly fileError?: string;
}

/**
 * Operator-triggered CSV import of fal pricing rows.
 *
 * ## Why not a scheduled `Job` (the Scheduler kind)
 *
 * This is CLI-invoked, not cron-scheduled — operator runs
 * `pnpm sync:pricing-from-csv <path>` per Stage 9 §8.1. Taking
 * input (`csvPath`) makes the standard `Job` interface (`name`
 * + `run()`) a poor fit; we expose `run(csvPath)` instead and
 * return a `JobResult`-shaped value for symmetry with other jobs.
 *
 * If a future automation source returns and wants to schedule
 * this (TODO #40 trigger), wrap in a thin `Job` adapter that
 * fetches+writes a CSV from the API response, then calls
 * `run(tempPath)`. The Scheduler doesn't need to know about
 * CSVs.
 *
 * ## Status mapping
 *
 * - `fail` — file unreadable (ENOENT, permission denied,
 *   non-UTF-8) OR header validation rejected (missing /
 *   misspelled / extra column). `details.fileError` carries
 *   the diagnostic.
 * - `skipped` — file parsed cleanly but has no data rows
 *   (header-only CSV). Operator might be exploring; no error.
 * - `partial` — some rows landed (inserted / updated /
 *   unchanged) AND at least one row was rejected. Operator
 *   investigates `details.rows[*].errorReason` for the
 *   rejected ones.
 * - `success` — every row landed cleanly. All counters non-
 *   negative; `row_rejected` is zero.
 *
 * ## Per-row outcomes
 *
 * - `inserted` — no existing auto row for (provider, model,
 *   unit); INSERT succeeded.
 * - `updated` — existing auto row with DIFFERENT price; UPDATE
 *   succeeded.
 * - `unchanged` — existing auto row with SAME price (within
 *   Decimal equality); UPDATE still touches `effective_from`
 *   for the audit trail, but operator-facing outcome is
 *   "unchanged" so dashboards distinguish actual rate-of-
 *   change from "we just re-ran the import."
 * - `row_rejected` — Zod validation failed (bad unit,
 *   malformed Decimal, etc.) OR duplicate `(provider, model,
 *   unit)` within the same CSV.
 *
 *   **Duplicate handling: REJECT BOTH (decision from C6
 *   review).** When the same `(provider, model, unit)` key
 *   appears 2+ times in one CSV, ALL occurrences are marked
 *   `row_rejected`. Reasoning: pricing data is money-related
 *   and operator-curated; CSV row order has no semantic
 *   meaning ("first" or "last" is arbitrary depending on how
 *   the operator sorted their spreadsheet). The safe semantic
 *   is "you wrote two values for the same key — pick one and
 *   re-run." See `docs/operator-runbook.md` "Common errors"
 *   section for the operator-facing remediation.
 *
 * ## Per-row metric emission
 *
 * Each row outcome increments `worker_pricing_sync_outcomes_total
 * {outcome}` exactly once. Bounded label per §11.2.
 *
 * ## Manual immutability invariant (decision I, survived C4 pivot)
 *
 * This job NEVER touches manual rows. `pricingRepo.upsertAutoRow`
 * hard-codes `source='auto'`; manual rows live at a different
 * `(provider, model, unit, 'manual')` slot and are physically
 * unreachable from here. Same invariant as the original D1 plan.
 */
export class SyncFalPricingFromCsvJob {
  private readonly pricingRepo: PricingRepo;
  private readonly logger: Logger | undefined;
  private readonly metrics: MetricsRecorder;

  constructor(options: SyncFalPricingFromCsvJobOptions) {
    this.pricingRepo = options.pricingRepo;
    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
  }

  async run(csvPath: string): Promise<JobResult & { details: JobDetails }> {
    // File read — fail status on any I/O error.
    let text: string;
    try {
      text = await readFile(csvPath, 'utf8');
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.logger?.error(
        { event: 'pricing_csv_file_error', csvPath, err },
        'sync-pricing-from-csv: file read failed',
      );
      return {
        status: 'fail',
        details: {
          csvPath,
          counts: { inserted: 0, updated: 0, unchanged: 0, row_rejected: 0 },
          rows: [],
          fileError: `read failed: ${message}`,
        },
      };
    }

    // Parse — header errors are file-level (status='fail').
    const parsed = parsePricingCsv(text);
    if (parsed.headerError !== null) {
      this.logger?.error(
        {
          event: 'pricing_csv_header_invalid',
          csvPath,
          reason: parsed.headerError.reason,
          headerLine: parsed.headerError.headerLine,
        },
        'sync-pricing-from-csv: header invalid',
      );
      return {
        status: 'fail',
        details: {
          csvPath,
          counts: { inserted: 0, updated: 0, unchanged: 0, row_rejected: 0 },
          rows: [],
          fileError: parsed.headerError.reason,
        },
      };
    }

    if (parsed.rows.length === 0) {
      this.logger?.info(
        { event: 'pricing_csv_empty', csvPath },
        'sync-pricing-from-csv: header-only CSV, nothing to do',
      );
      return {
        status: 'skipped',
        details: {
          csvPath,
          counts: { inserted: 0, updated: 0, unchanged: 0, row_rejected: 0 },
          rows: [],
        },
      };
    }

    // Pre-fetch all existing auto rows ONCE so the per-row
    // outcome label (inserted vs updated vs unchanged) lookup is
    // a map.get — not a DB roundtrip per row. Two reasons:
    //
    //   1. Correctness: findActive(provider, model) ignores `unit`
    //      in its filter, so a per-row pre-check would mismatch
    //      when the same (provider, model) has rows for multiple
    //      units (e.g. fal-ai/flux/dev at both image AND megapixel
    //      rates) — the wrong-unit lookup would return one row
    //      and we'd label as 'updated' instead of 'inserted'.
    //   2. Perf: monthly import ~100 rows; pre-fetch is one
    //      indexed scan, per-row would be N+1 queries.
    //
    // The snapshot is what's-in-DB at the START of the import.
    // Within the loop, UPSERTed rows from this run aren't
    // re-reflected — operator semantically intends the CSV to be
    // applied atomically against the pre-existing state.
    // Duplicates within the same CSV are caught by `seenKeys`
    // below, not by re-reading the snapshot.
    const existingAuto = await this.pricingRepo.findBySource('auto');
    const existingMap = new Map<string, (typeof existingAuto)[number]>();
    for (const row of existingAuto) {
      existingMap.set(`${row.provider}|${row.model}|${row.unit}`, row);
    }

    // Duplicate detection: pre-scan ALL parsed rows that pass
    // CSV-level shape validation (cells != null), count keys.
    // Any key appearing 2+ times → ALL occurrences rejected
    // (decision per C6 review: most-conservative semantic;
    // operator dedupes before re-running). This is a CSV-level
    // invariant — the operator typo'd or copy-pasted, not a DB
    // constraint thing.
    //
    // Pre-scan first so we know in the per-row loop which keys
    // are tainted. Cell-content (Zod) validation still happens
    // per-row in processRow — a duplicate WITH bad cell content
    // gets rejected with the duplicate reason (matches operator
    // mental model: "you wrote this key twice" is the cause they
    // care about; bad cells are downstream once the duplicate
    // is resolved).
    const keyCounts = new Map<string, number>();
    for (const rawRow of parsed.rows) {
      if (rawRow.cells === null) continue;
      const key = `${rawRow.cells.provider}|${rawRow.cells.model}|${rawRow.cells.unit}`;
      keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
    }
    const duplicateKeys = new Set<string>();
    for (const [key, count] of keyCounts) {
      if (count >= 2) duplicateKeys.add(key);
    }

    const rowResults: CsvRowResult[] = [];
    const counts = { inserted: 0, updated: 0, unchanged: 0, row_rejected: 0 };

    for (const rawRow of parsed.rows) {
      const result = await this.processRow(rawRow, duplicateKeys, existingMap);
      rowResults.push(result);
      counts[result.outcome] += 1;
      this.metrics.inc('worker_pricing_sync_outcomes_total', { outcome: result.outcome });
    }

    // Status mapping.
    const status: JobResult['status'] =
      counts.row_rejected > 0
        ? 'partial'
        : counts.inserted + counts.updated + counts.unchanged > 0
          ? 'success'
          : 'skipped'; // shouldn't actually reach (parsed.rows > 0 means SOMETHING happened), defensive

    return {
      status,
      details: {
        csvPath,
        counts,
        rows: rowResults,
      },
    };
  }

  /**
   * Per-row processing. Returns the outcome; never throws (catches
   * upsert failures and maps to row_rejected with diagnostic).
   *
   * One bad row never aborts the whole import — operator can fix
   * the offending lines in a follow-up CSV without losing the
   * rest.
   */
  private async processRow(
    rawRow: CsvParseRow,
    duplicateKeys: Set<string>,
    existingMap: Map<string, { readonly unitPriceUsd: string }>,
  ): Promise<CsvRowResult> {
    // CSV-parser-level rejection (wrong cell count).
    if (rawRow.cells === null) {
      return {
        lineNumber: rawRow.lineNumber,
        outcome: 'row_rejected',
        raw: rawRow.raw,
        errorReason: rawRow.errorReason ?? 'malformed row',
      };
    }

    // Duplicate-in-CSV check comes BEFORE Zod validation. If a
    // row has BOTH a Zod issue AND is a duplicate, the operator's
    // first action is "dedupe" — Zod errors become relevant only
    // AFTER dedup. The duplicate reason matches the operator's
    // mental model.
    const rawKey = `${rawRow.cells.provider}|${rawRow.cells.model}|${rawRow.cells.unit}`;
    if (duplicateKeys.has(rawKey)) {
      return {
        lineNumber: rawRow.lineNumber,
        outcome: 'row_rejected',
        raw: rawRow.raw,
        errorReason:
          'duplicate (provider, model, unit) in CSV — ALL occurrences rejected; dedupe and re-run',
      };
    }

    // Cell-content validation.
    const parsed = CsvRowSchema.safeParse(rawRow.cells);
    if (!parsed.success) {
      return {
        lineNumber: rawRow.lineNumber,
        outcome: 'row_rejected',
        raw: rawRow.raw,
        errorReason: parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '),
      };
    }
    const row: ValidRow = parsed.data;

    const key = `${row.provider}|${row.model}|${row.unit}`;

    // Determine outcome label from the pre-fetched existing-auto
    // snapshot. Decimal equality — string compare won't work
    // because Postgres returns '0.025' as '0.02500000' after
    // NUMERIC normalization. Manual rows live at a different
    // source slot and aren't in this map at all (findBySource
    // 'auto' filtered them out) — so a manual override coexisting
    // with no auto row correctly resolves to 'inserted' here.
    const existing = existingMap.get(key);
    let predictedOutcome: 'inserted' | 'updated' | 'unchanged';
    if (existing === undefined) {
      predictedOutcome = 'inserted';
    } else if (new Decimal(existing.unitPriceUsd).equals(new Decimal(row.unit_price_usd))) {
      predictedOutcome = 'unchanged';
    } else {
      predictedOutcome = 'updated';
    }

    // UPSERT. Never throws under expected conditions — DB-level
    // failures bubble up as 'row_rejected' below.
    try {
      await this.pricingRepo.upsertAutoRow({
        provider: row.provider,
        model: row.model,
        unit: row.unit,
        unitPriceUsd: row.unit_price_usd,
      });
    } catch (err) {
      this.logger?.warn(
        {
          event: 'pricing_csv_row_upsert_failed',
          lineNumber: rawRow.lineNumber,
          provider: row.provider,
          model: row.model,
          unit: row.unit,
          err,
        },
        'sync-pricing-from-csv: row upsert failed',
      );
      return {
        lineNumber: rawRow.lineNumber,
        outcome: 'row_rejected',
        raw: rawRow.raw,
        errorReason: `upsert failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    return { lineNumber: rawRow.lineNumber, outcome: predictedOutcome };
  }
}
