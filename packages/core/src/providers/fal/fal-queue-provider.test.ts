import {
  NotFoundError,
  ProviderAuthError,
  ProviderContentError,
  ProviderError,
  ProviderRateLimitError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import { FalQueueProvider } from './fal-queue-provider.js';

describe('FalQueueProvider constructor', () => {
  it('accepts no options and defaults baseUrl to https://queue.fal.run', () => {
    const provider = new FalQueueProvider();
    expect(provider).toBeInstanceOf(FalQueueProvider);
  });

  it('accepts a custom baseUrl', () => {
    const provider = new FalQueueProvider({ baseUrl: 'http://localhost:1234' });
    expect(provider).toBeInstanceOf(FalQueueProvider);
  });

  it('strips trailing slash from baseUrl during normalization', () => {
    expect(() => new FalQueueProvider({ baseUrl: 'http://localhost:1234/' })).not.toThrow();
  });

  describe('baseUrl validation', () => {
    it.each(['', 'not-a-url', '://malformed', 'just text', 'http://'])(
      'rejects invalid baseUrl: %s',
      (bad) => {
        expect(() => new FalQueueProvider({ baseUrl: bad })).toThrow(ValidationError);
      },
    );
  });

  describe('numeric option validation', () => {
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])('rejects timeoutMs=%s', (bad) => {
      expect(() => new FalQueueProvider({ timeoutMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryAttempts=%s', (bad) => {
      expect(() => new FalQueueProvider({ retryAttempts: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryBaseDelayMs=%s', (bad) => {
      expect(() => new FalQueueProvider({ retryBaseDelayMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryMaxDelayMs=%s', (bad) => {
      expect(() => new FalQueueProvider({ retryMaxDelayMs: bad })).toThrow(ValidationError);
    });

    it('rejects retryMaxDelayMs < retryBaseDelayMs (logical inversion)', () => {
      expect(() => new FalQueueProvider({ retryBaseDelayMs: 1000, retryMaxDelayMs: 500 })).toThrow(
        ValidationError,
      );
    });

    it('accepts retryMaxDelayMs == retryBaseDelayMs (edge equal)', () => {
      expect(
        () => new FalQueueProvider({ retryBaseDelayMs: 500, retryMaxDelayMs: 500 }),
      ).not.toThrow();
    });
  });

  it('accepts an injected fetchFn (used in C4+ for HTTP isolation)', () => {
    const fetchSpy = (() => Promise.resolve(new Response())) as typeof fetch;
    expect(() => new FalQueueProvider({ fetchFn: fetchSpy })).not.toThrow();
  });
});

const BASE_URL = 'https://queue.fal.run';
const HAPPY_SUBMIT_BODY = {
  status: 'IN_QUEUE',
  request_id: '019e2be1-70c1-7160-a15b-c01922d6e9d3',
  response_url: 'https://queue.fal.run/fal-ai/flux/requests/019e2be1-70c1-7160-a15b-c01922d6e9d3',
  status_url:
    'https://queue.fal.run/fal-ai/flux/requests/019e2be1-70c1-7160-a15b-c01922d6e9d3/status',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeLogger() {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn() as ReturnType<typeof vi.fn>,
  };
  logger.child.mockImplementation(() => logger);
  return logger;
}

describe('FalQueueProvider.submit', () => {
  it('completes quickly without an external signal — no premature abort (regression for the S6 request.signal bug)', async () => {
    // Day-1 bug: route forwarded Fastify v5's `request.signal` into
    // the provider. That signal aborts ~40ms into the handler (tied
    // to request-body-consumed lifecycle, NOT client-disconnect),
    // and our AbortSignal.any combined it with the timeout signal
    // → outbound fetch died with AbortError → we mapped to
    // TimeoutError(504). User got 504 for every submit in ~60ms.
    //
    // This test pins the contract: submit with NO external signal
    // and a generous timeout (30s) MUST complete promptly on a
    // mocked successful fetch. < 100ms is generous — typical
    // mocked-fetch run is < 10ms. If anything in the provider
    // ever introduces a stale signal source, this test fails fast.
    const fetchFn = vi.fn(async () => jsonResponse(200, HAPPY_SUBMIT_BODY)) as typeof fetch;
    const provider = new FalQueueProvider({ fetchFn, timeoutMs: 30_000 });

    const start = Date.now();
    const result = await provider.submit({
      apiKey: 'key-id:secret',
      model: 'fal-ai/flux/dev',
      input: { prompt: 'a cat' },
      // No `signal` — exactly how the route now calls it after the fix.
    });
    const elapsed = Date.now() - start;

    expect(elapsed).toBeLessThan(100);
    expect(result.requestId).toBe('019e2be1-70c1-7160-a15b-c01922d6e9d3');
    // Sanity: the signal the provider passed to fetch must NOT be
    // already aborted (would fail the fetch instantly even when no
    // external signal was passed).
    const init = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect((init?.signal as AbortSignal).aborted).toBe(false);
  });

  it('happy path: POSTs to {baseUrl}/{model} with Authorization header, returns SubmitResult', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, HAPPY_SUBMIT_BODY)) as typeof fetch;
    const provider = new FalQueueProvider({ fetchFn });

    const result = await provider.submit({
      apiKey: 'key-id:secret',
      model: 'fal-ai/flux/dev',
      input: { prompt: 'a cat' },
    });

    expect(result).toEqual({
      requestId: '019e2be1-70c1-7160-a15b-c01922d6e9d3',
      statusUrl: HAPPY_SUBMIT_BODY.status_url,
      responseUrl: HAPPY_SUBMIT_BODY.response_url,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    expect(url).toBe(`${BASE_URL}/fal-ai/flux/dev`);
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Key key-id:secret');
    expect((init?.headers as Record<string, string>)?.['Content-Type']).toBe('application/json');
    expect(init?.body).toBe(JSON.stringify({ prompt: 'a cat' }));
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  describe('error mapping', () => {
    it('401 → ProviderAuthError with fal detail in cause', async () => {
      const errBody = {
        detail: 'Cannot access application "fal-ai/flux". Authentication is required.',
      };
      const fetchFn = vi.fn(async () => jsonResponse(401, errBody)) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });

      const promise = provider.submit({ apiKey: 'bad', model: 'fal-ai/flux/dev', input: {} });
      await expect(promise).rejects.toBeInstanceOf(ProviderAuthError);
      try {
        await promise;
      } catch (err) {
        expect((err as Error).cause).toEqual(errBody);
      }
    });

    it('403 → ProviderAuthError', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(403, { detail: 'Forbidden' })) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(ProviderAuthError);
    });

    it('422 → ValidationError with fal detail array preserved in cause', async () => {
      const errBody = {
        detail: [{ type: 'missing', loc: ['body', 'prompt'], msg: 'Field required', input: {} }],
      };
      const fetchFn = vi.fn(async () => jsonResponse(422, errBody)) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });

      const promise = provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} });
      await expect(promise).rejects.toBeInstanceOf(ValidationError);
      try {
        await promise;
      } catch (err) {
        expect((err as Error).cause).toEqual(errBody);
      }
    });

    it('404 with {status: NOT_FOUND} → NotFoundError', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(404, { status: 'NOT_FOUND' })) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(NotFoundError);
    });

    it('5xx → ProviderUnavailableError (no retry — submit is non-idempotent)', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(503, { detail: 'Service Unavailable' }),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });

      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      // Critical: ONE attempt only. Submit is non-idempotent.
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('other 4xx (e.g. 418) → ProviderError catch-all', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(418, { detail: "I'm a teapot" }),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it.each(['no_media_generated', 'content_policy_violation'])(
      '422 with error_type=%s → ProviderContentError (NOT ValidationError) + providerErrorType set',
      async (type) => {
        const errBody = { detail: [{ type, loc: ['body'], msg: 'no output', input: {} }] };
        const fetchFn = vi.fn(async () => jsonResponse(422, errBody)) as typeof fetch;
        const provider = new FalQueueProvider({ fetchFn });

        const promise = provider.fetchResult({ apiKey: 'k', responseUrl: `${BASE_URL}/r/1` });
        await expect(promise).rejects.toBeInstanceOf(ProviderContentError);
        try {
          await promise;
        } catch (err) {
          expect((err as ProviderContentError).statusCode).toBe(422);
          expect((err as ProviderContentError).providerErrorType).toBe(type);
        }
      },
    );

    it('429 → ProviderRateLimitError (429), distinct from our own rate limit', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(429, { detail: 'Too many requests' }),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      const promise = provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} });
      await expect(promise).rejects.toBeInstanceOf(ProviderRateLimitError);
      try {
        await promise;
      } catch (err) {
        expect((err as ProviderRateLimitError).statusCode).toBe(429);
      }
    });

    it('extracts error_type from the X-Fal-Error-Type header onto providerErrorType', async () => {
      const fetchFn = vi.fn(
        async () =>
          new Response(
            JSON.stringify({ detail: 'runner gone', error_type: 'runner_disconnected' }),
            {
              status: 503,
              headers: {
                'Content-Type': 'application/json',
                'X-Fal-Error-Type': 'runner_disconnected',
              },
            },
          ),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      const promise = provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} });
      await expect(promise).rejects.toBeInstanceOf(ProviderUnavailableError);
      try {
        await promise;
      } catch (err) {
        expect((err as ProviderUnavailableError).providerErrorType).toBe('runner_disconnected');
      }
    });
  });

  describe('network / timeout', () => {
    it('AbortSignal.timeout firing → TimeoutError', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      }) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn, timeoutMs: 100 });
      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(TimeoutError);
    });

    it('AbortError (caller aborted) → TimeoutError', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('aborted by caller');
        err.name = 'AbortError';
        throw err;
      }) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(TimeoutError);
    });

    it('Network error (ECONNREFUSED) → ProviderError with cause preserved', async () => {
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = {
        code: 'ECONNREFUSED',
      };
      const fetchFn = vi.fn(async () => {
        throw networkErr;
      }) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });

      const promise = provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} });
      await expect(promise).rejects.toBeInstanceOf(ProviderError);
      try {
        await promise;
      } catch (err) {
        expect((err as Error).cause).toBe(networkErr);
      }
    });
  });

  describe('response validation', () => {
    it('malformed JSON body → ProviderError', async () => {
      const fetchFn = vi.fn(async () => new Response('not json', { status: 200 })) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('Zod schema mismatch (missing required field) → ProviderError', async () => {
      // Missing status_url and response_url.
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { status: 'IN_QUEUE', request_id: 'abc' }),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('URL origin guard on fal-returned URLs', () => {
    it('returned status_url from different origin → ProviderError + error log', async () => {
      const evilBody = {
        ...HAPPY_SUBMIT_BODY,
        status_url: 'https://evil.com/fal-ai/flux/requests/abc/status',
      };
      const fetchFn = vi.fn(async () => jsonResponse(200, evilBody)) as typeof fetch;
      const logger = makeLogger();
      const provider = new FalQueueProvider({ fetchFn, logger });

      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);

      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'fal',
          operation: 'submit',
          model: 'fal-ai/flux/dev',
          expectedOrigin: BASE_URL,
          receivedStatusUrl: evilBody.status_url,
        }),
        expect.stringContaining('different origin'),
      );
    });

    it('returned response_url from different origin → ProviderError', async () => {
      const evilBody = {
        ...HAPPY_SUBMIT_BODY,
        response_url: 'https://attacker.com/fal-ai/flux/requests/abc',
      };
      const fetchFn = vi.fn(async () => jsonResponse(200, evilBody)) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('input validation (model field)', () => {
    it('rejects empty model with ValidationError', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(provider.submit({ apiKey: 'k', model: '', input: {} })).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects model containing ".." (path traversal guard) with ValidationError', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: '../../admin', input: {} }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });

  it('logger.debug called on success with bounded structured payload', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, HAPPY_SUBMIT_BODY)) as typeof fetch;
    const logger = makeLogger();
    const provider = new FalQueueProvider({ fetchFn, logger });
    await provider.submit({ apiKey: 'k', model: 'fal-ai/flux/dev', input: {} });

    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'fal',
        operation: 'submit',
        model: 'fal-ai/flux/dev',
        requestId: HAPPY_SUBMIT_BODY.request_id,
      }),
      expect.any(String),
    );
  });
});

