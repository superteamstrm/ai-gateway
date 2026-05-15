import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ValidationError } from '@ai-gateway/shared';
import type { ClickHouseClient } from '@clickhouse/client';
import { createClickHouseClient } from './client.js';

const STATEMENT_SEPARATOR = '--> statement-breakpoint';

export interface RunClickHouseMigrationsOptions {
  /** Override the default migrations directory (repo-root migrations/clickhouse/). */
  readonly migrationsDir?: string;
}

export interface ClickHouseMigrationResult {
  readonly applied: ReadonlyArray<string>;
}

/**
 * Applies pending ClickHouse migrations and records each one in `_migrations`.
 *
 * - Idempotent: re-running after a successful migration is a no-op because
 *   names that already appear in `_migrations` are skipped.
 * - Per-file: each .sql file is parsed for `--> statement-breakpoint`
 *   markers (Drizzle convention reused here) and executed statement by
 *   statement via `client.command`.
 * - Order: file names are sorted lexicographically — timestamp-prefixed
 *   names (`0000_*.sql`, `0001_*.sql`, ...) sort correctly.
 *
 * ClickHouse has no real transactions, so a crash between executing a
 * migration's last statement and INSERTing into `_migrations` would cause
 * the next run to re-execute that file. All migrations must therefore be
 * idempotent at the DDL level (`CREATE TABLE IF NOT EXISTS`, etc.).
 */
export async function runClickHouseMigrations(
  connectionString: string,
  options: RunClickHouseMigrationsOptions = {},
): Promise<ClickHouseMigrationResult> {
  if (!connectionString) {
    throw new ValidationError('runClickHouseMigrations: connection string is empty');
  }
  const dir = options.migrationsDir ?? defaultMigrationsDir();
  const connection = createClickHouseClient({ url: connectionString });
  try {
    await ensureMigrationsTable(connection.client);
    const alreadyApplied = await loadAppliedNames(connection.client);
    const files = await listMigrationFiles(dir);

    const applied: string[] = [];
    for (const name of files) {
      if (alreadyApplied.has(name)) continue;

      const sql = await readFile(path.join(dir, name), 'utf8');
      const statements = sql
        .split(STATEMENT_SEPARATOR)
        .map((s) => s.trim())
        .filter((s) => s.length > 0);

      for (const stmt of statements) {
        await connection.client.command({ query: stmt });
      }

      await connection.client.insert({
        table: '_migrations',
        values: [{ name }],
        format: 'JSONEachRow',
      });

      applied.push(name);
    }
    return { applied };
  } finally {
    await connection.close();
  }
}

async function ensureMigrationsTable(client: ClickHouseClient): Promise<void> {
  await client.command({
    query: `
      CREATE TABLE IF NOT EXISTS _migrations (
        name       String,
        applied_at DateTime DEFAULT now()
      )
      ENGINE = MergeTree
      ORDER BY applied_at
    `,
  });
}

async function loadAppliedNames(client: ClickHouseClient): Promise<Set<string>> {
  const rs = await client.query({
    query: 'SELECT name FROM _migrations',
    format: 'JSONEachRow',
  });
  const rows = (await rs.json()) as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

async function listMigrationFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir);
  return entries.filter((name) => name.endsWith('.sql')).sort();
}

function defaultMigrationsDir(): string {
  const fileName = fileURLToPath(import.meta.url);
  // packages/core/src/clickhouse/migrate.ts → repo root is 4 levels up.
  return path.resolve(path.dirname(fileName), '../../../../migrations/clickhouse');
}

async function main(): Promise<void> {
  const isTest = process.argv.includes('--test');
  const envKey = isTest ? 'CLICKHOUSE_TEST_URL' : 'CLICKHOUSE_URL';
  const url = process.env[envKey];
  if (!url) {
    throw new ValidationError(`${envKey} must be set in environment to run ClickHouse migrations`);
  }
  process.stdout.write(`Applying ClickHouse migrations to ${isTest ? 'test' : 'dev'}...\n`);
  const { applied } = await runClickHouseMigrations(url);
  if (applied.length === 0) {
    process.stdout.write('No new migrations.\n');
    return;
  }
  process.stdout.write(`Applied ${applied.length} migration(s):\n`);
  for (const name of applied) {
    process.stdout.write(`  ${name}\n`);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main();
}
