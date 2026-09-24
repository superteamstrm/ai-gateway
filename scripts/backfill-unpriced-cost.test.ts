import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * Regression pin for how `ops/scripts/backfill-unpriced-cost.sh` hands its
 * arguments to the remote shell.
 *
 * `ssh host bash -s -- "$MODEL" "$DAYS" …` does NOT pass five arguments.
 * ssh joins everything after the host into ONE command string and the
 * remote shell word-splits it again, so an EMPTY argument disappears in
 * transit. In discovery mode (no model) only four arguments arrived and
 * `set -u` aborted on `$5` before the script printed anything:
 *
 *     bash: line 2: $5: unbound variable
 *
 * Which reads as a broken script rather than as a quoting problem — and it
 * was invisible in `LOCAL=1`, where `bash -c … _ "$MODEL"` passes arguments
 * directly with no re-parse. So the production path was completely
 * unusable while every local exercise of the script passed.
 *
 * The fix renders the arguments with `printf %q`, which writes an empty
 * string as `''` and survives the re-parse.
 *
 * These tests drive the script through a stand-in for ssh that reproduces
 * the join-and-re-parse exactly. They assert on how far execution got: with
 * the bug it dies on line 2 of the remote body (argument assignment), and
 * without it reaches the `cd /opt/ai-gateway` on line 8 — which fails here,
 * because this is a laptop and not the production host. That failure IS the
 * pass condition: it can only be reached with all five arguments bound.
 */

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const SCRIPT = join(REPO_ROOT, 'ops/scripts/backfill-unpriced-cost.sh');

const fakeSshDir = mkdtempSync(join(tmpdir(), 'backfill-ssh-'));
const FAKE_SSH = join(fakeSshDir, 'fake-ssh');
writeFileSync(
  FAKE_SSH,
  [
    '#!/usr/bin/env bash',
    '# Stand-in for ssh: drop the host, then join the remaining arguments',
    '# into one string and let a shell re-parse it — exactly what ssh does,',
    '# and exactly where an empty argument used to be lost.',
    'shift',
    'exec bash -c "$*"',
    '',
  ].join('\n'),
);
chmodSync(FAKE_SSH, 0o755);

afterAll(() => {
  // mkdtemp lives under the OS temp dir; leaving the two files is harmless
  // and cheaper than racing a rimraf against a still-running child.
});

interface RunResult {
  readonly code: number | null;
  readonly stderr: string;
  readonly stdout: string;
}

async function runScript(args: readonly string[], env: NodeJS.ProcessEnv = {}): Promise<RunResult> {
  return await new Promise<RunResult>((resolvePromise, rejectPromise) => {
    const proc = spawn(SCRIPT, [...args], {
      cwd: REPO_ROOT,
      env: { ...process.env, ...env },
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    proc.stdout.on('data', (c: Buffer) => out.push(c));
    proc.stderr.on('data', (c: Buffer) => err.push(c));
    proc.on('close', (code) =>
      resolvePromise({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      }),
    );
    proc.on('error', (e) => rejectPromise(e));
  });
}

describe('backfill-unpriced-cost.sh — remote argument handoff', () => {
  it('passes all five arguments in discovery mode, where the model is empty', async () => {
    const { stderr } = await runScript([], { SSH_BIN: FAKE_SSH });
    // The exact failure this pins. `$5` is the APPLY flag; unbound means
    // the empty model argument was swallowed by the re-parse.
    expect(stderr).not.toMatch(/unbound variable/);
    // Proof it reached the body: line 8 is the `cd` into the deploy dir.
    expect(stderr).toMatch(/\/opt\/ai-gateway/);
  }, 30000);

  it('passes all five arguments when a model is given', async () => {
    const { stderr } = await runScript(['gemini-3.6-flash'], { SSH_BIN: FAKE_SSH });
    expect(stderr).not.toMatch(/unbound variable/);
    expect(stderr).toMatch(/\/opt\/ai-gateway/);
  }, 30000);

  it('rejects a non-numeric window before reaching for the network', async () => {
    const { code, stderr } = await runScript(['gemini-3.6-flash', 'yesterday'], {
      SSH_BIN: FAKE_SSH,
    });
    expect(code).toBe(2);
    expect(stderr).toMatch(/days must be a non-negative integer/);
  }, 30000);

  it('prints usage and exits 0 for --help without touching ssh', async () => {
    // No SSH_BIN: --help must not reach the network at all, so a missing
    // stand-in cannot matter.
    const { code, stderr } = await runScript(['--help']);
    expect(code).toBe(0);
    expect(stderr).toMatch(/Usage:/);
    expect(stderr).toMatch(/APPLY=1/);
  }, 30000);
});
