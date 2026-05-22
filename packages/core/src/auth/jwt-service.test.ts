import { AuthError, ForbiddenError } from '@ai-gateway/shared';
import RedisMock from 'ioredis-mock';
import { type JWK, SignJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../cache/client.js';
import type { Project } from '../db/schema/projects.js';
import type { ProjectsRepo } from '../repositories/projects-repo.js';
import { JwtService } from './jwt-service.js';

interface Harness {
  service: JwtService;
  redis: RedisClient;
  projectsRepo: ProjectsRepo;
  signJwt: (payload: Record<string, unknown>) => Promise<string>;
  fixedNowMs: number;
}

const TEST_AUD = 'test-aud';
const TEST_PROJECT_ID = '550e8400-e29b-41d4-a716-446655440000';

async function makeHarness(): Promise<Harness> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const kid = 'test-key-1';
  const jwk: JWK = {
    ...((await exportJWK(publicKey)) as JWK),
    kid,
    alg: 'RS256',
    use: 'sig',
  };
  const jwksKey = createLocalJWKSet({ keys: [jwk] });

  const fixedNowMs = 1_700_000_000_000;

  const redis = new RedisMock() as unknown as RedisClient;

  const project: Project = {
    id: TEST_PROJECT_ID,
    name: 'test-project',
    firebaseAud: TEST_AUD,
    status: 'active',
    falApiKey: null,
    rateLimitRpm: null,
    notes: null,
    createdAt: new Date(fixedNowMs),
    updatedAt: new Date(fixedNowMs),
  };

  const projectsRepo: ProjectsRepo = {
    findActiveByFirebaseAud: vi.fn(async (aud) => (aud === TEST_AUD ? project : null)),
  };

  const service = new JwtService({
    redis,
    projectsRepo,
    jwksKey,
    nowMs: () => fixedNowMs,
  });

  const signJwt = (payload: Record<string, unknown>): Promise<string> =>
    new SignJWT(payload).setProtectedHeader({ alg: 'RS256', kid }).sign(privateKey);

  return { service, redis, projectsRepo, signJwt, fixedNowMs };
}

function defaultPayload(h: Harness): Record<string, unknown> {
  const nowSec = Math.floor(h.fixedNowMs / 1000);
  return {
    iss: `https://securetoken.google.com/${TEST_AUD}`,
    aud: TEST_AUD,
    sub: 'firebase-user-123',
    iat: nowSec - 60,
    exp: nowSec + 3600,
  };
}

