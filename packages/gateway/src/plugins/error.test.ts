import {
  AppError,
  AuthError,
  ForbiddenError,
  NotFoundError,
  ProviderAuthError,
  ProviderError,
  ProviderUnavailableError,
  RateLimitError,
  RequestFailedError,
  RequestTimedOutError,
  TimeoutError,
  TooEarlyError,
  ValidationError,
} from '@ai-gateway/shared';
import Fastify from 'fastify';
import { pino } from 'pino';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { defaultLogSerializers } from '../app.js';
import { errorHandlerPlugin } from './error.js';

/**
 * Captures pino log lines for assertion. Returns `{ logger, logs }`
 * where `logger` is a pino instance writing JSON to memory and
 * `logs` is the array of parsed records. Always pair with the same
 * `defaultLogSerializers` the production app uses, so test
 * assertions cover the real serialization path (especially the
 * `cause` serializer).
 */
function withCapturedLogs() {
  const logs: Array<Record<string, unknown>> = [];
  const stream = {
    write(s: string): void {
      logs.push(JSON.parse(s));
    },
  };
  const logger = pino(
    { level: 'trace', serializers: defaultLogSerializers },
    stream as unknown as Parameters<typeof pino>[1],
  );
  return { logger, logs };
}

// pino numeric levels.
const ERROR_LEVEL = 50;
const WARN_LEVEL = 40;

const appErrorCases = [
  { Ctor: AuthError, status: 401, code: 'AUTH_FAILED' },
  { Ctor: ForbiddenError, status: 403, code: 'FORBIDDEN' },
  { Ctor: ValidationError, status: 400, code: 'VALIDATION' },
  { Ctor: NotFoundError, status: 404, code: 'NOT_FOUND' },
  { Ctor: RequestFailedError, status: 422, code: 'REQUEST_FAILED' },
  { Ctor: RequestTimedOutError, status: 422, code: 'REQUEST_TIMED_OUT' },
  { Ctor: TooEarlyError, status: 425, code: 'TOO_EARLY' },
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

  describe('RateLimitError → Retry-After header (Stage 7 prep)', () => {
    it('emits Retry-After header when retryAfterSec is set', async () => {
      app.get('/throws', async () => {
        throw new RateLimitError('slow down', { retryAfterSec: 42 });
      });
      const res = await app.inject({ method: 'GET', url: '/throws' });
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBe('42');
      expect(res.json()).toEqual({
        error: { code: 'RATE_LIMIT', message: 'slow down' },
      });
    });

    it('OMITS Retry-After when retryAfterSec is not supplied (backward compat)', async () => {
      app.get('/throws', async () => {
        throw new RateLimitError('rate limited');
      });
      const res = await app.inject({ method: 'GET', url: '/throws' });
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBeUndefined();
    });

    it('header value is the integer seconds verbatim, not a formatted string', async () => {
      // RFC 7231: Retry-After can be HTTP-date or delta-seconds.
      // We emit delta-seconds (a non-negative integer). Pin so a
      // future refactor doesn't accidentally format as ISO date.
      app.get('/throws', async () => {
        throw new RateLimitError('limit', { retryAfterSec: 1 });
      });
      const res = await app.inject({ method: 'GET', url: '/throws' });
      expect(res.headers['retry-after']).toBe('1');
      expect(res.headers['retry-after']).not.toMatch(/[A-Za-z]/);
    });
  });
});

