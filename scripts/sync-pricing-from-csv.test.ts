import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDbClient, pricing, schema } from '@ai-gateway/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;

/**
 * End-to-end smoke test for the operator CLI. Spawns the script
 * via tsx and inspects stdout/stderr/exit code. Goes through the
 * SAME path operators hit:
 *
 *   1. CLI arg parsing (positional <csv-path>).
 *   2. POSTGRES_URL resolution from env (we pass POSTGRES_TEST_URL
 *      via the spawn env so the import lands in gateway_test).
 *   3. Real DB connection.
 *   4. Real CSV file read.
 *   5. Real upsert path through pricingRepo.
 *   6. Real JSON summary printed to stdout.
 *
 * Coverage the unit + integration tests already give: parsing,
 * validation, upsert behavior. What THIS test adds: the CLI
 * wrapper itself — arg parsing, env handling, stdout JSON-line
 * shape, exit code mapping.
 *
 * Skipped when POSTGRES_TEST_URL isn't set (mirrors the rest of
 * the integration suite).
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = resolve(__dirname, 'sync-pricing-from-csv.ts');

interface CliResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

async function runCli(args: string[]): Promise<CliResult> {
  return await new Promise<CliResult>((resolvePromise, rejectPromise) => {
    // Use `pnpm exec tsx` so we hit the workspace-installed tsx
    // without depending on a globally-installed binary.
    const proc = spawn('pnpm', ['exec', 'tsx', CLI_PATH, ...args], {
      env: {
        ...process.env,
        POSTGRES_URL: POSTGRES_TEST_URL ?? '',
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

describe.skipIf(!POSTGRES_TEST_URL)('sync-pricing-from-csv CLI (smoke)', () => {
  let db: ReturnType<typeof createDbClient<typeof schema>>;
  let tmpDir: string;

  beforeAll(async () => {
    // describe.skipIf above guarantees POSTGRES_TEST_URL is set
    // by the time we run, so the empty-string fallback is dead
    // code — keeping it for typecheck rather than a non-null
    // assertion biome flags.
    db = createDbClient({
      connectionString: POSTGRES_TEST_URL ?? '',
      schema,
    });
    tmpDir = await mkdtemp(join(tmpdir(), 'cli-sync-pricing-'));
  });

  afterAll(async () => {
    await db.close();
    await rm(tmpDir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    // Clean only the pricing table; this test doesn't touch other
    // tables. Avoid truncate-all (which the core's test helper does
    // but isn't part of the public surface).
    await db.db.delete(pricing);
  });

  it('happy path — exit 0, summary parsed, row landed in DB', async () => {
    const csvPath = join(tmpDir, 'happy.csv');
    await writeFile(
      csvPath,
      'provider,model,unit,unit_price_usd\nfal,fal-ai/flux/dev,image,0.025\n',
      'utf8',
    );

    const { code, stdout, stderr } = await runCli([csvPath]);
    expect(code).toBe(0);
    // stderr now carries the human-readable one-line summary.
    expect(stderr).toMatch(/\[sync-pricing-from-csv\] SUCCESS: inserted=1/);

    // Last JSON line in stdout is the summary.
    const lines = stdout
      .trim()
      .split('\n')
      .filter((l) => l.length > 0);
    const summary = JSON.parse(lines[lines.length - 1] ?? '{}');
    expect(summary).toMatchObject({
      status: 'success',
      counts: { inserted: 1, updated: 0, unchanged: 0, row_rejected: 0 },
    });

    // Per-row line precedes the summary.
    const perRow = JSON.parse(lines[0] ?? '{}');
    expect(perRow).toMatchObject({ outcome: 'inserted', lineNumber: 2 });

    // DB has the row.
    const rows = await db.db.select().from(pricing);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.unitPriceUsd).toBe('0.02500000');
  }, 30000);

  it('partial path — exit 0, summary shows row_rejected count', async () => {
    const csvPath = join(tmpDir, 'partial.csv');
    await writeFile(
      csvPath,
      [
        'provider,model,unit,unit_price_usd',
        'fal,fal-ai/flux/dev,image,0.025', // ok
        'replicate,foo,image,0.01', // rejected (provider != fal)
      ]
        .join('\n')
        .concat('\n'),
      'utf8',
    );
    const { code, stdout } = await runCli([csvPath]);
    // Partial exits 0 — operator-curated workflow allows partial-
    // success (see CLI JSDoc). Operator parses summary for
    // actionable counts.
    expect(code).toBe(0);

    const lines = stdout
      .trim()
      .split('\n')
      .filter((l) => l.length > 0);
    const summary = JSON.parse(lines[lines.length - 1] ?? '{}');
    expect(summary).toMatchObject({
      status: 'partial',
      counts: { inserted: 1, row_rejected: 1 },
    });
  }, 30000);

  it('fail path (header invalid) — exit 1, fileError in summary', async () => {
    const csvPath = join(tmpDir, 'bad-header.csv');
    await writeFile(csvPath, 'provider,model,unit\nfal,fal-ai/flux/dev,image\n', 'utf8');
    const { code, stdout } = await runCli([csvPath]);
    expect(code).toBe(1);

    const lines = stdout
      .trim()
      .split('\n')
      .filter((l) => l.length > 0);
    const summary = JSON.parse(lines[lines.length - 1] ?? '{}');
    expect(summary).toMatchObject({ status: 'fail' });
    expect(summary.fileError).toMatch(/missing: unit_price_usd/);
  }, 30000);

  it('missing arg — exit 2, usage printed to stderr', async () => {
    const { code, stderr } = await runCli([]);
    expect(code).toBe(2);
    expect(stderr).toMatch(/Usage:/);
    expect(stderr).toMatch(/csv-path/);
  }, 30000);
});
