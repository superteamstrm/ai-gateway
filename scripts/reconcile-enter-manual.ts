import { parseArgs } from 'node:util';
import {
  ReconcileFromManualEntryJob,
  createBillingReconciliationRepo,
  createClickHouseClient,
  createDbClient,
  schema,
} from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import { Decimal } from 'decimal.js';

const CLI_VERSION = '1.0.0';

/**
 * Operator CLI for entering a daily billing reconciliation.
 *
 * ## Usage
 *
 *   pnpm reconcile:enter-manual <YYYY-MM-DD> <fal-billed-usd> [--note "..."]
 *
 * Example:
 *
 *   pnpm reconcile:enter-manual 2026-05-18 1234.56 --note "May invoice"
 *
 * ## Behavior
 *
 * 1. Parses positional args + optional --note flag.
 * 2. Validates arg shape with operator-friendly error messages
 *    (NOT raw Zod output):
 *      - period_date: YYYY-MM-DD format, not in the future, warn
 *        if > 365 days ago
 *      - fal_billed_usd: positive Decimal, warn if > $10,000
 * 3. Opens Postgres + ClickHouse connections.
 * 4. Invokes ReconcileFromManualEntryJob.run({ periodDate,
 *    falBilledUsd, operatorNote }) — aggregates ClickHouse,
 *    computes drift, upserts row (with audit-trail history if
 *    re-running for the same period).
 * 5. Prints JSON summary to stdout + human-readable summary line
 *    to stderr (same pattern as sync-pricing-from-csv).
 * 6. Closes connections.
 * 7. Exits: fail → 1, success → 0.
 *
 * **Drift level is NOT mapped to exit code.** `silent`,
 * `moderate`, and `significant` all exit 0 — drift is an
 * operator-investigation signal (read the stderr summary +
 * inspect logs / row in DB) not a job-failure signal.
 *
 * ## Why a CLI, not a worker job
 *
 * Operator-triggered (monthly or per-incident), not scheduled.
 * Fits the existing `packages/scripts/` convention alongside
 * sync-pricing-from-csv. See `docs/operator-runbook.md`
 * §"Billing reconciliation" for the full workflow.
 */

function printUsage(stream: NodeJS.WritableStream): void {
  stream.write('Usage:\n');
  stream.write('  pnpm reconcile:enter-manual <YYYY-MM-DD> <fal-billed-usd> [--note "..."]\n');
  stream.write('\n');
  stream.write('Examples:\n');
  stream.write('  pnpm reconcile:enter-manual 2026-05-18 1234.56\n');
  stream.write('  pnpm reconcile:enter-manual 2026-05-18 1234.56 --note "May invoice from fal"\n');
  stream.write('\n');
  stream.write('See docs/operator-runbook.md for the full monthly cadence.\n');
}

interface ValidatedArgs {
  readonly periodDate: string;
  readonly falBilledUsd: string;
  readonly operatorNote: string | undefined;
  /** Soft warnings — operator should see them but processing continues. */
  readonly warnings: readonly string[];
}

/**
 * Custom-validated, operator-friendly arg parsing. Returns
 * `null` (after writing to stderr) on hard validation failure.
 *
 * Not using Zod here because the error messages need to be
 * targeted ("fal_billed_usd '0.025-USD' is not a valid number")
 * rather than Zod's general-purpose paths-and-codes shape.
 * Operators don't read Zod issues.
 */
