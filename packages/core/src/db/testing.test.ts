import { sql } from 'drizzle-orm';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { apiKeys, projects } from './schema/index.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from './testing.js';

describe.skipIf(!process.env.POSTGRES_TEST_URL)('test DB helpers', () => {
  let client: TestDbClient;

  beforeEach(async () => {
    client = connectTestDb();
    await truncateAllTables(client);
  });

  afterAll(async () => {
    if (client) {
      await client.close();
    }
  });

  it('connects to gateway_test and exposes the projects table', async () => {
    const rows = await client.db.select().from(projects);
    expect(rows).toEqual([]);
  });

  it('truncates a row inserted in the same test', async () => {
    const [inserted] = await client.db
      .insert(projects)
      .values({ name: 'truncate-fixture' })
      .returning({ id: projects.id });
    expect(inserted?.id).toBeTruthy();

    await truncateAllTables(client);

    const rows = await client.db.select().from(projects);
    expect(rows).toEqual([]);
  });

  it('truncates child rows via CASCADE from parent', async () => {
    const [project] = await client.db
      .insert(projects)
      .values({ name: 'cascade-fixture' })
      .returning({ id: projects.id });
    if (!project) throw new Error('project insert returned empty');

    await client.db.insert(apiKeys).values({
      projectId: project.id,
      keyHash: 'hash-cascade',
      keyPrefix: 'agw_test_cascade',
      label: 'cascade-test',
    });

    await truncateAllTables(client);

    const remainingKeys = await client.db.select().from(apiKeys);
    expect(remainingKeys).toEqual([]);
  });

  it('leaves drizzle migration metadata in place after truncate', async () => {
    await truncateAllTables(client);

    const result = await client.db.execute<{ count: string }>(sql`
      SELECT COUNT(*)::text AS count
      FROM information_schema.tables
      WHERE table_schema = 'drizzle' OR table_name LIKE '__drizzle_%'
    `);
    const count = Number(result.rows[0]?.count ?? 0);
    expect(count).toBeGreaterThan(0);
  });
});
