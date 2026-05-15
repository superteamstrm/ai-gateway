import { runClickHouseMigrations } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';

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

void main();
