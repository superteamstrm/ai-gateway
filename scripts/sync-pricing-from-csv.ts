import { parseArgs } from 'node:util';
import {
  SyncFalPricingFromCsvJob,
  createDbClient,
  createPricingRepo,
  schema,
} from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';

/**
 * Operator CLI for importing fal pricing rows from a CSV file.
 *
 * ## Usage
 *
 *   pnpm sync:pricing-from-csv <csv-path>
 *
 * ## Behavior
 *
 * 1. Parses arg, validates that a positional CSV path was given.
 * 2. Opens Postgres connection (POSTGRES_URL env), instantiates
 *    PricingRepo + Job.
 * 3. Invokes Job.run(csvPath) — does file read, parse, validate,
 *    upsert. See `docs/operator-runbook.md` for what each outcome
 *    means and how to interpret the summary.
 * 4. Prints per-row outcome to stdout (one JSON-line per row) +
 *    a final JSON summary line. **Also** prints a human-readable
 *    one-line summary to stderr so operators see what happened
 *    without parsing JSON in their head.
 * 5. Closes DB connection.
 * 6. Exits with code based on Job status:
 *      success  → 0
 *      partial  → 0 (rows landed; operator inspects rejected
 *                    rows in the summary)
 *      skipped  → 0 (header-only CSV, no error)
 *      fail     → 1 (file unreadable or header invalid)
 *
 * partial does NOT exit non-zero — operator-curated workflow,
 * partial-success is a normal outcome (some rows valid, some
 * need re-curation). The summary's `row_rejected` count is the
 * actionable signal. CI scripts wanting strict success should
 * parse the JSON summary and check `row_rejected === 0`.
 *
 * ## Why a separate CLI, not part of the worker process
 *
 * Manual workflow is operator-triggered, not scheduled — fits
 * the existing `packages/scripts/` convention (alongside
 * create-api-key, seed-dev, migrate-clickhouse). Spinning up
 * the full worker process for a one-shot import would be
 * wasteful + would conflict with a running worker on the same
 * DB. CLI has minimal DI (only PricingRepo + db connection)
 * for fast cold-start.
 */

function printUsage(stream: NodeJS.WritableStream): void {
  stream.write('Usage:\n');
  stream.write('  pnpm sync:pricing-from-csv <csv-path>\n');
  stream.write('\n');
  stream.write('See docs/operator-runbook.md for CSV format + monthly cadence.\n');
}

async function main(): Promise<number> {
  const { positionals } = parseArgs({
    options: {},
    allowPositionals: true,
    strict: false,
  });

  const csvPath = positionals[0];
  if (!csvPath || csvPath.length === 0) {
    printUsage(process.stderr);
    process.stderr.write('\nError: <csv-path> argument is required\n');
    return 2;
  }

  const postgresUrl = process.env.POSTGRES_URL;
  if (!postgresUrl) {
    throw new ValidationError('POSTGRES_URL must be set');
  }

  const db = createDbClient({ connectionString: postgresUrl, schema });
  const pricingRepo = createPricingRepo(db);
  const job = new SyncFalPricingFromCsvJob({ pricingRepo });

  try {
    const result = await job.run(csvPath);

    // Per-row output — one JSON line per row so operators can
    // grep/jq the output. Skip when there are 0 rows
    // (file-level fail / skipped).
    for (const row of result.details.rows) {
      process.stdout.write(`${JSON.stringify(row)}\n`);
    }

    // Final summary — single JSON line on stdout. Operator-
    // facing tools (CI, monitoring) parse this rather than the
    // per-row stream.
    const summary = {
      status: result.status,
      csvPath: result.details.csvPath,
      counts: result.details.counts,
      ...(result.details.fileError ? { fileError: result.details.fileError } : {}),
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);

    // Human-readable summary to stderr so the operator sees the
    // outcome without parsing JSON. stderr (not stdout) so the
    // JSON-line stream stays parseable for tooling.
    const c = result.details.counts;
    const humanSummary =
      result.status === 'fail'
        ? `[sync-pricing-from-csv] FAIL: ${result.details.fileError ?? 'unknown error'}`
        : `[sync-pricing-from-csv] ${result.status.toUpperCase()}: inserted=${c.inserted} updated=${c.updated} unchanged=${c.unchanged} row_rejected=${c.row_rejected}`;
    process.stderr.write(`${humanSummary}\n`);

    // Exit code: fail → 1, anything else → 0 (see JSDoc).
    return result.status === 'fail' ? 1 : 0;
  } finally {
    await db.close();
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    if (err instanceof Error && err.stack) {
      process.stderr.write(`${err.stack}\n`);
    }
    process.exit(1);
  });
