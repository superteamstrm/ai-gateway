import { AuthError, toApiKeyId } from '@ai-gateway/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type RedisClient, createRedisClient } from '../cache/client.js';
import { apiKeys } from '../db/schema/api-keys.js';
import { type Project, projects } from '../db/schema/projects.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import { createApiKeysRepo } from '../repositories/api-keys-repo.js';
import { ApiKeyService } from './api-key-service.js';

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;
const REDIS_URL = process.env.REDIS_URL;

const skip = !POSTGRES_TEST_URL || !REDIS_URL;

describe.skipIf(skip)('ApiKeyService (integration)', () => {
  let db: TestDbClient;
  let redis: RedisClient;
  let service: ApiKeyService;
  let testProject: Project;

  beforeAll(() => {
    db = connectTestDb();
    if (!REDIS_URL) throw new Error('REDIS_URL required'); // narrows for TS
    const redisUrl = new URL(REDIS_URL);
    redisUrl.pathname = '/15'; // isolated Redis DB index for tests
    redis = createRedisClient({ url: redisUrl.toString() });
    service = new ApiKeyService({
      apiKeysRepo: createApiKeysRepo(db),
      redis,
    });
  });

  afterAll(async () => {
    await redis.quit();
    await db.close();
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    await redis.flushdb();
    const [project] = await db.db
      .insert(projects)
      .values({ name: 'integration-project', firebaseAud: null })
      .returning();
    if (!project) throw new Error('failed to insert test project');
    testProject = project;
  });

  it('generateApiKey produces an agw_live_ key with 32-char base62 body', () => {
    const generated = service.generateApiKey('live');
    expect(generated.plaintext).toMatch(/^agw_live_[0-9A-Za-z]{32}$/);
    expect(generated.hash).toHaveLength(64);
    expect(generated.prefix).toBe(generated.plaintext.slice(0, 14));
  });

  it('generateApiKey produces an agw_test_ key for test env', () => {
    const generated = service.generateApiKey('test');
    expect(generated.plaintext).toMatch(/^agw_test_[0-9A-Za-z]{32}$/);
  });

  it('generateApiKey is non-deterministic — successive calls differ', () => {
    const a = service.generateApiKey('live');
    const b = service.generateApiKey('live');
    expect(a.plaintext).not.toBe(b.plaintext);
    expect(a.hash).not.toBe(b.hash);
  });

  it('createApiKey inserts a row with the hash, never the plaintext', async () => {
    const { apiKey, plaintext } = await service.createApiKey({
      projectId: testProject.id,
      label: 'test-key',
      env: 'live',
    });
    expect(plaintext).toMatch(/^agw_live_/);

    const rows = await db.db.select().from(apiKeys).where(eq(apiKeys.id, apiKey.id));
    const row = rows[0];
    expect(row).toBeDefined();
    expect(row?.keyHash).toHaveLength(64);
    expect(row?.keyHash).not.toBe(plaintext);
    expect(row?.keyPrefix).toBe(plaintext.slice(0, 14));
    expect(row?.projectId).toBe(testProject.id);
    expect(row?.revokedAt).toBeNull();
  });

  it('verify happy path returns AuthenticatedContext with branded ids', async () => {
    const { plaintext, apiKey } = await service.createApiKey({
      projectId: testProject.id,
      label: 'happy-path',
      env: 'live',
    });
    const ctx = await service.verify(plaintext);
    expect(ctx.source).toBe('api_key');
    expect(ctx.project.id).toBe(testProject.id);
    expect(ctx.project.name).toBe('integration-project');
    expect(ctx.apiKeyId).toBe(apiKey.id);
    expect(ctx.userId).toBeUndefined();
  });

  it('verify rejects an unknown plaintext with AuthError', async () => {
    await expect(service.verify('agw_live_unknown_token_value_here')).rejects.toThrow(AuthError);
  });

  it('verify rejects a revoked key with AuthError (after cache invalidation)', async () => {
    const { plaintext, apiKey } = await service.createApiKey({
      projectId: testProject.id,
      label: 'revoked',
      env: 'live',
    });
    await db.db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, apiKey.id));
    await redis.flushdb();
    await expect(service.verify(plaintext)).rejects.toThrow(AuthError);
  });

  it('verify rejects a key whose project is disabled (after cache invalidation)', async () => {
    const { plaintext } = await service.createApiKey({
      projectId: testProject.id,
      label: 'disabled-project',
      env: 'live',
    });
    await db.db.update(projects).set({ status: 'disabled' }).where(eq(projects.id, testProject.id));
    await redis.flushdb();
    await expect(service.verify(plaintext)).rejects.toThrow(AuthError);
  });

  it('verify uses the Redis cache on the second call (DB revocation invisible)', async () => {
    const { plaintext, apiKey } = await service.createApiKey({
      projectId: testProject.id,
      label: 'cache-test',
      env: 'live',
    });
    const ctx1 = await service.verify(plaintext);
    // Revoke directly in DB — without flushdb the cache still wins.
    await db.db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, apiKey.id));
    const ctx2 = await service.verify(plaintext);
    expect(ctx2.apiKeyId).toBe(ctx1.apiKeyId);
  });

  it('verify cache TTL is bounded by cacheTtlSec', async () => {
    const { plaintext } = await service.createApiKey({
      projectId: testProject.id,
      label: 'ttl-test',
      env: 'live',
    });
    await service.verify(plaintext);
    const keys = await redis.keys('apikey:*');
    expect(keys).toHaveLength(1);
    const firstKey = keys[0];
    if (!firstKey) throw new Error('expected apikey:* cache key');
    const ttl = await redis.ttl(firstKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(60);
  });

  it('markUsed sets last_used_at to a recent timestamp', async () => {
    const { apiKey } = await service.createApiKey({
      projectId: testProject.id,
      label: 'mark-used',
      env: 'live',
    });
    const before = Date.now();
    await service.markUsed(toApiKeyId(apiKey.id));
    const after = Date.now();

    const rows = await db.db.select().from(apiKeys).where(eq(apiKeys.id, apiKey.id));
    const row = rows[0];
    expect(row?.lastUsedAt).not.toBeNull();
    const updated = row?.lastUsedAt?.getTime() ?? 0;
    expect(updated).toBeGreaterThanOrEqual(before - 1000);
    expect(updated).toBeLessThanOrEqual(after + 1000);
  });
});

