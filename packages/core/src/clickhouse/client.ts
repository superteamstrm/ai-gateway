import { type ClickHouseClient, createClient } from '@clickhouse/client';

export interface CreateClickHouseClientOptions {
  readonly url: string;
  /**
   * Defaults from the URL when omitted. Useful for overriding the schema name
   * when the URL points at the server root.
   */
  readonly database?: string;
}

export interface ClickHouseConnection {
  readonly client: ClickHouseClient;
  readonly close: () => Promise<void>;
}

/**
 * Thin factory around @clickhouse/client's createClient that returns the raw
 * client plus a typed close() to keep parity with the Postgres DbClient
 * shape (db.close()).
 */
export function createClickHouseClient(
  options: CreateClickHouseClientOptions,
): ClickHouseConnection {
  const client = createClient({
    url: options.url,
    database: options.database,
  });
  return {
    client,
    close: () => client.close(),
  };
}
