import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import { CacheTimeoutError, withTimeout, withTimeoutOrNull } from './with-timeout.js';

function makeLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

function makeMetrics(): MetricsRecorder & { inc: ReturnType<typeof vi.fn> } {
  return {
    inc: vi.fn(),
    observe: vi.fn(),
  } as unknown as MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
}

describe('withTimeout', () => {
  it('resolves with the wrapped value when the promise settles in time', async () => {
    const result = await withTimeout(Promise.resolve('fast'), {
      ms: 1000,
      service: 'jwt',
      op: 'get',
    });
    expect(result).toBe('fast');
  });

  it('throws CacheTimeoutError when the promise misses the budget', async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200));
    await expect(withTimeout(slow, { ms: 25, service: 'jwt', op: 'get' })).rejects.toBeInstanceOf(
      CacheTimeoutError,
    );
  });

  it('CacheTimeoutError carries service / op / timeoutMs', async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200));
    try {
      await withTimeout(slow, { ms: 25, service: 'pricing', op: 'set' });
      expect.fail('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(CacheTimeoutError);
      const cte = err as CacheTimeoutError;
      expect(cte.service).toBe('pricing');
      expect(cte.op).toBe('set');
      expect(cte.timeoutMs).toBe(25);
      expect(cte.code).toBe('CACHE_TIMEOUT');
    }
  });

  it('passes through non-timeout errors from the wrapped promise', async () => {
    const failing = Promise.reject(new Error('redis CONN_RESET'));
    await expect(withTimeout(failing, { ms: 1000, service: 'jwt', op: 'get' })).rejects.toThrow(
      'redis CONN_RESET',
    );
  });

  it('emits service-prefixed timeout metric on timeout', async () => {
    const metrics = makeMetrics();
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200));
    try {
      await withTimeout(slow, { ms: 25, service: 'api_key', op: 'set', metrics });
    } catch {
      // expected
    }
    expect(metrics.inc).toHaveBeenCalledWith('api_key_cache_timeout_total', { op: 'set' });
  });

  it('does NOT emit metric on happy path', async () => {
    const metrics = makeMetrics();
    await withTimeout(Promise.resolve('fast'), {
      ms: 1000,
      service: 'jwt',
      op: 'get',
      metrics,
    });
    expect(metrics.inc).not.toHaveBeenCalled();
  });

  it('logs warn on timeout with service + op + ms', async () => {
    const logger = makeLogger();
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200));
    try {
      await withTimeout(slow, { ms: 25, service: 'rate_limit', op: 'eval', logger });
    } catch {
      // expected
    }
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ service: 'rate_limit', op: 'eval', ms: 25 }),
      expect.stringContaining('exceeded wall-clock budget'),
    );
  });

  it('clears the underlying timer when the promise resolves first (no leaked handle)', async () => {
    // If the timer survived after a happy-path resolve, vitest's
    // unhandled-rejection detection would catch a stale reject. We
    // assert no rejection fires after the value resolved.
    const result = await withTimeout(Promise.resolve('done'), {
      ms: 50,
      service: 'jwt',
      op: 'get',
    });
    expect(result).toBe('done');
    // Wait past the original timeout — if the timer leaked it would
    // fire here and surface as an unhandled rejection.
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
});

describe('withTimeoutOrNull', () => {
  it('returns the value on success', async () => {
    const result = await withTimeoutOrNull(Promise.resolve('hit'), {
      ms: 1000,
      service: 'jwt',
      op: 'get',
    });
    expect(result).toBe('hit');
  });

  it('returns null on timeout (no throw)', async () => {
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200));
    const result = await withTimeoutOrNull(slow, {
      ms: 25,
      service: 'jwt',
      op: 'get',
    });
    expect(result).toBeNull();
  });

  it('still emits metric + log on timeout-then-null path', async () => {
    const metrics = makeMetrics();
    const logger = makeLogger();
    const slow = new Promise<string>((resolve) => setTimeout(() => resolve('late'), 200));
    await withTimeoutOrNull(slow, {
      ms: 25,
      service: 'pricing',
      op: 'get',
      metrics,
      logger,
    });
    expect(metrics.inc).toHaveBeenCalledWith('pricing_cache_timeout_total', { op: 'get' });
    expect(logger.warn).toHaveBeenCalled();
  });

  it('re-throws non-timeout errors (e.g. ECONNREFUSED)', async () => {
    const failing = Promise.reject(new Error('ECONNREFUSED'));
    await expect(
      withTimeoutOrNull(failing, { ms: 1000, service: 'jwt', op: 'get' }),
    ).rejects.toThrow('ECONNREFUSED');
  });
});
