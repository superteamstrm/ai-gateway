import type { ApiKeyService, AuthenticatedContext, JwtService } from '@ai-gateway/core';
import { AuthError, ForbiddenError, toApiKeyId, toProjectId } from '@ai-gateway/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authPlugin } from './auth.js';
import { errorHandlerPlugin } from './error.js';

const jwtContext: AuthenticatedContext = {
  project: {
    id: toProjectId('550e8400-e29b-41d4-a716-446655440000'),
    name: 'jwt-project',
    firebaseAud: 'firebase-aud',
    status: 'active',
    falApiKey: null,
    rateLimitRpm: null,
  },
  source: 'jwt',
  userId: 'firebase-user-1',
};

const apiKeyContext: AuthenticatedContext = {
  project: {
    id: toProjectId('11111111-1111-1111-1111-111111111111'),
    name: 'api-key-project',
    firebaseAud: null,
    status: 'active',
    falApiKey: 'sk-fake',
    rateLimitRpm: 120,
  },
  source: 'api_key',
  apiKeyId: toApiKeyId('22222222-2222-2222-2222-222222222222'),
};

type JwtMock = Pick<JwtService, 'verify'>;
type ApiKeyMock = Pick<ApiKeyService, 'verify'>;

function buildTestApp(jwtService: JwtMock, apiKeyService: ApiKeyMock): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  return (async () => {
    await app.register(errorHandlerPlugin);
    app.get('/health', async () => ({ status: 'ok' }));
    await app.register(
      async (scope) => {
        await scope.register(authPlugin, { jwtService, apiKeyService });
        scope.get('/me', async (req) => req.authContext);
      },
      { prefix: '/v1' },
    );
    return app;
  })();
}

describe('auth plugin + error handler', () => {
  let app: FastifyInstance;
  let jwt: JwtMock;
  let apiKey: ApiKeyMock;

  beforeEach(async () => {
    jwt = { verify: vi.fn(async () => jwtContext) };
    apiKey = { verify: vi.fn(async () => apiKeyContext) };
    app = await buildTestApp(jwt, apiKey);
  });

  afterEach(async () => {
    await app.close();
  });

  it('returns 401 with AUTH_FAILED when Authorization header is missing', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/me' });
    expect(res.statusCode).toBe(401);
    expect(res.json()).toEqual({
      error: { code: 'AUTH_FAILED', message: expect.stringContaining('Authorization') },
    });
  });

  it('returns 401 when Authorization header is not Bearer-scheme', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Basic abc' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_FAILED');
  });

  it('returns 401 when Bearer token is empty', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Bearer ' },
    });
    expect(res.statusCode).toBe(401);
  });

  it('routes a Firebase-style JWT through JwtService and attaches context', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Bearer eyJhbGciOi-fake-jwt' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ source: 'jwt', userId: 'firebase-user-1' });
    expect(jwt.verify).toHaveBeenCalledTimes(1);
    expect(apiKey.verify).not.toHaveBeenCalled();
  });

  it('routes an agw_live_ key through ApiKeyService', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      source: 'api_key',
      apiKeyId: '22222222-2222-2222-2222-222222222222',
    });
    expect(apiKey.verify).toHaveBeenCalledTimes(1);
    expect(jwt.verify).not.toHaveBeenCalled();
  });

  it('routes an agw_test_ key through ApiKeyService', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Bearer agw_test_abcdefghijklmnopqrstuvwxyz012345' },
    });
    expect(res.statusCode).toBe(200);
    expect(apiKey.verify).toHaveBeenCalledTimes(1);
    expect(jwt.verify).not.toHaveBeenCalled();
  });

  it('maps AuthError from JwtService to 401 with proper code', async () => {
    jwt.verify = vi.fn(async () => {
      throw new AuthError('JWT signature invalid');
    });
    const app2 = await buildTestApp(jwt, apiKey);
    const res = await app2.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Bearer eyJ-bad' },
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_FAILED');
    await app2.close();
  });

  it('maps ForbiddenError from JwtService to 403', async () => {
    jwt.verify = vi.fn(async () => {
      throw new ForbiddenError('No active project for aud=unknown');
    });
    const app2 = await buildTestApp(jwt, apiKey);
    const res = await app2.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Bearer eyJ-good' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    await app2.close();
  });

  it('maps AuthError from ApiKeyService to 401', async () => {
    apiKey.verify = vi.fn(async () => {
      throw new AuthError('Invalid API key');
    });
    const app2 = await buildTestApp(jwt, apiKey);
    const res = await app2.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Bearer agw_live_revoked' },
    });
    expect(res.statusCode).toBe(401);
    await app2.close();
  });

  it('leaves /health publicly accessible (auth scope does not include it)', async () => {
    const res = await app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
    expect(jwt.verify).not.toHaveBeenCalled();
    expect(apiKey.verify).not.toHaveBeenCalled();
  });

  it('returns 500 with INTERNAL_ERROR for unexpected exceptions', async () => {
    jwt.verify = vi.fn(async () => {
      throw new Error('Boom');
    });
    const app2 = await buildTestApp(jwt, apiKey);
    const res = await app2.inject({
      method: 'GET',
      url: '/v1/me',
      headers: { authorization: 'Bearer eyJ-blows-up' },
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('INTERNAL_ERROR');
    await app2.close();
  });
});
