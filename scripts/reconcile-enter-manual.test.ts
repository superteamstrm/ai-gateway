import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type ClickHouseConnection,
  connectTestClickHouse,
  createDbClient,
  schema,
  truncateAllClickHouseTables,
} from '@ai-gateway/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;
const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;
const skip = !POSTGRES_TEST_URL || !CLICKHOUSE_TEST_URL;

/**
 * End-to-end smoke test for the reconcile CLI. Same shape as
 * sync-pricing-from-csv.test.ts — spawn via tsx, inspect
 * stdout/stderr/exit. Covers the CLI wrapper (arg validation,
 * env handling, stdout JSON-line shape, stderr human summary,
 * exit code mapping). Job-level behavior is covered by the
 * integration test in
 * packages/core/src/jobs/reconcile-from-manual-entry-job.test.ts.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, 'reconcile-enter-manual.ts');

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCli(args: string[]): Promise<CliResult> {
  return await new Promise<CliResult>((resolvePromise, rejectPromise) => {
    const proc = spawn('pnpm', ['exec', 'tsx', CLI_PATH, ...args], {
      env: {
        ...process.env,
        POSTGRES_URL: POSTGRES_TEST_URL ?? '',
        CLICKHOUSE_URL: CLICKHOUSE_TEST_URL ?? '',
      },
      cwd: __dirname,
    });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    proc.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    proc.on('close', (code) => {
      resolvePromise({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    proc.on('error', (err) => rejectPromise(err));
  });
}

describe.skipIf(skip)('reconcile-enter-manual CLI (smoke)', () => {
  let db: ReturnType<typeof createDbClient<typeof schema>>;
  let ch: ClickHouseConnection;

  beforeAll(async () => {
    db = createDbClient({
      connectionString: POSTGRES_TEST_URL ?? '',
      schema,
    });
    ch = connectTestClickHouse();
  });

  afterAll(async () => {
    await Promise.allSettled([db.close(), ch.close()]);
  });

  beforeEach(async () => {
    // Clean billing_reconciliation + CH events between tests.
    await db.db.execute('TRUNCATE TABLE billing_reconciliation' as never);
    await truncateAllClickHouseTables(ch);
  });

  it('happy path — exit 0, summary parsed, stderr carries human summary', async () => {
    const { code, stdout, stderr } = await runCli(['2026-05-18', '0.00']);
    expect(code).toBe(0);
    // stdout has one JSON-line summary.
    const summary = JSON.parse(stdout.trim());
    expect(summary).toMatchObject({
      status: 'success',
      periodDate: '2026-05-18',
      driftLevel: 'silent', // 0/0 case
    });
    // stderr has the human one-liner.
    expect(stderr).toMatch(/\[reconcile:enter-manual\] SILENT: period=2026-05-18/);
  }, 30000);

  it('rejects future period_date with exit 2 + targeted error', async () => {
    // Pick a clearly-future date.
    const { code, stderr } = await runCli(['2099-12-31', '100.00']);
    expect(code).toBe(2);
    expect(stderr).toMatch(/in the future/);
    // No JSON summary on validation failure.
  }, 30000);

  it('rejects malformed YYYY-MM-DD with exit 2 + targeted error', async () => {
    const { code, stderr } = await runCli(['2026/05/18', '100.00']);
    expect(code).toBe(2);
    expect(stderr).toMatch(/YYYY-MM-DD/);
  }, 30000);

  it('rejects non-numeric fal_billed_usd with exit 2 + actionable error', async () => {
    const { code, stderr } = await runCli(['2026-05-18', '$100.00']);
    expect(code).toBe(2);
    // Error message includes the offending value AND the format hint.
    expect(stderr).toMatch(/'\$100\.00'/);
    expect(stderr).toMatch(/no '\$' or commas/);
  }, 30000);

  it('rejects missing args with exit 2 + Usage to stderr', async () => {
    const { code, stderr } = await runCli([]);
    expect(code).toBe(2);
    expect(stderr).toMatch(/Usage:/);
    expect(stderr).toMatch(/YYYY-MM-DD/);
    expect(stderr).toMatch(/fal-billed-usd/);
  }, 30000);

  it('warns on > $10,000 but still runs (soft warning)', async () => {
    const { code, stderr } = await runCli(['2026-05-18', '99999.00']);
    expect(code).toBe(0); // ran successfully
    expect(stderr).toMatch(/WARNING.*\$10,000/);
    expect(stderr).toMatch(/missing decimal point/);
    // Summary still produced — warning didn't block.
    expect(stderr).toMatch(/SIGNIFICANT|MODERATE|SILENT/);
  }, 30000);
});
