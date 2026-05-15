import { ProviderError, ValidationError } from '@ai-gateway/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertSameOrigin,
  computeBackoffMs,
  isRetryableNetworkError,
  retryFetch,
} from './helpers.js';

describe('assertSameOrigin', () => {
  const ALLOWED = 'https://queue.fal.run';

  it('returns the parsed URL when origins match exactly', () => {
    const url = assertSameOrigin(`${ALLOWED}/fal-ai/flux/requests/abc/status`, ALLOWED);
    expect(url).toBeInstanceOf(URL);
    expect(url.origin).toBe(ALLOWED);
    expect(url.pathname).toBe('/fal-ai/flux/requests/abc/status');
  });

  it('throws ValidationError on empty string', () => {
    expect(() => assertSameOrigin('', ALLOWED)).toThrow(ValidationError);
  });

  it('throws ValidationError on malformed URL', () => {
    expect(() => assertSameOrigin('not-a-url', ALLOWED)).toThrow(ValidationError);
    expect(() => assertSameOrigin('http://', ALLOWED)).toThrow(ValidationError);
    expect(() => assertSameOrigin('://no-scheme.com', ALLOWED)).toThrow(ValidationError);
  });

  describe('spoofing patterns rejected with ProviderError', () => {
    it('subdomain attack: queue.fal.run.evil.com', () => {
      expect(() =>
        assertSameOrigin('https://queue.fal.run.evil.com/fal-ai/flux/requests/abc', ALLOWED),
      ).toThrow(ProviderError);
    });

    it('userinfo attack: queue.fal.run@evil.com (URL parser treats @ as userinfo)', () => {
      // The host here is `evil.com`, NOT `queue.fal.run`. Naive `startsWith`
      // check would mistakenly pass.
      const url = 'https://queue.fal.run@evil.com/fal-ai/flux/requests/abc';
      expect(() => assertSameOrigin(url, ALLOWED)).toThrow(ProviderError);
      // Sanity: confirm what the URL parser actually saw.
      expect(new URL(url).hostname).toBe('evil.com');
    });

    it('different port: queue.fal.run:8080', () => {
      expect(() =>
        assertSameOrigin('https://queue.fal.run:8080/fal-ai/flux/requests/abc', ALLOWED),
      ).toThrow(ProviderError);
    });

    it('different protocol: http instead of https', () => {
      expect(() =>
        assertSameOrigin('http://queue.fal.run/fal-ai/flux/requests/abc', ALLOWED),
      ).toThrow(ProviderError);
    });

    it('IPv4 instead of hostname: 1.2.3.4', () => {
      expect(() => assertSameOrigin('https://1.2.3.4/fal-ai/flux/requests/abc', ALLOWED)).toThrow(
        ProviderError,
      );
    });

    it('different TLD: queue.fal.com (not .run)', () => {
      expect(() =>
        assertSameOrigin('https://queue.fal.com/fal-ai/flux/requests/abc', ALLOWED),
      ).toThrow(ProviderError);
    });

    it('insertion before scheme separator: not even close to queue.fal.run', () => {
      expect(() => assertSameOrigin('https://attacker.com/queue.fal.run/abc', ALLOWED)).toThrow(
        ProviderError,
      );
    });
  });

  it('exposes parsed URL.pathname so callers can route on path', () => {
    const url = assertSameOrigin(
      'https://queue.fal.run/fal-ai/flux/requests/abc/status?x=1',
      ALLOWED,
    );
    expect(url.pathname).toBe('/fal-ai/flux/requests/abc/status');
    expect(url.search).toBe('?x=1');
  });
});

