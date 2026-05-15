import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ValidationError } from '@ai-gateway/shared';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import { createDbClient } from './client.js';
import * as schema from './schema/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// __dirname = <repo>/packages/core/src/db
// repo root = four levels up
const MIGRATIONS_FOLDER = path.resolve(__dirname, '../../../../migrations/postgres');

export async function runMigrations(connectionString: string): Promise<void> {
  if (!connectionString) {
    throw new ValidationError('runMigrations: connection string is empty');
  }
  const client = createDbClient({ connectionString, schema });
  try {
    await migrate(client.db, { migrationsFolder: MIGRATIONS_FOLDER });
  } finally {
    await client.close();
  }
}

async function main(): Promise<void> {
  const isTest = process.argv.includes('--test');
  const envKey = isTest ? 'POSTGRES_TEST_URL' : 'POSTGRES_URL';
  const url = process.env[envKey];
  if (!url) {
    throw new ValidationError(`${envKey} must be set in environment to run migrations`);
  }
  process.stdout.write(`Applying migrations to ${isTest ? 'test' : 'dev'} database...\n`);
  await runMigrations(url);
  process.stdout.write('Migrations applied successfully.\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main();
}
