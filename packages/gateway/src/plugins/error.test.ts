import {
  AppError,
  AuthError,
  ForbiddenError,
  NotFoundError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import Fastify from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { errorHandlerPlugin } from './error.js';

const appErrorCases = [
  { Ctor: AuthError, status: 401, code: 'AUTH_FAILED' },
  { Ctor: ForbiddenError, status: 403, code: 'FORBIDDEN' },
  { Ctor: ValidationError, status: 400, code: 'VALIDATION' },
  { Ctor: NotFoundError, status: 404, code: 'NOT_FOUND' },
  { Ctor: RateLimitError, status: 429, code: 'RATE_LIMIT' },
  { Ctor: ProviderError, status: 502, code: 'PROVIDER_ERROR' },
  { Ctor: TimeoutError, status: 504, code: 'TIMEOUT' },
] as const;

describe('errorHandlerPlugin', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    await app.register(errorHandlerPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  for (const { Ctor, status, code } of appErrorCases) {
    it(`maps ${Ctor.name} thrown in a route to ${status} ${code}`, async () => {
      app.get('/throws', async () => {
        throw new Ctor(`test ${Ctor.name} message`);
      });
      const res = await app.inject({ method: 'GET', url: '/throws' });
      expect(res.statusCode).toBe(status);
      expect(res.json()).toEqual({
        error: {
          code,
          message: `test ${Ctor.name} message`,
        },
      });
    });
  }

  it('preserves the message verbatim — clients see the AppError text', async () => {
    app.get('/throws', async () => {
      throw new NotFoundError('Project xyz not found');
    });
    const res = await app.inject({ method: 'GET', url: '/throws' });
    expect(res.json().error.message).toBe('Project xyz not found');
  });

  it('still maps an AppError when wrapped in another AppError via cause', async () => {
    app.get('/throws', async () => {
      const root = new Error('socket reset');
      throw new ProviderError('Upstream fal.ai failed', { cause: root });
    });
    const res = await app.inject({ method: 'GET', url: '/throws' });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('PROVIDER_ERROR');
  });

  it('maps Fastify 4xx validation errors to a uniform envelope', async () => {
    app.get(
      '/validated',
      {
        schema: {
          querystring: {
            type: 'object',
            required: ['required'],
            properties: { required: { type: 'string' } },
          },
        },
      },
      async () => ({ ok: true }),
    );
    const res = await app.inject({ method: 'GET', url: '/validated' });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBeTruthy();
    expect(typeof res.json().error.message).toBe('string');
  });

  it('maps unexpected non-AppError exceptions to 500 INTERNAL_ERROR', async () => {
    app.get('/boom', async () => {
      throw new Error('Surprise non-AppError');
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    });
  });

  it('does not leak the internal error message to the client', async () => {
    app.get('/leaky', async () => {
      throw new Error('SECRET: database password is hunter2');
    });
    const res = await app.inject({ method: 'GET', url: '/leaky' });
    expect(JSON.stringify(res.json())).not.toContain('hunter2');
  });

  it('sanity check: AppError subclasses do round-trip the full hierarchy', () => {
    const all = appErrorCases.map(({ Ctor }) => new Ctor('x'));
    for (const e of all) {
      expect(e).toBeInstanceOf(AppError);
      expect(e).toBeInstanceOf(Error);
    }
  });
});