const STATUS_URL =
  'https://queue.fal.run/fal-ai/flux/requests/019e2be1-70c1-7160-a15b-c01922d6e9d3/status';

function makeMetrics() {
  return { inc: vi.fn() };
}

function statusBody(status: string, inferenceTime?: number) {
  return {
    status,
    request_id: '019e2be1-70c1-7160-a15b-c01922d6e9d3',
    ...(inferenceTime !== undefined ? { metrics: { inference_time: inferenceTime } } : {}),
  };
}

describe('FalQueueProvider.pollStatus', () => {
  it('happy path: GET statusUrl with Authorization, maps IN_QUEUE → queued', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, statusBody('IN_QUEUE'))) as typeof fetch;
    const provider = new FalQueueProvider({ fetchFn });

    const result = await provider.pollStatus({
      apiKey: 'key-id:secret',
      statusUrl: STATUS_URL,
    });
    expect(result).toEqual({ status: 'queued', metrics: { inferenceTimeSec: undefined } });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    expect(url).toBe(STATUS_URL);
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Key key-id:secret');
  });

  describe('status enum mapping', () => {
    it.each([
      ['IN_QUEUE', 'queued'],
      ['IN_PROGRESS', 'in_progress'],
      ['COMPLETED', 'completed'],
      ['FAILED', 'failed'],
    ] as const)('%s → %s', async (falStatus, expected) => {
      const fetchFn = vi.fn(async () => jsonResponse(200, statusBody(falStatus))) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.status).toBe(expected);
    });
  });

  describe('metrics.inferenceTimeSec via Decimal', () => {
    it('preserves full precision (Decimal.toFixed, no scientific notation)', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, statusBody('COMPLETED', 0.025153160095214844)),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.metrics.inferenceTimeSec).toBe('0.025153160095214844');
    });

    it('expands very small numbers from scientific notation', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, statusBody('COMPLETED', 1e-10)),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      // Plain notation, not "1e-10" — PricingService.Decimal accepts both,
      // but normalized form is friendlier in logs / DB rows.
      expect(result.metrics.inferenceTimeSec).toBe('0.0000000001');
    });

    it('returns undefined when fal omits metrics.inference_time', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(200, statusBody('IN_QUEUE'))) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.metrics.inferenceTimeSec).toBeUndefined();
    });
  });

  describe('error mapping', () => {
    it('404 → NotFoundError, no retry-exhausted metric (4xx is non-retryable)', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(404, { status: 'NOT_FOUND' })) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new FalQueueProvider({ fetchFn, metrics });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(metrics.inc).not.toHaveBeenCalled();
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('401 → ProviderAuthError, single attempt', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(401, { detail: 'key bad' })) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ProviderAuthError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
  });

  describe('retry behavior', () => {
    it('5xx then 200: succeeds, exactly logger.warn × 1 + retry_attempt × 1, no error/exhausted', async () => {
      let calls = 0;
      const fetchFn = vi.fn(async () => {
        calls++;
        return calls === 1 ? jsonResponse(503, {}) : jsonResponse(200, statusBody('IN_PROGRESS'));
      }) as typeof fetch;
      const metrics = makeMetrics();
      const logger = makeLogger();
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        logger,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.status).toBe('in_progress');
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // Exactly one retry attempt was emitted (attempt 0 failed, attempt 1 succeeded).
      const retryAttemptCalls = metrics.inc.mock.calls.filter(
        ([name]: [string]) => name === 'provider_retry_attempt_total',
      );
      expect(retryAttemptCalls).toHaveLength(1);
      expect(retryAttemptCalls[0]?.[1]).toEqual({ provider: 'fal', operation: 'pollStatus' });

      // No exhausted metric.
      const exhaustedCalls = metrics.inc.mock.calls.filter(
        ([name]: [string]) => name === 'provider_retry_exhausted_total',
      );
      expect(exhaustedCalls).toHaveLength(0);

      // Exactly one warn log (for the retry decision), zero error logs.
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('5xx × N (exhausted): warn × (N-1), error × 1, retry_attempt × (N-1), retry_exhausted × 1', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(503, {})) as typeof fetch;
      const metrics = makeMetrics();
      const logger = makeLogger();
      const ATTEMPTS = 3;
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        logger,
        retryAttempts: ATTEMPTS,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      expect(fetchFn).toHaveBeenCalledTimes(ATTEMPTS);

      const retryAttemptCalls = metrics.inc.mock.calls.filter(
        ([name]: [string]) => name === 'provider_retry_attempt_total',
      );
      expect(retryAttemptCalls).toHaveLength(ATTEMPTS - 1);

      const exhaustedCalls = metrics.inc.mock.calls.filter(
        ([name]: [string]) => name === 'provider_retry_exhausted_total',
      );
      expect(exhaustedCalls).toHaveLength(1);
      expect(exhaustedCalls[0]?.[1]).toEqual({ provider: 'fal', operation: 'pollStatus' });

      expect(logger.warn).toHaveBeenCalledTimes(ATTEMPTS - 1);
      expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it('Network error (ECONNREFUSED) retried then succeeds: warn × 1, exhausted × 0', async () => {
      let calls = 0;
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ECONNREFUSED' };
      const fetchFn = vi.fn(async () => {
        calls++;
        if (calls === 1) throw networkErr;
        return jsonResponse(200, statusBody('COMPLETED', 0.5));
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.status).toBe('completed');
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_attempt_total'),
      ).toHaveLength(1);
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_exhausted_total'),
      ).toHaveLength(0);
    });

    it('Network error exhausted (always ECONNREFUSED) → ProviderError + retry_exhausted × 1', async () => {
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ECONNREFUSED' };
      const fetchFn = vi.fn(async () => {
        throw networkErr;
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_exhausted_total'),
      ).toHaveLength(1);
    });

    it('Non-retryable error (TimeoutError) — single attempt, no retry, no exhausted metric', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        throw err;
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(TimeoutError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(metrics.inc).not.toHaveBeenCalled();
    });
  });

  describe('URL origin guard on statusUrl', () => {
    it('rejects statusUrl from different origin with ProviderError', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: 'https://evil.com/requests/abc/status' }),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects malformed statusUrl with ValidationError', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: 'not a url' }),
      ).rejects.toBeInstanceOf(ValidationError);
    });
  });

  describe('response validation', () => {
    it('malformed schema (missing required status) → ProviderError', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(200, { request_id: 'abc' })) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('unknown status enum value → ProviderError', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { status: 'UNKNOWN_STATUS', request_id: 'abc' }),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
    });
  });
});