describe('computeBackoffMs', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns 0 when Math.random returns 0 (lower bound)', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    expect(computeBackoffMs(0, 250, 5000)).toBe(0);
    expect(computeBackoffMs(5, 250, 5000)).toBe(0);
  });

  it('returns the cap when Math.random returns ~1 (upper bound, inclusive)', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.9999999);
    // attempt=0: cap = min(5000, 250 * 2^0) = 250 → floor(0.9999999 * 251) = 250
    expect(computeBackoffMs(0, 250, 5000)).toBe(250);
    // attempt=5: cap = min(5000, 250 * 32 = 8000) = 5000 → floor(0.9999999 * 5001) = 5000
    expect(computeBackoffMs(5, 250, 5000)).toBe(5000);
  });

  it('exponential growth before saturation at the cap', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    // attempts 0..5 with base=250, max=5000:
    //   cap[0] = 250  → floor(0.5 * 251)  = 125
    //   cap[1] = 500  → floor(0.5 * 501)  = 250
    //   cap[2] = 1000 → floor(0.5 * 1001) = 500
    //   cap[3] = 2000 → floor(0.5 * 2001) = 1000
    //   cap[4] = 4000 → floor(0.5 * 4001) = 2000
    //   cap[5] = 5000 (saturated) → floor(0.5 * 5001) = 2500
    expect(computeBackoffMs(0, 250, 5000)).toBe(125);
    expect(computeBackoffMs(1, 250, 5000)).toBe(250);
    expect(computeBackoffMs(2, 250, 5000)).toBe(500);
    expect(computeBackoffMs(3, 250, 5000)).toBe(1000);
    expect(computeBackoffMs(4, 250, 5000)).toBe(2000);
    expect(computeBackoffMs(5, 250, 5000)).toBe(2500);
  });

  it('throws ValidationError on negative attempt', () => {
    expect(() => computeBackoffMs(-1, 250, 5000)).toThrow(ValidationError);
  });

  it('throws ValidationError on non-integer attempt (NaN, Infinity, fractional)', () => {
    expect(() => computeBackoffMs(Number.NaN, 250, 5000)).toThrow(ValidationError);
    expect(() => computeBackoffMs(Number.POSITIVE_INFINITY, 250, 5000)).toThrow(ValidationError);
    expect(() => computeBackoffMs(1.5, 250, 5000)).toThrow(ValidationError);
  });

  it('throws ValidationError on baseMs < 1 or invalid', () => {
    expect(() => computeBackoffMs(0, 0, 5000)).toThrow(ValidationError);
    expect(() => computeBackoffMs(0, -1, 5000)).toThrow(ValidationError);
    expect(() => computeBackoffMs(0, Number.NaN, 5000)).toThrow(ValidationError);
  });

  it('throws ValidationError on maxDelayMs < 1 or invalid', () => {
    expect(() => computeBackoffMs(0, 250, 0)).toThrow(ValidationError);
    expect(() => computeBackoffMs(0, 250, -1)).toThrow(ValidationError);
  });
});

describe('isRetryableNetworkError', () => {
  function makeNetworkError(code: string): Error {
    const err = new TypeError('fetch failed');
    (err as Error & { cause: { code: string } }).cause = { code };
    return err;
  }

  it.each(['ECONNREFUSED', 'ETIMEDOUT', 'ECONNRESET'])(
    'returns true for cause.code = %s',
    (code) => {
      expect(isRetryableNetworkError(makeNetworkError(code))).toBe(true);
    },
  );

  it('returns false for AbortError name (explicit cancellation)', () => {
    const err = new Error('aborted');
    err.name = 'AbortError';
    expect(isRetryableNetworkError(err)).toBe(false);
  });

  it('returns false for TimeoutError name (AbortSignal.timeout fired)', () => {
    const err = new Error('timed out');
    err.name = 'TimeoutError';
    expect(isRetryableNetworkError(err)).toBe(false);
  });

  it('returns false for unknown error.cause.code', () => {
    expect(isRetryableNetworkError(makeNetworkError('SOMETHING_ELSE'))).toBe(false);
  });

  it('returns false for non-Error values (string, null, undefined, object)', () => {
    expect(isRetryableNetworkError('boom')).toBe(false);
    expect(isRetryableNetworkError(null)).toBe(false);
    expect(isRetryableNetworkError(undefined)).toBe(false);
    expect(isRetryableNetworkError({ message: 'fake' })).toBe(false);
  });

  it('returns false for Error without cause', () => {
    expect(isRetryableNetworkError(new Error('plain'))).toBe(false);
  });

  it('returns false for Error with cause but no code field', () => {
    const err = new Error('partial');
    (err as Error & { cause: object }).cause = { somethingElse: 'x' };
    expect(isRetryableNetworkError(err)).toBe(false);
  });
});

