import {
  ApiKeyService,
  apiKeys,
  createApiKeysRepo,
  createDbClient,
  createRedisClient,
  projects,
  schema,
} from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import { and, eq, isNull } from 'drizzle-orm';

interface DevProjectFixture {
  readonly id: string;
  readonly name: string;
  readonly firebaseAud: string | null;
  readonly keyLabel: string;
}

const DEV_PROJECTS: ReadonlyArray<DevProjectFixture> = [
  {
    id: '11111111-1111-1111-1111-111111111111',
    name: 'dev-firebase-app',
    firebaseAud: 'dev-firebase-app',
    keyLabel: 'dev-firebase-app-key',
  },
  {
    id: '22222222-2222-2222-2222-222222222222',
    name: 'dev-server-app',
    firebaseAud: null,
    keyLabel: 'dev-server-app-key',
  },
];

async function main(): Promise<void> {
  const postgresUrl = process.env.POSTGRES_URL;
  if (!postgresUrl) {
    throw new ValidationError('POSTGRES_URL must be set');
  }
  const redisUrl = process.env.REDIS_URL;
  if (!redisUrl) {
    throw new ValidationError('REDIS_URL must be set');
  }

  const db = createDbClient({ connectionString: postgresUrl, schema });
  const redis = createRedisClient({ url: redisUrl });
  const service = new ApiKeyService({
    apiKeysRepo: createApiKeysRepo(db),
    redis,
  });

  process.stdout.write('Seeding dev environment...\n\n');

  try {
    for (const fixture of DEV_PROJECTS) {
      const beforeCount = (
        await db.db.select({ id: projects.id }).from(projects).where(eq(projects.id, fixture.id))
      ).length;

      await db.db
        .insert(projects)
        .values({
          id: fixture.id,
          name: fixture.name,
          firebaseAud: fixture.firebaseAud,
        })
        .onConflictDoNothing({ target: projects.id });

      const projectStatus = beforeCount === 0 ? 'created' : 'existed';
      process.stdout.write(`Project ${fixture.name} (${projectStatus})\n`);
      process.stdout.write(`  id:           ${fixture.id}\n`);
      process.stdout.write(`  firebase_aud: ${fixture.firebaseAud ?? 'null'}\n`);

      const existingKeys = await db.db
        .select({ id: apiKeys.id, keyPrefix: apiKeys.keyPrefix })
        .from(apiKeys)
        .where(
          and(
            eq(apiKeys.projectId, fixture.id),
            eq(apiKeys.label, fixture.keyLabel),
            isNull(apiKeys.revokedAt),
          ),
        )
        .limit(1);

      if (existingKeys.length > 0) {
        const existing = existingKeys[0];
        process.stdout.write(
          `  api_key:      already exists (${existing?.keyPrefix}) — skipping\n\n`,
        );
        continue;
      }

      const { apiKey, plaintext } = await service.createApiKey({
        projectId: fixture.id,
        label: fixture.keyLabel,
        env: 'test',
      });
      process.stdout.write(`  api_key:      ${apiKey.keyPrefix} (CREATED — shown ONCE below)\n`);
      process.stdout.write(`  plaintext:    ${plaintext}\n\n`);
    }

    process.stdout.write('Seed complete.\n');
  } finally {
    await db.close();
    await redis.quit();
  }
}

void main();
