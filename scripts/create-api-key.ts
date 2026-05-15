import { parseArgs } from 'node:util';
import {
  ApiKeyService,
  createApiKeysRepo,
  createDbClient,
  createRedisClient,
  schema,
} from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import { z } from 'zod';

const ArgsSchema = z.object({
  'project-id': z.string().uuid({ message: '--project-id must be a UUID' }),
  label: z.string().min(1, '--label is required'),
  env: z.enum(['live', 'test']).default('live'),
});

function printUsage(stream: NodeJS.WritableStream): void {
  stream.write('Usage:\n');
  stream.write('  pnpm create-api-key --project-id <uuid> --label <text> [--env live|test]\n');
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      'project-id': { type: 'string' },
      label: { type: 'string' },
      env: { type: 'string' },
    },
    strict: false,
  });

  const parsed = ArgsSchema.safeParse(values);
  if (!parsed.success) {
    printUsage(process.stderr);
    process.stderr.write('\nErrors:\n');
    process.stderr.write(`${JSON.stringify(parsed.error.format(), null, 2)}\n`);
    process.exit(2);
  }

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

  try {
    const { apiKey, plaintext } = await service.createApiKey({
      projectId: parsed.data['project-id'],
      label: parsed.data.label,
      env: parsed.data.env,
    });

    process.stdout.write('API key created.\n\n');
    process.stdout.write(`  id:       ${apiKey.id}\n`);
    process.stdout.write(`  prefix:   ${apiKey.keyPrefix}\n`);
    process.stdout.write(`  label:    ${apiKey.label}\n`);
    process.stdout.write(`  project:  ${apiKey.projectId}\n\n`);
    process.stdout.write('Plaintext (shown ONCE — store immediately):\n\n');
    process.stdout.write(`  ${plaintext}\n\n`);
  } finally {
    await db.close();
    await redis.quit();
  }
}

void main();