describe('retryFetch', () => {
  function okResponse(status = 200): Response {
    return new Response('{}', { status });
  }

  it('returns the response on success first try with no sleep', async () => {
    const request = vi.fn(async () => okResponse(200));
    const onAttempt = vi.fn();
    const start = Date.now();
    const response = await retryFetch({
      request,
      shouldRetryResponse: (r) => r.status >= 500,
      isRetryableError: () => false,
      maxAttempts: 3,
      baseDelayMs: 250,
      maxDelayMs: 5000,
      onAttempt,
    });
    expect(response.status).toBe(200);
    expect(request).toHaveBeenCalledTimes(1);
    expect(onAttempt).toHaveBeenCalledTimes(1);
    expect(Date.now() - start).toBeLessThan(100);
  });

  it('retries on retryable response and eventually returns 200', async () => {
    let calls = 0;
    const request = vi.fn(async () => {
      calls++;
      return okResponse(calls < 3 ? 503 : 200);
    });
    const response = await retryFetch({
      request,
      shouldRetryResponse: (r) => r.status >= 500,
      isRetryableError: () => false,
      maxAttempts: 5,
      baseDelayMs: 1, // keep test fast
      maxDelayMs: 5,
      onAttempt: vi.fn(),
    });
    expect(response.status).toBe(200);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('exhausts attempts and returns the last retryable response', async () => {
    const request = vi.fn(async () => okResponse(503));
    const response = await retryFetch({
      request,
      shouldRetryResponse: (r) => r.status >= 500,
      isRetryableError: () => false,
      maxAttempts: 3,
      baseDelayMs: 1,
      maxDelayMs: 5,
    });
    expect(response.status).toBe(503);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('throws non-retryable error immediately without further attempts', async () => {
    const fatal = new Error('fatal');
    const request = vi.fn(async () => {
      throw fatal;
    });
    await expect(
      retryFetch({
        request,
        shouldRetryResponse: () => false,
        isRetryableError: () => false,
        maxAttempts: 5,
        baseDelayMs: 1,
        maxDelayMs: 5,
      }),
    ).rejects.toBe(fatal);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('retries on retryable error then succeeds', async () => {
    let calls = 0;
    const transient = new Error('transient');
    const request = vi.fn(async () => {
      calls++;
      if (calls < 2) throw transient;
      return okResponse(200);
    });
    const response = await retryFetch({
      request,
      shouldRetryResponse: () => false,
      isRetryableError: () => true,
      maxAttempts: 3,
      baseDelayMs: 1,
      maxDelayMs: 5,
    });
    expect(response.status).toBe(200);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('exhausts attempts and throws the last retryable error', async () => {
    const transient = new Error('transient');
    const request = vi.fn(async () => {
      throw transient;
    });
    await expect(
      retryFetch({
        request,
        shouldRetryResponse: () => false,
        isRetryableError: () => true,
        maxAttempts: 3,
        baseDelayMs: 1,
        maxDelayMs: 5,
      }),
    ).rejects.toBe(transient);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it('aborts BEFORE first attempt when signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort(new Error('pre-aborted'));
    const request = vi.fn(async () => okResponse(200));
    await expect(
      retryFetch({
        request,
        shouldRetryResponse: () => false,
        isRetryableError: () => true,
        maxAttempts: 3,
        baseDelayMs: 1,
        maxDelayMs: 5,
        signal: controller.signal,
      }),
    ).rejects.toThrow('pre-aborted');
    expect(request).not.toHaveBeenCalled();
  });

  it('aborts DURING sleep — stops retrying mid-cycle', async () => {
    const controller = new AbortController();
    let calls = 0;
    const request = vi.fn(async () => {
      calls++;
      return okResponse(503); // always retryable
    });
    // Abort after a brief delay — should land inside the first sleep.
    setTimeout(() => controller.abort(new Error('aborted-during-sleep')), 20);
    await expect(
      retryFetch({
        request,
        shouldRetryResponse: (r) => r.status >= 500,
        isRetryableError: () => false,
        maxAttempts: 5,
        baseDelayMs: 100,
        maxDelayMs: 200,
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted-during-sleep');
    expect(calls).toBeLessThan(5);
  });

  it('aborts BETWEEN attempts (signal flipped after a request completes)', async () => {
    const controller = new AbortController();
    let calls = 0;
    const request = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        // Schedule abort to land before the iteration-start check on attempt #2.
        setImmediate(() => controller.abort(new Error('aborted-between')));
      }
      return okResponse(503);
    });
    await expect(
      retryFetch({
        request,
        shouldRetryResponse: (r) => r.status >= 500,
        isRetryableError: () => false,
        maxAttempts: 5,
        baseDelayMs: 1,
        maxDelayMs: 5,
        signal: controller.signal,
      }),
    ).rejects.toThrow('aborted-between');
    expect(calls).toBeLessThanOrEqual(2);
  });

  it('invokes onAttempt for every attempt with correct counters', async () => {
    let calls = 0;
    const request = vi.fn(async () => {
      calls++;
      return okResponse(calls < 3 ? 503 : 200);
    });
    const onAttempt = vi.fn();
    await retryFetch({
      request,
      shouldRetryResponse: (r) => r.status >= 500,
      isRetryableError: () => false,
      maxAttempts: 5,
      baseDelayMs: 1,
      maxDelayMs: 5,
      onAttempt,
    });
    expect(onAttempt).toHaveBeenCalledTimes(3);
    for (let i = 0; i < 3; i++) {
      const call = onAttempt.mock.calls[i]?.[0];
      expect(call).toMatchObject({ attempt: i, totalAttempts: 5 });
    }
  });

  it('validates maxAttempts >= 1', async () => {
    await expect(
      retryFetch({
        request: () => Promise.resolve(okResponse(200)),
        shouldRetryResponse: () => false,
        isRetryableError: () => false,
        maxAttempts: 0,
        baseDelayMs: 1,
        maxDelayMs: 5,
      }),
    ).rejects.toThrow(ValidationError);
  });
});
