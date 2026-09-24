import { spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * Registration smoke for the root-level pnpm aliases that
 * operators actually type. The CLI smoke tests in
 * sync-pricing-from-csv.test.ts and reconcile-enter-manual.test.ts
 * spawn the TS files DIRECTLY via tsx — they don't exercise the
 * `pnpm sync:pricing-from-csv` / `pnpm reconcile:enter-manual`
 * alias chain that operators go through.
 *
 * This file fills that gap. Each test:
 *
 *   1. Runs the root-level `pnpm <alias>` (no args) from the
 *      repo root.
 *   2. Asserts the alias resolves through pnpm's workspace
 *      filter to the scripts subpackage, which resolves the
 *      script name to its .ts file, which runs via tsx.
 *   3. Catches the exit code from the CLI's "missing args"
 *      validation path (exit 2 — the script ran, parsed args,
 *      found them missing, printed usage).
 *
 * If the registration chain is broken anywhere (typo in root
 * package.json alias, scripts/package.json script name, file
 * rename), we'd get exit code != 2 (likely pnpm error code).
 *
 * Skipped when there's no docker compose infra — these tests
 * don't actually touch the DB but the script imports
 * @ai-gateway/core which transitively loads ioredis / pg
 * clients. Those need the env to be sane enough to construct
 * (they don't connect until used).
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

interface PnpmRunResult {
  readonly code: number | null;
  readonly stderr: string;
}

/** Run `pnpm <alias> [args…]` from the repo root. */
async function runPnpmAlias(alias: string, args: readonly string[] = []): Promise<PnpmRunResult> {
  return await new Promise<PnpmRunResult>((resolvePromise, rejectPromise) => {
    const proc = spawn('pnpm', [alias, ...args], {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        // Provide minimal env so the script imports don't crash
        // during module load (they read POSTGRES_URL at function
        // entry, not at import). Both URLs are placeholder; the
        // CLIs hit the args-missing path before they connect.
        POSTGRES_URL: process.env.POSTGRES_URL ?? 'postgres://x:y@127.0.0.1:65535/x',
        CLICKHOUSE_URL: process.env.CLICKHOUSE_URL ?? 'http://x:y@127.0.0.1:65535/x',
      },
    });
    const stderrChunks: Buffer[] = [];
    proc.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    proc.on('close', (code) => {
      resolvePromise({
        code,
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    proc.on('error', (err) => rejectPromise(err));
  });
}

describe('Root-level pnpm aliases — registration chain (smoke)', () => {
  it('`pnpm sync:pricing-from-csv` resolves and runs the CLI', async () => {
    const { code, stderr } = await runPnpmAlias('sync:pricing-from-csv');
    // Exit 2 = CLI ran, parsed args, found <csv-path> missing,
    // printed usage. ANY non-2 code would mean a registration
    // break (pnpm error, file not found, tsx error).
    expect(code).toBe(2);
    expect(stderr).toMatch(/Usage:/);
    expect(stderr).toMatch(/csv-path/);
  }, 30000);

  it('`pnpm reconcile:enter-manual` resolves and runs the CLI', async () => {
    const { code, stderr } = await runPnpmAlias('reconcile:enter-manual');
    expect(code).toBe(2);
    expect(stderr).toMatch(/Usage:/);
    expect(stderr).toMatch(/YYYY-MM-DD/);
    expect(stderr).toMatch(/fal-billed-usd/);
  }, 30000);

  it('`pnpm report:generations` resolves and runs the script', async () => {
    // Unlike the two above this is a shell script under ops/scripts,
    // reached through the alias rather than the scripts workspace — so
    // this also pins that the file stays executable (a lost +x bit
    // surfaces as a pnpm ENOENT, not as exit 2).
    const { code, stderr } = await runPnpmAlias('report:generations');
    expect(code).toBe(2);
    expect(stderr).toMatch(/Usage:/);
    expect(stderr).toMatch(/project_id/);
  }, 30000);

  it('`pnpm backfill:unpriced --help` resolves and runs the script', async () => {
    // `--help`, not no-args: with no arguments this script enters its
    // discovery mode, which ssh-es to production to list what is
    // unpriced. Read-only, but a unit test must not reach for the
    // network — so the registration is pinned through the help path,
    // which exits 0 before touching anything.
    const { code, stderr } = await runPnpmAlias('backfill:unpriced', ['--help']);
    expect(code).toBe(0);
    expect(stderr).toMatch(/Usage:/);
    expect(stderr).toMatch(/APPLY=1/);
  }, 30000);
});
