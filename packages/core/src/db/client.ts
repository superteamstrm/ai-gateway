import { type NodePgDatabase, drizzle } from 'drizzle-orm/node-postgres';
import { Pool, type PoolConfig } from 'pg';

export interface CreateDbClientOptions<TSchema extends Record<string, unknown>> {
  readonly connectionString: string;
  readonly schema: TSchema;
  readonly poolConfig?: Pick<PoolConfig, 'max' | 'idleTimeoutMillis'>;
}

export interface DbClient<TSchema extends Record<string, unknown>> {
  readonly db: NodePgDatabase<TSchema>;
  readonly pool: Pool;
  readonly close: () => Promise<void>;
}

export function createDbClient<TSchema extends Record<string, unknown>>(
  options: CreateDbClientOptions<TSchema>,
): DbClient<TSchema> {
  const pool = new Pool({
    connectionString: options.connectionString,
    max: options.poolConfig?.max ?? 10,
    idleTimeoutMillis: options.poolConfig?.idleTimeoutMillis ?? 30_000,
  });

  const db = drizzle(pool, { schema: options.schema });

  return {
    db,
    pool,
    close: () => pool.end(),
  };
}
