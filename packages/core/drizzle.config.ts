import { defineConfig } from 'drizzle-kit';

const url = process.env.POSTGRES_URL ?? 'postgres://gateway:gateway@localhost:5432/gateway';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/*.ts',
  out: '../../migrations/postgres',
  dbCredentials: { url },
  verbose: true,
  strict: true,
});