function validateArgs(positionals: string[], noteFlag: string | undefined): ValidatedArgs | null {
  if (positionals.length < 2) {
    printUsage(process.stderr);
    process.stderr.write('\nError: <YYYY-MM-DD> and <fal-billed-usd> are both required\n');
    return null;
  }

  const [periodDateRaw, falBilledRaw] = positionals;
  const warnings: string[] = [];

  // 1. periodDate shape — strict YYYY-MM-DD.
  if (!periodDateRaw || !/^\d{4}-\d{2}-\d{2}$/.test(periodDateRaw)) {
    process.stderr.write(
      `Error: period_date '${periodDateRaw ?? ''}' is not in YYYY-MM-DD format\n`,
    );
    process.stderr.write('       Example: 2026-05-18\n');
    return null;
  }
  // Parsability — `Date.UTC` returns NaN for invalid days.
  const [y, m, d] = periodDateRaw.split('-').map(Number);
  const parsed = new Date(Date.UTC(y as number, (m as number) - 1, d as number));
  if (
    Number.isNaN(parsed.getTime()) ||
    parsed.getUTCFullYear() !== y ||
    parsed.getUTCMonth() + 1 !== m ||
    parsed.getUTCDate() !== d
  ) {
    process.stderr.write(`Error: period_date '${periodDateRaw}' is not a real calendar date\n`);
    return null;
  }
  // Not in the future. Reconciling tomorrow is meaningless (no
  // events yet); reject.
  const todayUtc = new Date();
  const todayDate = `${todayUtc.getUTCFullYear()}-${String(todayUtc.getUTCMonth() + 1).padStart(2, '0')}-${String(todayUtc.getUTCDate()).padStart(2, '0')}`;
  if (periodDateRaw >= todayDate) {
    process.stderr.write(
      `Error: period_date '${periodDateRaw}' is today or in the future (UTC today=${todayDate})\n`,
    );
    process.stderr.write(
      '       Reconciliation runs against COMPLETED UTC days; pick a past date.\n',
    );
    return null;
  }
  // Warn if > 365 days ago (operator might have typo'd the year).
  const daysAgo = Math.floor(
    (Date.UTC(todayUtc.getUTCFullYear(), todayUtc.getUTCMonth(), todayUtc.getUTCDate()) -
      parsed.getTime()) /
      (24 * 60 * 60 * 1000),
  );
  if (daysAgo > 365) {
    warnings.push(
      `period_date is ${daysAgo} days ago — reconciliation against very old periods is unusual; check the year`,
    );
  }

  // 2. fal_billed_usd — positive Decimal, warn if > $10,000.
  if (!falBilledRaw) {
    process.stderr.write('Error: fal_billed_usd argument is missing\n');
    return null;
  }
  let falBilled: Decimal;
  try {
    falBilled = new Decimal(falBilledRaw);
    if (!falBilled.isFinite()) throw new Error('not finite');
  } catch {
    process.stderr.write(
      `Error: fal_billed_usd '${falBilledRaw}' is not a valid number (use a plain decimal like '1234.56', no '$' or commas)\n`,
    );
    return null;
  }
  if (falBilled.isNegative()) {
    process.stderr.write(`Error: fal_billed_usd '${falBilledRaw}' must be non-negative\n`);
    return null;
  }
  // Soft cap to catch likely typos (operator wrote 12345 instead
  // of 12.345, or fat-fingered an extra zero). Warn but proceed —
  // a real $10k+ invoice is plausible for the pilot eventually.
  if (falBilled.greaterThan(10000)) {
    warnings.push(
      `fal_billed_usd is ${falBilledRaw} — that's > $10,000. Verify this isn't a typo (e.g. missing decimal point)`,
    );
  }

  return {
    periodDate: periodDateRaw,
    falBilledUsd: falBilledRaw,
    operatorNote: noteFlag,
    warnings,
  };
}

async function main(): Promise<number> {
  const { positionals, values } = parseArgs({
    options: {
      note: { type: 'string' },
    },
    allowPositionals: true,
    strict: false,
  });

  const args = validateArgs(positionals, values.note as string | undefined);
  if (args === null) return 2;
  for (const w of args.warnings) {
    process.stderr.write(`[reconcile:enter-manual] WARNING: ${w}\n`);
  }

  const postgresUrl = process.env.POSTGRES_URL;
  if (!postgresUrl) {
    throw new ValidationError('POSTGRES_URL must be set');
  }
  const clickhouseUrl = process.env.CLICKHOUSE_URL;
  if (!clickhouseUrl) {
    throw new ValidationError('CLICKHOUSE_URL must be set');
  }

  const db = createDbClient({ connectionString: postgresUrl, schema });
  const clickhouse = createClickHouseClient({ url: clickhouseUrl });
  const billingReconciliationRepo = createBillingReconciliationRepo(db);

  const job = new ReconcileFromManualEntryJob({
    clickhouse: clickhouse.client,
    billingReconciliationRepo,
    cliVersion: CLI_VERSION,
  });

  try {
    const result = await job.run({
      periodDate: args.periodDate,
      falBilledUsd: args.falBilledUsd,
      operatorNote: args.operatorNote,
    });

    // JSON summary to stdout for tooling.
    const summary = {
      status: result.status,
      ...result.details,
    };
    process.stdout.write(`${JSON.stringify(summary)}\n`);

    // Human summary to stderr.
    const human =
      result.status === 'fail'
        ? '[reconcile:enter-manual] FAIL: ClickHouse query failed — check logs'
        : `[reconcile:enter-manual] ${result.details.driftLevel.toUpperCase()}: period=${result.details.periodDate} fal=$${result.details.falBilledUsd} gateway=$${result.details.gatewayRecordedUsd} drift=${result.details.driftPercent ?? 'n/a'}% events=${result.details.eventCount}${result.details.overwroteExisting ? ' [OVERWROTE]' : ''}`;
    process.stderr.write(`${human}\n`);

    return result.status === 'fail' ? 1 : 0;
  } finally {
    await Promise.allSettled([db.close(), clickhouse.close()]);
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