describe('JwtService', () => {
  let h: Harness;

  beforeEach(async () => {
    h = await makeHarness();
    await h.redis.flushall();
  });

  afterEach(async () => {
    await h.redis.quit();
  });

  it('verifies a valid JWT and returns AuthenticatedContext', async () => {
    const token = await h.signJwt(defaultPayload(h));
    const ctx = await h.service.verify(token);
    expect(ctx.source).toBe('jwt');
    expect(ctx.userId).toBe('firebase-user-123');
    expect(ctx.project.id).toBe(TEST_PROJECT_ID);
    expect(ctx.project.firebaseAud).toBe(TEST_AUD);
    expect(ctx.project.status).toBe('active');
    expect(ctx.apiKeyId).toBeUndefined();
  });

  it('rejects an expired JWT with AuthError', async () => {
    const nowSec = Math.floor(h.fixedNowMs / 1000);
    const token = await h.signJwt({ ...defaultPayload(h), exp: nowSec - 10 });
    await expect(h.service.verify(token)).rejects.toThrow(AuthError);
  });

  it('rejects a JWT with wrong issuer', async () => {
    const token = await h.signJwt({ ...defaultPayload(h), iss: 'https://attacker.example' });
    await expect(h.service.verify(token)).rejects.toThrow(AuthError);
  });

  it('rejects a JWT with missing aud claim', async () => {
    const { aud: _aud, ...rest } = defaultPayload(h);
    const token = await h.signJwt(rest);
    await expect(h.service.verify(token)).rejects.toThrow(AuthError);
  });

  it('rejects a JWT with aud as an array (only single-string aud is accepted)', async () => {
    const token = await h.signJwt({ ...defaultPayload(h), aud: [TEST_AUD, 'second-aud'] });
    await expect(h.service.verify(token)).rejects.toThrow(AuthError);
  });

  it('rejects a JWT with missing sub claim', async () => {
    const { sub: _sub, ...rest } = defaultPayload(h);
    const token = await h.signJwt(rest);
    await expect(h.service.verify(token)).rejects.toThrow(AuthError);
  });

  it('rejects a JWT with an empty-string sub claim', async () => {
    const token = await h.signJwt({ ...defaultPayload(h), sub: '' });
    await expect(h.service.verify(token)).rejects.toThrow(AuthError);
  });

  it('rejects a JWT with iat too far in the future (jose clockTolerance=5s)', async () => {
    const nowSec = Math.floor(h.fixedNowMs / 1000);
    // 60 seconds ahead — well beyond the 5-second tolerance.
    const token = await h.signJwt({ ...defaultPayload(h), iat: nowSec + 60 });
    await expect(h.service.verify(token)).rejects.toThrow(AuthError);
  });

  it('rejects with ForbiddenError when aud has no active project', async () => {
    const token = await h.signJwt({
      ...defaultPayload(h),
      aud: 'unknown-aud',
      iss: 'https://securetoken.google.com/unknown-aud',
    });
    await expect(h.service.verify(token)).rejects.toThrow(ForbiddenError);
  });

  it('rejects a JWT with a tampered signature', async () => {
    const token = await h.signJwt(defaultPayload(h));
    const tampered = `${token.slice(0, -8)}AAAAAAAA`;
    await expect(h.service.verify(tampered)).rejects.toThrow(AuthError);
  });

  it('caches a successful verification and skips repo on the second call', async () => {
    const token = await h.signJwt(defaultPayload(h));
    await h.service.verify(token);
    await h.service.verify(token);
    const repoFn = h.projectsRepo.findActiveByFirebaseAud as ReturnType<typeof vi.fn>;
    expect(repoFn).toHaveBeenCalledTimes(1);
  });

  it('persists the cache entry with TTL = exp - now (clipped to >=1s)', async () => {
    const nowSec = Math.floor(h.fixedNowMs / 1000);
    const token = await h.signJwt({ ...defaultPayload(h), exp: nowSec + 120 });
    await h.service.verify(token);
    const keys = await h.redis.keys('jwt:*');
    expect(keys).toHaveLength(1);
    const firstKey = keys[0];
    if (!firstKey) throw new Error('expected cache key to exist');
    const ttl = await h.redis.ttl(firstKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(120);
  });
});

// ---------------------------------------------------------------------------
// Stage 11 C7 — cache corruption handling (Zod parse + DEL + metric)
// ---------------------------------------------------------------------------

describe('JwtService cache corruption (Zod validation)', () => {
  it('invalid JSON in cache → DEL + jwt_cache_corruption_total{type:"json_parse"} + verifyFresh fallthrough', async () => {
    const base = await makeHarness();
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const service = new JwtService({
      redis: base.redis,
      projectsRepo: base.projectsRepo,
      // biome-ignore lint/suspicious/noExplicitAny: re-use private jwksKey
      jwksKey: (base.service as any).jwksKey,
      nowMs: () => base.fixedNowMs,
      metrics,
    });

    const token = await base.signJwt(defaultPayload(base));
    // Plant a corrupt entry under the same cache key the service uses.
    // hashToken is private, but the key shape is "jwt:<sha256>" and the
    // service rewrites it on miss, so any sha256 over the token works.
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(token).digest('hex');
    await base.redis.set(`jwt:${hash}`, 'not valid json {{{');

    const ctx = await service.verify(token);
    expect(ctx.source).toBe('jwt');
    expect(metrics.inc).toHaveBeenCalledWith('jwt_cache_corruption_total', {
      type: 'json_parse',
    });
    // After the fall-through, the cache was overwritten with the fresh
    // valid context. Verify it parses cleanly now.
    const after = await base.redis.get(`jwt:${hash}`);
    expect(after).not.toBe('not valid json {{{');
    await base.redis.quit();
  });

  it('shape mismatch in cache → DEL + jwt_cache_corruption_total{type:"schema"} + fallthrough', async () => {
    const base = await makeHarness();
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const service = new JwtService({
      redis: base.redis,
      projectsRepo: base.projectsRepo,
      // biome-ignore lint/suspicious/noExplicitAny: re-use private jwksKey
      jwksKey: (base.service as any).jwksKey,
      nowMs: () => base.fixedNowMs,
      metrics,
    });

    const token = await base.signJwt(defaultPayload(base));
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(token).digest('hex');
    // Valid JSON but wrong shape (missing required `project` field).
    await base.redis.set(`jwt:${hash}`, JSON.stringify({ source: 'jwt' }));

    const ctx = await service.verify(token);
    expect(ctx.source).toBe('jwt');
    expect(metrics.inc).toHaveBeenCalledWith('jwt_cache_corruption_total', { type: 'schema' });
    await base.redis.quit();
  });

  it('valid cached payload round-trips back to AuthenticatedContext via verify()', async () => {
    const base = await makeHarness();
    const token = await base.signJwt(defaultPayload(base));
    // First call populates cache.
    const fresh = await base.service.verify(token);
    // Second call must return identical shape (cache hit path).
    const cached = await base.service.verify(token);
    expect(cached).toEqual(fresh);
    expect(cached.source).toBe('jwt');
    expect(cached.project.id).toBe(TEST_PROJECT_ID);
    await base.redis.quit();
  });

  it('schema rejects unknown extra fields (.strict() catches forward-drift)', async () => {
    const base = await makeHarness();
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const service = new JwtService({
      redis: base.redis,
      projectsRepo: base.projectsRepo,
      // biome-ignore lint/suspicious/noExplicitAny: re-use private jwksKey
      jwksKey: (base.service as any).jwksKey,
      nowMs: () => base.fixedNowMs,
      metrics,
    });

    const token = await base.signJwt(defaultPayload(base));
    const { createHash } = await import('node:crypto');
    const hash = createHash('sha256').update(token).digest('hex');
    // Project missing one field AND has an extra field — .strict() rejects.
    await base.redis.set(
      `jwt:${hash}`,
      JSON.stringify({
        project: {
          id: TEST_PROJECT_ID,
          name: 'p',
          firebaseAud: null,
          status: 'active',
          falApiKey: null,
          rateLimitRpm: null,
          futureUnknownField: 'oops',
        },
        source: 'jwt',
        userId: 'x',
      }),
    );

    await service.verify(token);
    expect(metrics.inc).toHaveBeenCalledWith('jwt_cache_corruption_total', { type: 'schema' });
    await base.redis.quit();
  });
});
