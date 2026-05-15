import { ValidationError } from '@ai-gateway/shared';
import { sql } from 'drizzle-orm';
import { type DbClient, createDbClient } from './client.js';
import * as schema from './schema/index.js';

export type TestDbClient = DbClient<typeof schema>;

/**
 * Opens a pooled connection to the integration-test Postgres database.
 *
 * Reads POSTGRES_TEST_URL from the environment. Throws a ValidationError if
 * unset so the failure is loud at the boundary instead of producing an
 * undefined-cast deeper in the stack.
 */
export function connectTestDb(): TestDbClient {
  const url = process.env.POSTGRES_TEST_URL;
  if (!url) {
    throw new ValidationError(
      'POSTGRES_TEST_URL must be set to run database integration tests. ' +
        'Start docker-compose and copy .env.example to .env.',
    );
  }
  return createDbClient({ connectionString: url, schema, poolConfig: { max: 4 } });
}

/**
 * Truncates every user-defined table in the public schema, restarting
 * identity sequences and following foreign keys via CASCADE.
 *
 * Drizzle's migration tracking table (__drizzle_migrations and friends)
 * is preserved so consecutive test runs don't re-trigger migrations.
 */
export async function truncateAllTables(client: TestDbClient): Promise<void> {
  await client.db.execute(sql`
    DO $$
    DECLARE r RECORD;
    BEGIN
      FOR r IN
        SELECT tablename
        FROM pg_tables
        WHERE schemaname = 'public'
          AND tablename NOT LIKE '\\_\\_drizzle\\_%' ESCAPE '\\'
      LOOP
        EXECUTE 'TRUNCATE TABLE public.' || quote_ident(r.tablename) ||
                ' RESTART IDENTITY CASCADE';
      END LOOP;
    END $$;
  `);
}