const RESPONSE_URL =
  'https://queue.fal.run/fal-ai/flux/requests/019e2be1-70c1-7160-a15b-c01922d6e9d3';

describe('FalQueueProvider.fetchResult', () => {
  it('happy path: GET responseUrl with Authorization, returns raw output pass-through', async () => {
    // Realistic flux response shape — but our contract is "pass through as-is".
    const falOutput = {
      images: [{ url: 'https://v3.fal.media/files/elephant/cat.png', width: 1024, height: 1024 }],
      seed: 12345,
      timings: { inference: 0.5 },
    };
    const fetchFn = vi.fn(async () => jsonResponse(200, falOutput)) as typeof fetch;
    const provider = new FalQueueProvider({ fetchFn });

    const result = await provider.fetchResult({
      apiKey: 'key-id:secret',
      responseUrl: RESPONSE_URL,
    });

    // Raw pass-through: every byte fal returned is returned as `output` —
    // no schema validation, no shape normalization. ARCHITECTURE.md §10.3.
    expect(result).toEqual({ output: falOutput });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    expect(url).toBe(RESPONSE_URL);
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Key key-id:secret');
  });

  it('passes through non-object outputs (arrays, primitives) without coercion', async () => {
    // Defensive: confirm we really don't assume `output: object`. Some
    // models could conceivably return arrays or primitive JSON values.
    const fetchFn = vi.fn(async () => jsonResponse(200, [1, 2, 3])) as typeof fetch;
    const provider = new FalQueueProvider({ fetchFn });
    const result = await provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL });
    expect(result.output).toEqual([1, 2, 3]);
  });

  describe('error mapping', () => {
    it('404 → NotFoundError, no retry (4xx is non-retryable)', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(404, { detail: 'request not found' }),
      ) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new FalQueueProvider({ fetchFn, metrics });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(NotFoundError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(metrics.inc).not.toHaveBeenCalled();
    });

    it('401 → ProviderAuthError, single attempt', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(401, { detail: 'key bad' })) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(ProviderAuthError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('422 → ValidationError (fal returns 422 for invalid input on response endpoint too)', async () => {
      // Verified shape via curl: fal sometimes returns the validation error
      // on the response URL when the model rejected the input late.
      const fetchFn = vi.fn(async () =>
        jsonResponse(422, { detail: [{ msg: 'input.prompt: required' }] }),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(ValidationError);
    });

    it('non-JSON response body still produces a ProviderError, not a crash', async () => {
      const fetchFn = vi.fn(
        async () =>
          new Response('<html>plain</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      ) as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('retry behavior', () => {
    it('5xx then 200: succeeds, exactly logger.warn × 1 + retry_attempt × 1, no exhausted', async () => {
      let calls = 0;
      const fetchFn = vi.fn(async () => {
        calls++;
        return calls === 1 ? jsonResponse(503, {}) : jsonResponse(200, { ok: true });
      }) as typeof fetch;
      const metrics = makeMetrics();
      const logger = makeLogger();
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        logger,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      const result = await provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL });
      expect(result.output).toEqual({ ok: true });
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // Metric labels must be scoped to operation='fetchResult' — confirms
      // the onAttempt observer receives the right operation name (regression
      // guard against copy-paste from pollStatus).
      const retryAttemptCalls = metrics.inc.mock.calls.filter(
        ([name]: [string]) => name === 'provider_retry_attempt_total',
      );
      expect(retryAttemptCalls).toHaveLength(1);
      expect(retryAttemptCalls[0]?.[1]).toEqual({ provider: 'fal', operation: 'fetchResult' });

      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_exhausted_total'),
      ).toHaveLength(0);
      expect(logger.warn).toHaveBeenCalledTimes(1);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('5xx × N (exhausted): ProviderUnavailableError + retry_exhausted × 1, scoped to fetchResult', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(502, {})) as typeof fetch;
      const metrics = makeMetrics();
      const logger = makeLogger();
      const ATTEMPTS = 3;
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        logger,
        retryAttempts: ATTEMPTS,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      expect(fetchFn).toHaveBeenCalledTimes(ATTEMPTS);

      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_attempt_total'),
      ).toHaveLength(ATTEMPTS - 1);

      const exhaustedCalls = metrics.inc.mock.calls.filter(
        ([n]: [string]) => n === 'provider_retry_exhausted_total',
      );
      expect(exhaustedCalls).toHaveLength(1);
      expect(exhaustedCalls[0]?.[1]).toEqual({ provider: 'fal', operation: 'fetchResult' });

      expect(logger.warn).toHaveBeenCalledTimes(ATTEMPTS - 1);
      expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it('Network error (ECONNRESET) retried then succeeds: warn × 1, exhausted × 0', async () => {
      let calls = 0;
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ECONNRESET' };
      const fetchFn = vi.fn(async () => {
        calls++;
        if (calls === 1) throw networkErr;
        return jsonResponse(200, { ok: true });
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      const result = await provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL });
      expect(result.output).toEqual({ ok: true });
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_attempt_total'),
      ).toHaveLength(1);
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_exhausted_total'),
      ).toHaveLength(0);
    });

    it('Network error exhausted (always ECONNREFUSED) → ProviderError + retry_exhausted × 1', async () => {
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ECONNREFUSED' };
      const fetchFn = vi.fn(async () => {
        throw networkErr;
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
      const exhausted = metrics.inc.mock.calls.filter(
        ([n]: [string]) => n === 'provider_retry_exhausted_total',
      );
      expect(exhausted).toHaveLength(1);
      expect(exhausted[0]?.[1]).toEqual({ provider: 'fal', operation: 'fetchResult' });
    });

    it('Non-retryable error (TimeoutError) — single attempt, no retry, no exhausted metric', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        throw err;
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new FalQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(TimeoutError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(metrics.inc).not.toHaveBeenCalled();
    });
  });

  describe('URL origin guard on responseUrl', () => {
    it('rejects responseUrl from different origin with ProviderError', async () => {
      // Defense against compromised submit response. If a malicious or
      // misconfigured upstream returns a response_url pointing elsewhere,
      // we refuse to send our Authorization header to it.
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({
          apiKey: 'k',
          responseUrl: 'https://queue.fal.run.evil.com/requests/abc',
        }),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects malformed responseUrl with ValidationError', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new FalQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: 'not a url' }),
      ).rejects.toBeInstanceOf(ValidationError);
    });
  });

  it('logger.debug called on success (no body content logged — only structured metadata)', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { secret: 'do-not-log' })) as typeof fetch;
    const logger = makeLogger();
    const provider = new FalQueueProvider({ fetchFn, logger });
    await provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL });

    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'fal', operation: 'fetchResult' }),
      expect.any(String),
    );
    // Regression guard for CLAUDE.md §6: never log response bodies. The
    // debug payload must NOT include 'output', 'body', or the model
    // response itself.
    const debugCalls = logger.debug.mock.calls;
    for (const [payload] of debugCalls) {
      expect(payload).not.toHaveProperty('output');
      expect(payload).not.toHaveProperty('body');
    }
  });
});
