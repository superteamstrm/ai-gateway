import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { ClickHouseConnection } from './client.js';
import { connectTestClickHouse, truncateAllClickHouseTables } from './testing.js';

const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;

describe.skipIf(!CLICKHOUSE_TEST_URL)('ClickHouse test helpers', () => {
  let connection: ClickHouseConnection;

  beforeAll(() => {
    connection = connectTestClickHouse();
  });

  afterAll(async () => {
    // Cleanup must NOT swallow errors silently — a failed close in CI would
    // mask the cause of resource leaks across the rest of the suite.
    try {
      await truncateAllClickHouseTables(connection);
      await connection.close();
    } catch (err) {
      console.error('[testing.test.ts] afterAll cleanup failed:', err);
      throw err;
    }
  });

  beforeEach(async () => {
    await truncateAllClickHouseTables(connection);
  });

  async function insertRequestEvent(): Promise<void> {
    await connection.client.insert({
      table: 'request_events',
      values: [
        {
          project_id: '11111111-1111-1111-1111-111111111111',
          project_name: 'test',
          provider: 'fal',
          model: 'm',
          endpoint: '/v1/queue/submit',
          status: 'completed',
          http_status: 200,
          latency_ms: 100,
          request_bytes: 0,
          response_bytes: 0,
          is_unpriced: 0,
          auth_source: 'jwt',
          fal_request_id: 'req-1',
          cost_unit: 'image',
        },
      ],
      format: 'JSONEachRow',
    });
  }

  async function countRequestEvents(): Promise<number> {
    const rs = await connection.client.query({
      query: 'SELECT count() AS c FROM request_events',
      format: 'JSONEachRow',
    });
    const rows = (await rs.json()) as Array<{ c: string }>;
    return Number(rows[0]?.c ?? 0);
  }

  async function countMigrationsTracked(): Promise<number> {
    const rs = await connection.client.query({
      query: 'SELECT count() AS c FROM _migrations',
      format: 'JSONEachRow',
    });
    const rows = (await rs.json()) as Array<{ c: string }>;
    return Number(rows[0]?.c ?? 0);
  }

  it('connects to gateway_test and exposes a usable client', async () => {
    const rs = await connection.client.query({
      query: 'SELECT currentDatabase() AS db',
      format: 'JSONEachRow',
    });
    const rows = (await rs.json()) as Array<{ db: string }>;
    expect(rows[0]?.db).toBe('gateway_test');
  });

  it('truncateAllClickHouseTables removes user rows from request_events', async () => {
    await insertRequestEvent();
    expect(await countRequestEvents()).toBe(1);

    await truncateAllClickHouseTables(connection);

    expect(await countRequestEvents()).toBe(0);
  });

  it('truncateAllClickHouseTables leaves the _migrations table intact', async () => {
    const before = await countMigrationsTracked();
    expect(before).toBeGreaterThan(0); // 0000_request_events should already be applied

    await truncateAllClickHouseTables(connection);

    const after = await countMigrationsTracked();
    expect(after).toBe(before);
  });

  it('truncateAllClickHouseTables is a no-op when there are no user rows', async () => {
    await truncateAllClickHouseTables(connection);
    await truncateAllClickHouseTables(connection);
    expect(await countRequestEvents()).toBe(0);
  });
});
