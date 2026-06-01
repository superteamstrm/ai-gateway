import { parseArgs } from 'node:util';
import {
  ReconcileFromManualEntryJob,
  createBillingReconciliationRepo,
  createClickHouseClient,
  createDbClient,
  createStatsRepo,
  schema,
} from '@ai-gateway/core';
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
 * 7. Exits with code distinguishing transient vs permanent
 *    failure modes:
 *
 *       0 — success (any drift level — silent / moderate /
 *           significant — all exit 0 because drift is an
 *           operator-investigation signal, not a job-failure
 *           signal)
 *       1 — TRANSIENT infrastructure failure (ClickHouse query
 *           failed, DB connection refused, ClickHouse unreachable).
 *           Caller should retry the same command — the operation
 *           is idempotent (`upsertByPeriod`'s ON CONFLICT) so
 *           re-running after the infra issue resolves is safe.
 *       2 — PERMANENT operator error (bad args, missing env,
 *           invalid Decimal). Caller must fix the input before
 *           re-running; retry without changes will fail the same
 *           way.
 *
 *    The split matters because CI / orchestration tools want
 *    to retry exit-1 (`for i in {1..3}; do reconcile && break;
 *    sleep 30; done`) but NOT exit-2 (a retry won't help — the
 *    operator typed something wrong).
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
  // `new Decimal` throws on non-numeric input; 'Infinity'/'NaN'
  // parse without throwing but fail `isFinite()`. Handle both
  // without a bare `throw new Error` (CLAUDE.md §5.2).
  let falBilled: Decimal | null = null;
  try {
    falBilled = new Decimal(falBilledRaw);
  } catch {
    falBilled = null;
  }
  if (falBilled === null || !falBilled.isFinite()) {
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

  // Missing-env is a PERMANENT operator error (exit 2). Operator
  // fixes the env / .env file and re-runs. Distinct from
  // transient infra failure (CH down) which exits 1.
  const postgresUrl = process.env.POSTGRES_URL;
  if (!postgresUrl) {
    process.stderr.write('Error: POSTGRES_URL environment variable is not set\n');
    process.stderr.write(
      '       Set it in .env or pass via env: POSTGRES_URL=... pnpm reconcile:enter-manual ...\n',
    );
    return 2;
  }
  const clickhouseUrl = process.env.CLICKHOUSE_URL;
  if (!clickhouseUrl) {
    process.stderr.write('Error: CLICKHOUSE_URL environment variable is not set\n');
    process.stderr.write(
      '       Set it in .env or pass via env: CLICKHOUSE_URL=... pnpm reconcile:enter-manual ...\n',
    );
    return 2;
  }

  const db = createDbClient({ connectionString: postgresUrl, schema });
  const clickhouse = createClickHouseClient({ url: clickhouseUrl });
  const billingReconciliationRepo = createBillingReconciliationRepo(db);
  const statsRepo = createStatsRepo({ clickhouse: clickhouse.client });

  const job = new ReconcileFromManualEntryJob({
    statsRepo,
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
    if (result.status === 'fail') {
      // Specific error message — name the period + identify the
      // most likely cause (ClickHouse failure is the only
      // status='fail' path in the job today; if more failure
      // modes land later, expand here).
      const chHost = parseHostFromUrl(clickhouseUrl);
      process.stderr.write(`Error: failed to query ClickHouse for period ${args.periodDate}\n`);
      process.stderr.write(`  Cause: connection or query failure (${chHost})\n`);
      process.stderr.write('  Action: verify ClickHouse is reachable and the URL is correct.\n');
      process.stderr.write(
        '  Retry: this is a TRANSIENT failure (exit 1) — re-run is idempotent.\n',
      );
      return 1; // TRANSIENT — retryable
    }

    // Success path — drift level decides the visual emphasis.
    const d = result.details;
    const overwroteSuffix = d.overwroteExisting ? ' [OVERWROTE]' : '';
    const baseLine = `[reconcile:enter-manual] ${d.driftLevel.toUpperCase()}: period=${d.periodDate} fal=$${d.falBilledUsd} gateway=$${d.gatewayRecordedUsd} drift=${d.driftPercent ?? 'n/a'}% events=${d.eventCount}${overwroteSuffix}`;
    process.stderr.write(`${baseLine}\n`);

    // Visual emphasis for significant drift — operators must
    // not miss it scrolling through CI logs. ANSI colors don't
    // survive pipes / CI capture, so we use ASCII asterisks +
    // explicit "ATTENTION" prefix. Two-line block — single line
    // gets lost in long output.
    if (d.driftLevel === 'significant') {
      process.stderr.write('\n');
      process.stderr.write(
        '***************************************************************************\n',
      );
      process.stderr.write(
        '‼  ATTENTION: Drift exceeds the error threshold — investigate before next\n',
      );
      process.stderr.write(
        `   sync. Period: ${d.periodDate}, drift: ${d.driftPercent ?? 'n/a'}%.\n`,
      );
      process.stderr.write(
        '   See docs/operator-runbook.md §"Drift troubleshooting" for next steps.\n',
      );
      process.stderr.write(
        '***************************************************************************\n',
      );
    }

    return 0; // success — any drift level
  } finally {
    await Promise.allSettled([db.close(), clickhouse.close()]);
  }
}

/** Best-effort host extraction for diagnostic messages. */
function parseHostFromUrl(url: string): string {
  try {
    const u = new URL(url);
    return u.host;
  } catch {
    return url;
  }
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    // Unhandled throw — this is the catch-all for code paths
    // that didn't return an explicit exit code. Treat as
    // TRANSIENT (exit 1) by default since most thrown
    // errors at this layer are infra-related (DB pool init,
    // ClickHouse connect, etc.). Permanent operator errors
    // (bad args, missing env) return 2 explicitly from main()
    // and don't hit this catch.
    process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    if (err instanceof Error && err.stack) {
      process.stderr.write(`${err.stack}\n`);
    }
    process.exit(1);
  });
