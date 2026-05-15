import { describe, expect, it } from 'vitest';
import {
  AppError,
  AuthError,
  ForbiddenError,
  NotFoundError,
  ProviderError,
  RateLimitError,
  TimeoutError,
  ValidationError,
} from './app-error.js';

const concreteCases = [
  { Ctor: AuthError, statusCode: 401, code: 'AUTH_FAILED' },
  { Ctor: ForbiddenError, statusCode: 403, code: 'FORBIDDEN' },
  { Ctor: ValidationError, statusCode: 400, code: 'VALIDATION' },
  { Ctor: NotFoundError, statusCode: 404, code: 'NOT_FOUND' },
  { Ctor: RateLimitError, statusCode: 429, code: 'RATE_LIMIT' },
  { Ctor: ProviderError, statusCode: 502, code: 'PROVIDER_ERROR' },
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
});