// ---------------------------------------------------------------------------
// Stage 11 C7 — cache corruption handling (Zod validation)
// ---------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import RedisMock from 'ioredis-mock';
import { vi } from 'vitest';
import type { ApiKeysRepo } from '../repositories/api-keys-repo.js';

function makeMockRepo(): ApiKeysRepo & { findActiveWithProject: ReturnType<typeof vi.fn> } {
  return {
    insert: vi.fn(),
    findActiveWithProject: vi.fn(),
    updateLastUsed: vi.fn(),
  } as unknown as ApiKeysRepo & { findActiveWithProject: ReturnType<typeof vi.fn> };
}

const PROJECT_ID_UUID = '11111111-1111-1111-1111-111111111111';
const API_KEY_ID = '22222222-2222-2222-2222-222222222222';

function planted(token: string): { hash: string; cacheKey: string } {
  const hash = createHash('sha256').update(token).digest('hex');
  return { hash, cacheKey: `apikey:${hash}` };
}

describe('ApiKeyService cache corruption (Zod validation)', () => {
  it('invalid JSON in cache → DEL + corruption metric + DB fallthrough', async () => {
    const redis = new RedisMock() as unknown as RedisClient;
    await redis.flushall();
    const repo = makeMockRepo();
    repo.findActiveWithProject.mockResolvedValue({
      key: { id: API_KEY_ID },
      project: {
        id: PROJECT_ID_UUID,
        name: 'p',
        firebaseAud: null,
        status: 'active',
        falApiKey: null,
        rateLimitRpm: null,
      } as Project,
    });
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const svc = new ApiKeyService({ apiKeysRepo: repo, redis, metrics });

    const token = 'agw_live_test_token_abcdefghij';
    const { cacheKey } = planted(token);
    await redis.set(cacheKey, 'not valid json {{{');

    const ctx = await svc.verify(token);
    expect(ctx.source).toBe('api_key');
    expect(metrics.inc).toHaveBeenCalledWith('api_key_cache_corruption_total', {
      type: 'json_parse',
    });
    expect(repo.findActiveWithProject).toHaveBeenCalled();
    await redis.quit();
  });

  it('shape mismatch in cache → DEL + corruption metric + fallthrough', async () => {
    const redis = new RedisMock() as unknown as RedisClient;
    await redis.flushall();
    const repo = makeMockRepo();
    repo.findActiveWithProject.mockResolvedValue({
      key: { id: API_KEY_ID },
      project: {
        id: PROJECT_ID_UUID,
        name: 'p',
        firebaseAud: null,
        status: 'active',
        falApiKey: null,
        rateLimitRpm: null,
      } as Project,
    });
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const svc = new ApiKeyService({ apiKeysRepo: repo, redis, metrics });

    const token = 'agw_live_shape_mismatch_token';
    const { cacheKey } = planted(token);
    // Valid JSON, missing required apiKeyId.
    await redis.set(
      cacheKey,
      JSON.stringify({
        source: 'api_key',
        project: { id: PROJECT_ID_UUID },
      }),
    );

    await svc.verify(token);
    expect(metrics.inc).toHaveBeenCalledWith('api_key_cache_corruption_total', {
      type: 'schema',
    });
    expect(repo.findActiveWithProject).toHaveBeenCalled();
    await redis.quit();
  });

  it('source: "jwt" in api_key cache → corruption (literal mismatch)', async () => {
    const redis = new RedisMock() as unknown as RedisClient;
    await redis.flushall();
    const repo = makeMockRepo();
    repo.findActiveWithProject.mockResolvedValue({
      key: { id: API_KEY_ID },
      project: {
        id: PROJECT_ID_UUID,
        name: 'p',
        firebaseAud: null,
        status: 'active',
        falApiKey: null,
        rateLimitRpm: null,
      } as Project,
    });
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const svc = new ApiKeyService({ apiKeysRepo: repo, redis, metrics });

    const token = 'agw_live_source_mismatch';
    const { cacheKey } = planted(token);
    // Sneaky cross-namespace corruption: a JWT cache entry leaked
    // into the api_key namespace. literal('api_key') catches it.
    await redis.set(
      cacheKey,
      JSON.stringify({
        source: 'jwt',
        apiKeyId: API_KEY_ID,
        project: {
          id: PROJECT_ID_UUID,
          name: 'p',
          firebaseAud: null,
          status: 'active',
          falApiKey: null,
          rateLimitRpm: null,
        },
      }),
    );

    await svc.verify(token);
    expect(metrics.inc).toHaveBeenCalledWith('api_key_cache_corruption_total', {
      type: 'schema',
    });
    await redis.quit();
  });

  it('valid cached payload round-trips back to AuthenticatedContext (no DB hit)', async () => {
    const redis = new RedisMock() as unknown as RedisClient;
    await redis.flushall();
    const repo = makeMockRepo();
    // Repo deliberately NOT mocked to return — second call must hit cache.
    repo.findActiveWithProject.mockResolvedValue({
      key: { id: API_KEY_ID },
      project: {
        id: PROJECT_ID_UUID,
        name: 'p',
        firebaseAud: null,
        status: 'active',
        falApiKey: null,
        rateLimitRpm: null,
      } as Project,
    });
    const svc = new ApiKeyService({ apiKeysRepo: repo, redis });
    const token = 'agw_live_roundtrip_token';

    const fresh = await svc.verify(token);
    const cached = await svc.verify(token);

    expect(cached).toEqual(fresh);
    expect(cached.source).toBe('api_key');
    expect(cached.apiKeyId).toBe(API_KEY_ID);
    expect(repo.findActiveWithProject).toHaveBeenCalledTimes(1);
    await redis.quit();
  });
});
