import { mkdtemp, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type ClickHouseConnection, createClickHouseClient } from './client.js';
import { runClickHouseMigrations } from './migrate.js';

const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;

describe.skipIf(!CLICKHOUSE_TEST_URL)('runClickHouseMigrations', () => {
  let migrationsDir: string;
  let connection: ClickHouseConnection;

  beforeAll(async () => {
    if (!CLICKHOUSE_TEST_URL) throw new Error('CLICKHOUSE_TEST_URL required');
    migrationsDir = await mkdtemp(path.join(tmpdir(), 'ch-migrate-test-'));
    connection = createClickHouseClient({ url: CLICKHOUSE_TEST_URL });
  });

  afterAll(async () => {
    // Drop everything (including ad-hoc test tables left by the last `it`)
    // and re-apply real migrations so the next test file starts on the
    // documented baseline schema. Without this restore, downstream files
    // would find an empty test DB and fail when they query request_events.
    await dropAllTables();
    await connection.close();
    await rm(migrationsDir, { recursive: true, force: true });
    if (CLICKHOUSE_TEST_URL) {
      await runClickHouseMigrations(CLICKHOUSE_TEST_URL);
    }
  });

  beforeEach(async () => {
    await dropAllTables();
    await clearFixtureDir();
  });

  async function dropAllTables(): Promise<void> {
    const rs = await connection.client.query({
      query: 'SELECT name FROM system.tables WHERE database = currentDatabase()',
      format: 'JSONEachRow',
    });
    const tables = (await rs.json()) as Array<{ name: string }>;
    for (const t of tables) {
      await connection.client.command({ query: `DROP TABLE IF EXISTS ${t.name}` });
    }
  }

  async function clearFixtureDir(): Promise<void> {
    const files = await readdir(migrationsDir);
    await Promise.all(files.map((f) => unlink(path.join(migrationsDir, f))));
  }

  async function writeMigration(name: string, sql: string): Promise<void> {
    await writeFile(path.join(migrationsDir, name), sql);
  }

  async function countMigrationsApplied(): Promise<number> {
    const rs = await connection.client.query({
      query: 'SELECT count() AS c FROM _migrations',
      format: 'JSONEachRow',
    });
    const rows = (await rs.json()) as Array<{ c: string }>;
    return Number(rows[0]?.c ?? 0);
  }

  async function tableExists(name: string): Promise<boolean> {
    const rs = await connection.client.query({
      query:
        'SELECT count() AS c FROM system.tables WHERE database = currentDatabase() AND name = {n:String}',
      query_params: { n: name },
      format: 'JSONEachRow',
    });
    const rows = (await rs.json()) as Array<{ c: string }>;
    return Number(rows[0]?.c ?? 0) > 0;
  }

  it('creates _migrations and applies new migration files', async () => {
    if (!CLICKHOUSE_TEST_URL) return;
    await writeMigration(
      '0000_test_table.sql',
      'CREATE TABLE ch_migrate_test (x UInt32) ENGINE = MergeTree ORDER BY x',
    );

    const result = await runClickHouseMigrations(CLICKHOUSE_TEST_URL, { migrationsDir });
    expect(result.applied).toEqual(['0000_test_table.sql']);
    expect(await tableExists('ch_migrate_test')).toBe(true);
    expect(await tableExists('_migrations')).toBe(true);
    expect(await countMigrationsApplied()).toBe(1);
  });

  it('re-run after success is a no-op (idempotency)', async () => {
    if (!CLICKHOUSE_TEST_URL) return;
    await writeMigration(
      '0000_idem.sql',
      'CREATE TABLE ch_idem_test (x UInt32) ENGINE = MergeTree ORDER BY x',
    );

    await runClickHouseMigrations(CLICKHOUSE_TEST_URL, { migrationsDir });
    const countAfterFirst = await countMigrationsApplied();

    const second = await runClickHouseMigrations(CLICKHOUSE_TEST_URL, { migrationsDir });
    expect(second.applied).toEqual([]);
    expect(await countMigrationsApplied()).toBe(countAfterFirst);
  });

  it('handles multi-statement migrations via --> statement-breakpoint', async () => {
    if (!CLICKHOUSE_TEST_URL) return;
    await writeMigration(
      '0000_multi.sql',
      [
        'CREATE TABLE ch_multi_a (x UInt32) ENGINE = MergeTree ORDER BY x;',
        '--> statement-breakpoint',
        'CREATE TABLE ch_multi_b (y UInt32) ENGINE = MergeTree ORDER BY y;',
      ].join('\n'),
    );
    await runClickHouseMigrations(CLICKHOUSE_TEST_URL, { migrationsDir });
    expect(await tableExists('ch_multi_a')).toBe(true);
    expect(await tableExists('ch_multi_b')).toBe(true);
  });

  it('applies only new files when an older one is already recorded', async () => {
    if (!CLICKHOUSE_TEST_URL) return;
    await writeMigration(
      '0000_a.sql',
      'CREATE TABLE ch_step_a (x UInt32) ENGINE = MergeTree ORDER BY x',
    );
    await runClickHouseMigrations(CLICKHOUSE_TEST_URL, { migrationsDir });

    await writeMigration(
      '0001_b.sql',
      'CREATE TABLE ch_step_b (y UInt32) ENGINE = MergeTree ORDER BY y',
    );
    const second = await runClickHouseMigrations(CLICKHOUSE_TEST_URL, { migrationsDir });
    expect(second.applied).toEqual(['0001_b.sql']);
    expect(await tableExists('ch_step_a')).toBe(true);
    expect(await tableExists('ch_step_b')).toBe(true);
    expect(await countMigrationsApplied()).toBe(2);
  });

  it('ignores non-.sql files in the migrations directory', async () => {
    if (!CLICKHOUSE_TEST_URL) return;
    await writeMigration(
      '0000_real.sql',
      'CREATE TABLE ch_real (x UInt32) ENGINE = MergeTree ORDER BY x',
    );
    await writeMigration('README.md', '# not a migration');

    const result = await runClickHouseMigrations(CLICKHOUSE_TEST_URL, { migrationsDir });
    expect(result.applied).toEqual(['0000_real.sql']);
  });
});