describe('errorHandlerPlugin — log contract (ARCHITECTURE.md §10.5)', () => {
  let app: ReturnType<typeof Fastify>;
  let logs: Array<Record<string, unknown>>;

  beforeEach(async () => {
    const captured = withCapturedLogs();
    logs = captured.logs;
    app = Fastify({ loggerInstance: captured.logger });
    await app.register(errorHandlerPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  it('AppError 5xx (ProviderError) → log.error with err AND fully-serialized cause', async () => {
    app.get('/throws', async () => {
      const root = new Error('socket reset to upstream fal');
      throw new ProviderError('Upstream provider failed', { cause: root });
    });
    await app.inject({ method: 'GET', url: '/throws' });

    const errorLogs = logs.filter((l) => l.level === ERROR_LEVEL);
    expect(errorLogs).toHaveLength(1);
    const log = errorLogs[0];
    // `err` is rendered via pino's auto-Error serializer. In pino v10+
    // when cause is present, the rendered message concatenates the
    // root cause (errWithCause behavior) — so we just check the
    // outer error type and that our message is present somewhere in
    // the rendered string.
    const err = log?.err as { type: string; message: string };
    expect(err.type).toBe('ProviderError');
    expect(err.message).toContain('Upstream provider failed');
    // `cause` is rendered via the explicit `cause` serializer in
    // defaultLogSerializers. The root error must be fully visible so
    // Sentry has the underlying socket failure to pivot on.
    expect(log?.cause).toMatchObject({
      type: 'Error',
      message: 'socket reset to upstream fal',
    });
    expect((log?.cause as { stack: string }).stack).toMatch(/Error: socket reset/);
  });

  it('AppError 5xx (ProviderAuthError) → log.error fires even without cause', async () => {
    // ProviderAuthError has statusCode=500 by design (our key is bad,
    // not the client's — see app-error.ts JSDoc). Log path is the
    // same as ProviderError: error level + cause field present
    // (will be undefined, serializer just emits nothing).
    app.get('/throws', async () => {
      throw new ProviderAuthError('fal rejected our key');
    });
    await app.inject({ method: 'GET', url: '/throws' });

    expect(logs.filter((l) => l.level === ERROR_LEVEL)).toHaveLength(1);
    expect(logs.filter((l) => l.level === WARN_LEVEL)).toHaveLength(0);
  });

  it('AppError 4xx (ValidationError) → log.warn with err, NO cause field', async () => {
    app.get('/throws', async () => {
      throw new ValidationError('input.prompt: required', {
        cause: new Error('this should be visible in logs only if we asked for it'),
      });
    });
    await app.inject({ method: 'GET', url: '/throws' });

    const warnLogs = logs.filter((l) => l.level === WARN_LEVEL);
    expect(warnLogs).toHaveLength(1);
    expect((warnLogs[0]?.err as { type: string }).type).toBe('ValidationError');
    // The 4xx path explicitly omits cause — validation noise should
    // not pollute alert pipelines (§10.5).
    expect(warnLogs[0]?.cause).toBeUndefined();
    expect(logs.filter((l) => l.level === ERROR_LEVEL)).toHaveLength(0);
  });

  it('Unhandled non-AppError → log.error with err and any cause it carries', async () => {
    app.get('/boom', async () => {
      const inner = new Error('inner detail');
      throw Object.assign(new Error('outer'), { cause: inner });
    });
    await app.inject({ method: 'GET', url: '/boom' });

    const errorLogs = logs.filter((l) => l.level === ERROR_LEVEL);
    expect(errorLogs).toHaveLength(1);
    expect(errorLogs[0]?.msg).toBe('Unhandled error');
    expect((errorLogs[0]?.cause as { message: string })?.message).toBe('inner detail');
  });

  it('Fastify 4xx validation → log.warn, no error-level log', async () => {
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
    await app.inject({ method: 'GET', url: '/validated' });

    expect(logs.filter((l) => l.level === WARN_LEVEL).length).toBeGreaterThanOrEqual(1);
    expect(logs.filter((l) => l.level === ERROR_LEVEL)).toHaveLength(0);
  });
});

describe('errorHandlerPlugin — response body info-leak regression guard', () => {
  let app: ReturnType<typeof Fastify>;

  beforeEach(async () => {
    app = Fastify({ logger: false });
    await app.register(errorHandlerPlugin);
  });

  afterEach(async () => {
    await app.close();
  });

  /**
   * The structural guarantee: response body has EXACTLY one top-level
   * key ("error"), and that nested object has EXACTLY two keys ("code"
   * and "message"). Any future code change that adds a field (debug
   * info, request_id echo, cause leak) MUST update this test —
   * forcing the author to think about info exposure.
   */
  it('response body has exactly { error: { code, message } } — no extra fields', async () => {
    app.get('/throws', async () => {
      throw new ProviderError('boom', { cause: new Error('inner secret detail') });
    });
    const res = await app.inject({ method: 'GET', url: '/throws' });
    const body = res.json();

    expect(Object.keys(body).sort()).toEqual(['error']);
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  });

  it('JSON.stringify(body) contains no sensitive substrings (cause/stack/keys/tokens)', async () => {
    // Provoke the worst case: a 5xx with a cause that contains the
    // SAME forbidden substrings we never want leaked. If the response
    // serialization changes and starts including any of these, the
    // test fails loudly with the exact substring that leaked.
    app.get('/throws', async () => {
      const inner = new Error(
        'connect ECONNREFUSED 127.0.0.1:5432\n    at /Users/dev/repo/packages/core/db.ts:42:13\nbearer-token=Bearer eyJhbGciOiJSUzI1NiJ9.payload.sig FAL_API_KEY=key-id:secret',
      );
      throw new ProviderError('Upstream connection failed', { cause: inner });
    });
    const res = await app.inject({ method: 'GET', url: '/throws' });
    const serialized = JSON.stringify(res.json());

    const forbidden = [
      'cause', // field name itself never leaks
      'stack', // stack trace
      'at /', // path tokens from stack frames
      'FAL_API_KEY', // secret-shaped env var name
      'Bearer ', // bearer-token prefix
      'ECONNREFUSED', // internal infrastructure detail
      'eyJhbG', // JWT prefix marker
    ];
    for (const needle of forbidden) {
      expect(serialized, `body must not contain ${JSON.stringify(needle)}`).not.toContain(needle);
    }
  });

  it('regression guard holds across every AppError subclass (no per-class leak path)', async () => {
    const cases = [
      AuthError,
      ForbiddenError,
      ValidationError,
      NotFoundError,
      RequestFailedError,
      RequestTimedOutError,
      TooEarlyError,
      RateLimitError,
      ProviderError,
      ProviderAuthError,
      ProviderUnavailableError,
      TimeoutError,
    ] as const;
    for (const Ctor of cases) {
      const localApp = Fastify({ logger: false });
      await localApp.register(errorHandlerPlugin);
      localApp.get('/throws', async () => {
        throw new Ctor('safe text', { cause: new Error('SECRET: hunter2') });
      });
      const res = await localApp.inject({ method: 'GET', url: '/throws' });
      const body = res.json();
      expect(Object.keys(body).sort()).toEqual(['error']);
      expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
      expect(JSON.stringify(body)).not.toContain('hunter2');
      expect(JSON.stringify(body)).not.toContain('cause');
      await localApp.close();
    }
  });

  it('unhandled non-AppError leaks neither cause nor original message to client', async () => {
    app.get('/boom', async () => {
      throw Object.assign(new Error('DB password: hunter2'), {
        cause: new Error('SSN: 123-45-6789'),
      });
    });
    const res = await app.inject({ method: 'GET', url: '/boom' });
    const serialized = JSON.stringify(res.json());

    expect(res.json()).toEqual({
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    });
    expect(serialized).not.toContain('hunter2');
    expect(serialized).not.toContain('123-45-6789');
    expect(serialized).not.toContain('cause');
  });
});
