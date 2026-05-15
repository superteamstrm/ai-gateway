import { ValidationError } from '@ai-gateway/shared';
import { type ClickHouseConnection, createClickHouseClient } from './client.js';

/**
 * Opens a client against the integration-test ClickHouse database.
 *
 * Reads CLICKHOUSE_TEST_URL from the environment. Throws ValidationError
 * if unset so the failure is loud at the boundary instead of producing
 * a confusing "table not found" deep in a test.
 */
export function connectTestClickHouse(): ClickHouseConnection {
  const url = process.env.CLICKHOUSE_TEST_URL;
  if (!url) {
    throw new ValidationError(
      'CLICKHOUSE_TEST_URL must be set to run ClickHouse integration tests. ' +
        'Start docker-compose and copy .env.example to .env.',
    );
  }
  return createClickHouseClient({ url });
}

/**
 * TRUNCATEs every user table in the current database, leaving `_migrations`
 * intact so consecutive test runs don't reapply migrations.
 *
 * Discovery is via `system.tables` (current database scope), so any future
 * table created by a migration is truncated automatically — no per-test
 * maintenance.
 */
export async function truncateAllClickHouseTables(connection: ClickHouseConnection): Promise<void> {
  const rs = await connection.client.query({
    query: `
      SELECT name
      FROM system.tables
      WHERE database = currentDatabase()
        AND name != '_migrations'
        AND engine NOT LIKE '%View%'
    `,
    format: 'JSONEachRow',
  });
  const rows = (await rs.json()) as Array<{ name: string }>;
  for (const { name } of rows) {
    await connection.client.command({ query: `TRUNCATE TABLE ${name}` });
  }
}
