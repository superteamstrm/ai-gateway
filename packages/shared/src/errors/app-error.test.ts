import { describe, expect, it } from 'vitest';
import {
  AppError,
  AuthError,
  ForbiddenError,
  NotFoundError,
  ProviderAuthError,
  ProviderContentError,
  ProviderError,
  ProviderRateLimitError,
  ProviderUnavailableError,
  RateLimitError,
  RequestFailedError,
  RequestTimedOutError,
  TimeoutError,
  TooEarlyError,
  ValidationError,
} from './app-error.js';

describe('RateLimitError — retryAfterSec extension', () => {
  it('defaults to undefined when not supplied (backward compatible)', () => {
    const err = new RateLimitError('rate limited');
    expect(err.retryAfterSec).toBeUndefined();
    expect(err.statusCode).toBe(429);
    expect(err.code).toBe('RATE_LIMIT');
  });

  it('preserves retryAfterSec when passed via options', () => {
    const err = new RateLimitError('rate limited', { retryAfterSec: 42 });
    expect(err.retryAfterSec).toBe(42);
  });

  it('still accepts cause alongside retryAfterSec', () => {
    const root = new Error('underlying');
    const err = new RateLimitError('rate limited', { cause: root, retryAfterSec: 10 });
    expect(err.cause).toBe(root);
    expect(err.retryAfterSec).toBe(10);
  });

  it('survives instanceof checks (no broken prototype chain from custom ctor)', () => {
    const err = new RateLimitError('x', { retryAfterSec: 1 });
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err).toBeInstanceOf(AppError);
    expect(err).toBeInstanceOf(Error);
  });
});

const concreteCases = [
  { Ctor: AuthError, statusCode: 401, code: 'AUTH_FAILED' },
  { Ctor: ForbiddenError, statusCode: 403, code: 'FORBIDDEN' },
  { Ctor: ValidationError, statusCode: 400, code: 'VALIDATION' },
  { Ctor: NotFoundError, statusCode: 404, code: 'NOT_FOUND' },
  { Ctor: RequestFailedError, statusCode: 422, code: 'REQUEST_FAILED' },
  { Ctor: RequestTimedOutError, statusCode: 422, code: 'REQUEST_TIMED_OUT' },
  { Ctor: TooEarlyError, statusCode: 425, code: 'TOO_EARLY' },
  { Ctor: RateLimitError, statusCode: 429, code: 'RATE_LIMIT' },
  { Ctor: ProviderError, statusCode: 502, code: 'PROVIDER_ERROR' },
  { Ctor: ProviderAuthError, statusCode: 500, code: 'PROVIDER_AUTH_FAILED' },
  { Ctor: ProviderContentError, statusCode: 422, code: 'PROVIDER_CONTENT' },
  { Ctor: ProviderRateLimitError, statusCode: 429, code: 'PROVIDER_RATE_LIMIT' },
  { Ctor: ProviderUnavailableError, statusCode: 502, code: 'PROVIDER_UNAVAILABLE' },
  { Ctor: TimeoutError, statusCode: 504, code: 'TIMEOUT' },
] as const;

describe('AppError hierarchy', () => {
  for (const { Ctor, statusCode, code } of concreteCases) {
    describe(Ctor.name, () => {
      it('exposes the documented status code and code', () => {
        const err = new Ctor('boom');
        expect(err.statusCode).toBe(statusCode);
        expect(err.code).toBe(code);
      });

      it('preserves the message and uses the class name', () => {
        const err = new Ctor('hello');
        expect(err.message).toBe('hello');
        expect(err.name).toBe(Ctor.name);
      });

      it('is an instance of AppError and Error', () => {
        const err = new Ctor('x');
        expect(err).toBeInstanceOf(AppError);
        expect(err).toBeInstanceOf(Error);
        expect(err).toBeInstanceOf(Ctor);
      });
    });
  }

  it('preserves the cause when wrapping another Error', () => {
    const root = new Error('root cause');
    const wrapped = new ProviderError('upstream failed', { cause: root });
    expect(wrapped.cause).toBe(root);
  });

  it('preserves a non-Error cause value', () => {
    const root = { kind: 'unknown' };
    const wrapped = new ProviderError('upstream failed', { cause: root });
    expect(wrapped.cause).toBe(root);
  });

  it('narrows via instanceof AppError so HTTP mapping can read statusCode', () => {
    try {
      throw new AuthError('missing token');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      if (err instanceof AppError) {
        expect(err.statusCode).toBe(401);
        expect(err.code).toBe('AUTH_FAILED');
      }
    }
  });

  describe('ProviderAuthError + ProviderUnavailableError', () => {
    it('ProviderAuthError is instanceof both ProviderAuthError and AppError', () => {
      const err = new ProviderAuthError('fal key rejected');
      expect(err).toBeInstanceOf(ProviderAuthError);
      expect(err).toBeInstanceOf(AppError);
      expect(err).toBeInstanceOf(Error);
    });

    it('ProviderUnavailableError is instanceof both ProviderUnavailableError and AppError', () => {
      const err = new ProviderUnavailableError('fal returned 503');
      expect(err).toBeInstanceOf(ProviderUnavailableError);
      expect(err).toBeInstanceOf(AppError);
      expect(err).toBeInstanceOf(Error);
    });

    it('ProviderAuthError is NOT an instance of ProviderError (sibling, not subclass)', () => {
      const err = new ProviderAuthError('boundary check');
      expect(err).not.toBeInstanceOf(ProviderError);
      expect(err).not.toBeInstanceOf(ProviderUnavailableError);
    });

    it('ProviderUnavailableError is NOT an instance of ProviderError', () => {
      const err = new ProviderUnavailableError('boundary check');
      expect(err).not.toBeInstanceOf(ProviderError);
      expect(err).not.toBeInstanceOf(ProviderAuthError);
    });

    it('ProviderAuthError preserves cause through the constructor', () => {
      const upstream = new Error('401 from fal');
      const wrapped = new ProviderAuthError('our fal key is bad', { cause: upstream });
      expect(wrapped.cause).toBe(upstream);
    });

    it('ProviderUnavailableError preserves cause through the constructor', () => {
      const upstream = new Error('503 from fal — gateway timeout upstream');
      const wrapped = new ProviderUnavailableError('fal unavailable', { cause: upstream });
      expect(wrapped.cause).toBe(upstream);
    });

    it("ProviderAuthError surfaces as 500 (our fault, not the client's)", () => {
      const err = new ProviderAuthError('config check');
      expect(err.statusCode).toBe(500);
      expect(err.code).toBe('PROVIDER_AUTH_FAILED');
    });

    it('ProviderUnavailableError surfaces as 502 (provider down, transparent proxy)', () => {
      const err = new ProviderUnavailableError('config check');
      expect(err.statusCode).toBe(502);
      expect(err.code).toBe('PROVIDER_UNAVAILABLE');
    });
  });
});
