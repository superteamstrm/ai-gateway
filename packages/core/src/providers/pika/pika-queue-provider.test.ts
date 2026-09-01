import {
  NotFoundError,
  ProviderAccountError,
  ProviderAuthError,
  ProviderContentError,
  ProviderError,
  ProviderRateLimitError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import { PikaQueueProvider } from './pika-queue-provider.js';

const BASE_URL = 'https://api.dev.pika.art';
/** Real ids from the generated allowlist (`pika-routes.ts`). */
const MODEL = 'bytedance/seedream-4.0/text-to-image';
const VIDEO_MODEL = 'x-ai/grok-imagine-video/text-to-video';
const JOB_ID = '019e2be1-70c1-7160-a15b-c01922d6e9d3';
const STATUS_URL = `${BASE_URL}/v1/media/jobs/${JOB_ID}`;
const RESPONSE_URL = `${STATUS_URL}/content`;

/**
 * Distinctive marker planted in every `error.message` fixture. Pika's
 * diagnostic text can echo the prompt, so it must never reach an
 * AppError message (CLAUDE.md §6.3) — every failure assertion below
 * checks this string is absent from the thrown message.
 */
const LEAKY_MESSAGE = 'PROMPT-ECHO-a-cat-wearing-a-hat-7f3c9a';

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

function makeMetrics() {
  return { inc: vi.fn() };
}

/** A durable FAILED job envelope carrying the given machine-readable code. */
function failedEnvelope(code: string): Record<string, unknown> {
  return {
    id: JOB_ID,
    status: 'failed',
    model_id: MODEL,
    error: { code, message: LEAKY_MESSAGE },
  };
}

function fetchCalls(fetchFn: typeof fetch): unknown[][] {
  return (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls;
}

function headersOf(fetchFn: typeof fetch, call = 0): Record<string, string> {
  const init = fetchCalls(fetchFn)[call]?.[1] as RequestInit | undefined;
  return (init?.headers ?? {}) as Record<string, string>;
}

describe('PikaQueueProvider constructor', () => {
  it('accepts no options and defaults baseUrl to https://api.dev.pika.art', () => {
    expect(new PikaQueueProvider()).toBeInstanceOf(PikaQueueProvider);
  });

  it('accepts a custom baseUrl', () => {
    expect(new PikaQueueProvider({ baseUrl: 'http://localhost:4321' })).toBeInstanceOf(
      PikaQueueProvider,
    );
  });

  it('strips a trailing slash from baseUrl during normalization', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { id: JOB_ID, status: 'queued' }),
    ) as typeof fetch;
    const provider = new PikaQueueProvider({ fetchFn, baseUrl: 'https://api.dev.pika.art/' });
    await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
    // No double slash between the normalized base and the media path.
    expect(fetchCalls(fetchFn)[0]?.[0]).toBe(`${BASE_URL}/v1/media/${MODEL}`);
  });

  describe('baseUrl validation', () => {
    it.each(['', 'not-a-url', '://malformed', 'just text', 'http://'])(
      'rejects invalid baseUrl: %s',
      (bad) => {
        expect(() => new PikaQueueProvider({ baseUrl: bad })).toThrow(ValidationError);
      },
    );
  });

  describe('numeric option validation', () => {
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])('rejects timeoutMs=%s', (bad) => {
      expect(() => new PikaQueueProvider({ timeoutMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryAttempts=%s', (bad) => {
      expect(() => new PikaQueueProvider({ retryAttempts: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryBaseDelayMs=%s', (bad) => {
      expect(() => new PikaQueueProvider({ retryBaseDelayMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryMaxDelayMs=%s', (bad) => {
      expect(() => new PikaQueueProvider({ retryMaxDelayMs: bad })).toThrow(ValidationError);
    });

    it('rejects retryMaxDelayMs < retryBaseDelayMs (logical inversion)', () => {
      expect(() => new PikaQueueProvider({ retryBaseDelayMs: 1000, retryMaxDelayMs: 500 })).toThrow(
        ValidationError,
      );
    });

    it('accepts retryMaxDelayMs == retryBaseDelayMs (edge equal)', () => {
      expect(
        () => new PikaQueueProvider({ retryBaseDelayMs: 500, retryMaxDelayMs: 500 }),
      ).not.toThrow();
    });
  });
});

describe('PikaQueueProvider.submit', () => {
  it('happy path: POSTs to {baseUrl}/v1/media/{apiId} with X-API-Key and a JSON body', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { id: JOB_ID, status: 'queued', model_id: MODEL }),
    ) as typeof fetch;
    const provider = new PikaQueueProvider({ fetchFn });

    const result = await provider.submit({
      apiKey: 'pika-secret-key',
      model: MODEL,
      input: { prompt: 'a cat' },
    });

    // Pika returns only `id` — the poll URLs are CONSTRUCTED by us.
    expect(result).toEqual({
      requestId: JOB_ID,
      statusUrl: `${BASE_URL}/v1/media/jobs/${JOB_ID}`,
      responseUrl: `${BASE_URL}/v1/media/jobs/${JOB_ID}/content`,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchCalls(fetchFn)[0] ?? [];
    expect(url).toBe(`${BASE_URL}/v1/media/${MODEL}`);
    expect((init as RequestInit).method).toBe('POST');
    expect((init as RequestInit).body).toBe(JSON.stringify({ prompt: 'a cat' }));
    expect((init as RequestInit).signal).toBeInstanceOf(AbortSignal);
  });

  it('authenticates with X-API-Key, NOT fal-style `Authorization: Key`', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { id: JOB_ID, status: 'queued' }),
    ) as typeof fetch;
    const provider = new PikaQueueProvider({ fetchFn });
    await provider.submit({ apiKey: 'pika-secret-key', model: MODEL, input: {} });

    const headers = headersOf(fetchFn);
    expect(headers['X-API-Key']).toBe('pika-secret-key');
    expect(headers['Content-Type']).toBe('application/json');
    expect(headers.Authorization).toBeUndefined();
  });

  it('constructs statusUrl/responseUrl for an id returned by a DIFFERENT model route', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { id: 'job-abc-123', status: 'running' }),
    ) as typeof fetch;
    const provider = new PikaQueueProvider({ fetchFn });
    const result = await provider.submit({ apiKey: 'k', model: VIDEO_MODEL, input: {} });

    expect(fetchCalls(fetchFn)[0]?.[0]).toBe(`${BASE_URL}/v1/media/${VIDEO_MODEL}`);
    expect(result.statusUrl).toBe(`${BASE_URL}/v1/media/jobs/job-abc-123`);
    expect(result.responseUrl).toBe(`${BASE_URL}/v1/media/jobs/job-abc-123/content`);
  });

  describe('model allowlist (the generated pika-routes.ts)', () => {
    it('rejects a model that is not in the allowlist and never calls fetch', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: 'acme/not-a-real-model/text-to-image', input: {} }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects `jobs/{uuid}/content` — the 3-segment collision the allowlist exists to stop', async () => {
      // A format-only `vendor/model/function` regex would admit this and
      // let a client point our outbound URL at the job-read route.
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: `jobs/${JOB_ID}/content`, input: {} }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it.each(['', '../../admin', 'jobs/abc', 'bytedance/seedream-4.0', 'uploads'])(
      'rejects model %j with ValidationError and no fetch',
      async (bad) => {
        const fetchFn = vi.fn() as typeof fetch;
        const provider = new PikaQueueProvider({ fetchFn });
        await expect(
          provider.submit({ apiKey: 'k', model: bad, input: {} }),
        ).rejects.toBeInstanceOf(ValidationError);
        expect(fetchFn).not.toHaveBeenCalled();
      },
    );
  });

  describe('forbidden input keys', () => {
    it('rejects an input body containing webhook_url and never calls fetch', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({
          apiKey: 'k',
          model: MODEL,
          input: { prompt: 'a cat', webhook_url: 'https://evil.example/callback' },
        }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects webhook_url even when its value is null (key presence is what matters)', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: { webhook_url: null } }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('forwards look-alike keys untouched (only exact webhook_url is owned)', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'queued' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const input = { webhookUrl: 'https://ok.example', webhook_urls: [] };
      await provider.submit({ apiKey: 'k', model: MODEL, input });
      expect((fetchCalls(fetchFn)[0]?.[1] as RequestInit).body).toBe(JSON.stringify(input));
    });
  });

  describe('durable FAILED job envelope (body shape wins over HTTP status)', () => {
    it('HTTP 200 carrying status=failed THROWS — it is not a successful submit', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, failedEnvelope('content_moderation')),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });

      const promise = provider.submit({ apiKey: 'k', model: MODEL, input: {} });
      await expect(promise).rejects.toBeInstanceOf(ProviderContentError);
      await expect(promise).rejects.toMatchObject({ providerErrorType: 'content_moderation' });
    });

    it.each([403, 429, 503])(
      'HTTP %i carrying a failed envelope maps by error.code, not by status',
      async (status) => {
        // A 403 with a plain body means "our key was rejected"; a 403 with
        // a job envelope means "the job failed". Same status, two meanings.
        const fetchFn = vi.fn(async () =>
          jsonResponse(status, failedEnvelope('content_moderation')),
        ) as typeof fetch;
        const provider = new PikaQueueProvider({ fetchFn });

        const promise = provider.submit({ apiKey: 'k', model: MODEL, input: {} });
        await expect(promise).rejects.toBeInstanceOf(ProviderContentError);
        await expect(promise).rejects.not.toBeInstanceOf(ProviderAuthError);
        await expect(promise).rejects.toMatchObject({ statusCode: 422 });
      },
    );

    it('403 with a PLAIN body is ProviderAuthError — the status-based contrast case', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(403, { message: 'invalid api key' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(ProviderAuthError);
    });

    it('attaches the whole envelope as `cause` for local debugging', async () => {
      const envelope = failedEnvelope('provider_error');
      const fetchFn = vi.fn(async () => jsonResponse(200, envelope)) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      try {
        await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
        expect.unreachable('submit must throw on a failed envelope');
      } catch (err) {
        expect((err as Error).cause).toMatchObject({ id: JOB_ID, status: 'failed' });
      }
    });

    it('a failed envelope with NO error block still throws (code defaults to "unknown")', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'failed' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const promise = provider.submit({ apiKey: 'k', model: MODEL, input: {} });
      await expect(promise).rejects.toBeInstanceOf(ProviderError);
      await expect(promise).rejects.toMatchObject({ providerErrorType: 'unknown' });
    });
  });

  describe('mapJobFailure: error.code → AppError', () => {
    const CASES = [
      {
        code: 'content_moderation',
        errorClass: ProviderContentError,
        name: 'ProviderContentError',
      },
      {
        code: 'insufficient_balance',
        errorClass: ProviderAccountError,
        name: 'ProviderAccountError',
      },
      {
        code: 'membership_required',
        errorClass: ProviderAccountError,
        name: 'ProviderAccountError',
      },
      {
        code: 'cycle_limit_exceeded',
        errorClass: ProviderAccountError,
        name: 'ProviderAccountError',
      },
      {
        code: 'admission_suspended',
        errorClass: ProviderAccountError,
        name: 'ProviderAccountError',
      },
      { code: 'rate_limited', errorClass: ProviderRateLimitError, name: 'ProviderRateLimitError' },
      { code: 'invalid_input', errorClass: ValidationError, name: 'ValidationError' },
      { code: 'provider_timeout', errorClass: TimeoutError, name: 'TimeoutError' },
      { code: 'timed_out', errorClass: TimeoutError, name: 'TimeoutError' },
      {
        code: 'provider_unavailable',
        errorClass: ProviderUnavailableError,
        name: 'ProviderUnavailableError',
      },
      { code: 'provider_error', errorClass: ProviderError, name: 'ProviderError' },
      { code: 'internal', errorClass: ProviderError, name: 'ProviderError' },
      // Forward-compat: a code Pika adds after this file was written must
      // still reach analytics as a ProviderError with its raw code intact.
      { code: 'quantum_flux_desync', errorClass: ProviderError, name: 'ProviderError' },
    ];

    it.each(CASES)('$code → $name, providerErrorType carries the raw code', async (testCase) => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, failedEnvelope(testCase.code)),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });

      try {
        await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
        expect.unreachable(`submit must throw for error.code=${testCase.code}`);
      } catch (err) {
        expect(err).toBeInstanceOf(testCase.errorClass);
        expect((err as ProviderError).providerErrorType).toBe(testCase.code);
      }
    });

    it.each(CASES)(
      '$code: the thrown message does NOT echo the provider error.message',
      async (testCase) => {
        // CLAUDE.md §6.3 — AppError messages reach logs and Sentry, and
        // Pika's diagnostic text can contain the prompt.
        const fetchFn = vi.fn(async () =>
          jsonResponse(200, failedEnvelope(testCase.code)),
        ) as typeof fetch;
        const provider = new PikaQueueProvider({ fetchFn });

        try {
          await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
          expect.unreachable(`submit must throw for error.code=${testCase.code}`);
        } catch (err) {
          expect((err as Error).message).not.toContain(LEAKY_MESSAGE);
          // The code itself IS safe and must stay — dashboards branch on it.
          expect((err as Error).message).toContain(testCase.code);
        }
      },
    );
  });

  describe('plain {"message"} errors map by HTTP status', () => {
    const PLAIN_CASES = [
      { status: 400, errorClass: ValidationError, name: 'ValidationError' },
      { status: 401, errorClass: ProviderAuthError, name: 'ProviderAuthError' },
      { status: 403, errorClass: ProviderAuthError, name: 'ProviderAuthError' },
      { status: 404, errorClass: NotFoundError, name: 'NotFoundError' },
      { status: 409, errorClass: ValidationError, name: 'ValidationError' },
      { status: 422, errorClass: ValidationError, name: 'ValidationError' },
      { status: 429, errorClass: ProviderRateLimitError, name: 'ProviderRateLimitError' },
      { status: 500, errorClass: ProviderUnavailableError, name: 'ProviderUnavailableError' },
      { status: 502, errorClass: ProviderUnavailableError, name: 'ProviderUnavailableError' },
      { status: 503, errorClass: ProviderUnavailableError, name: 'ProviderUnavailableError' },
    ];

    it.each(PLAIN_CASES)('$status → $name', async (testCase) => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(testCase.status, { message: 'structural failure' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(testCase.errorClass);
    });

    it('418 (undocumented) → ProviderError catch-all', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(418, { message: 'teapot' })) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('preserves the raw body as `cause`', async () => {
      const body = { message: 'webhook_url host is not allowed by policy' };
      const fetchFn = vi.fn(async () => jsonResponse(400, body)) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      try {
        await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
        expect.unreachable('submit must throw on 400');
      } catch (err) {
        expect((err as Error).cause).toEqual(body);
      }
    });

    it('a non-JSON error body still maps by status (body becomes null)', async () => {
      const fetchFn = vi.fn(
        async () => new Response('<html>502 Bad Gateway</html>', { status: 502 }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
    });

    it('names the model on a 404 so a client typo reads as a routing miss', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(404, { message: 'not found' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      try {
        await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
        expect.unreachable('submit must throw on 404');
      } catch (err) {
        expect((err as Error).message).toContain(MODEL);
      }
    });

    it('echoes the structural message on 400 (webhook policy — no prompt text there)', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(400, { message: 'webhook_url host not allowed' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      try {
        await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
        expect.unreachable('submit must throw on 400');
      } catch (err) {
        expect((err as Error).message).toContain('webhook_url host not allowed');
      }
    });

    it.each([400, 409])(
      '%i with a body that is NOT {message} still maps to ValidationError, no detail appended',
      async (status) => {
        const fetchFn = vi.fn(async () => jsonResponse(status, { detail: 42 })) as typeof fetch;
        const provider = new PikaQueueProvider({ fetchFn });
        try {
          await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
          expect.unreachable(`submit must throw on ${status}`);
        } catch (err) {
          expect(err).toBeInstanceOf(ValidationError);
          expect((err as Error).message).toBe(`pika submit returned ${status}`);
        }
      },
    );
  });

  describe('no retries (CLAUDE.md §10.4 — a retried submit is a second paid job)', () => {
    it.each([500, 502, 503, 504])('does NOT retry on %i — exactly one fetch', async (status) => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(status, { message: 'upstream busy' }),
      ) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(metrics.inc).not.toHaveBeenCalled();
    });

    it('does NOT retry a retryable NETWORK error either', async () => {
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ECONNREFUSED' };
      const fetchFn = vi.fn(async () => {
        throw networkErr;
      }) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn, retryAttempts: 3 });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
  });

  describe('network / timeout', () => {
    it('network error (ECONNREFUSED) → ProviderError with cause preserved', async () => {
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ECONNREFUSED' };
      const fetchFn = vi.fn(async () => {
        throw networkErr;
      }) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });

      const promise = provider.submit({ apiKey: 'k', model: MODEL, input: {} });
      await expect(promise).rejects.toBeInstanceOf(ProviderError);
      try {
        await promise;
      } catch (err) {
        expect((err as Error).cause).toBe(networkErr);
      }
    });

    it('AbortSignal.timeout firing (TimeoutError) → TimeoutError', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      }) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn, timeoutMs: 100 });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(TimeoutError);
    });

    it('AbortError (caller aborted) → TimeoutError', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('aborted by caller');
        err.name = 'AbortError';
        throw err;
      }) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(TimeoutError);
    });

    it('completes promptly with no external signal — the passed signal is not pre-aborted', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'queued' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn, timeoutMs: 30_000 });
      await provider.submit({ apiKey: 'k', model: MODEL, input: {} });
      const init = fetchCalls(fetchFn)[0]?.[1] as RequestInit;
      expect((init.signal as AbortSignal).aborted).toBe(false);
    });

    it('combines an external signal with the timeout — aborting the caller aborts the fetch', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'queued' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn, timeoutMs: 30_000 });
      const controller = new AbortController();

      await provider.submit({ apiKey: 'k', model: MODEL, input: {}, signal: controller.signal });
      const passed = (fetchCalls(fetchFn)[0]?.[1] as RequestInit).signal as AbortSignal;
      expect(passed.aborted).toBe(false);

      controller.abort();
      expect(passed.aborted).toBe(true);
    });
  });

  describe('response validation', () => {
    it('HTTP 200 with a non-envelope body → ProviderError', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(200, { job: JOB_ID })) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('HTTP 200 with an unknown status enum value → ProviderError', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'IN_QUEUE' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('HTTP 200 with a non-JSON body → ProviderError', async () => {
      const fetchFn = vi.fn(async () => new Response('not json', { status: 200 })) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.submit({ apiKey: 'k', model: MODEL, input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });
  });

  it('logs a bounded structured payload on success — no body, no key', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { id: JOB_ID, status: 'queued' }),
    ) as typeof fetch;
    const logger = makeLogger();
    const provider = new PikaQueueProvider({ fetchFn, logger });
    await provider.submit({ apiKey: 'super-secret', model: MODEL, input: { prompt: 'a cat' } });

    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'pika', operation: 'submit', requestId: JOB_ID }),
      expect.any(String),
    );
    for (const [payload] of logger.debug.mock.calls) {
      expect(payload).not.toHaveProperty('input');
      expect(payload).not.toHaveProperty('body');
      expect(payload).not.toHaveProperty('apiKey');
    }
  });
});

describe('PikaQueueProvider.pollStatus', () => {
  it('happy path: GETs statusUrl with X-API-Key', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { id: JOB_ID, status: 'queued' }),
    ) as typeof fetch;
    const provider = new PikaQueueProvider({ fetchFn });

    const result = await provider.pollStatus({ apiKey: 'pika-secret-key', statusUrl: STATUS_URL });
    expect(result).toEqual({ status: 'queued', metrics: { inferenceTimeSec: undefined } });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchCalls(fetchFn)[0] ?? [];
    expect(url).toBe(STATUS_URL);
    expect((init as RequestInit).method).toBe('GET');
    expect(headersOf(fetchFn)['X-API-Key']).toBe('pika-secret-key');
    expect(headersOf(fetchFn).Authorization).toBeUndefined();
  });

  describe('status mapping (pika vocabulary → provider-agnostic)', () => {
    it.each([
      ['queued', 'queued'],
      ['running', 'in_progress'],
      ['completed', 'completed'],
      ['failed', 'failed'],
    ] as const)('%s → %s', async (pikaStatus, expected) => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: pikaStatus }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.status).toBe(expected);
    });
  });

  describe('runtime_s → metrics.inferenceTimeSec (Decimal-normalised)', () => {
    it('expands a value that Number.toString would render in scientific notation', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'completed', runtime_s: 0.0000001 }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });

      // Guard the premise: plain Number stringification WOULD be "1e-7".
      expect(String(0.0000001)).toBe('1e-7');
      expect(result.metrics.inferenceTimeSec).toBe('0.0000001');
    });

    it('preserves full precision on a realistic runtime', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'completed', runtime_s: 12.345678901234 }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.metrics.inferenceTimeSec).toBe('12.345678901234');
    });

    it('keeps an exact zero as "0", not undefined', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'completed', runtime_s: 0 }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.metrics.inferenceTimeSec).toBe('0');
    });

    it.each([
      ['omitted', { id: JOB_ID, status: 'completed' }],
      ['null', { id: JOB_ID, status: 'completed', runtime_s: null }],
    ])('returns undefined when runtime_s is %s', async (_label, body) => {
      const fetchFn = vi.fn(async () => jsonResponse(200, body)) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.metrics.inferenceTimeSec).toBeUndefined();
    });
  });

  describe('failure detail', () => {
    it('surfaces failure code + message on a failed job', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, failedEnvelope('content_moderation')),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });

      expect(result.status).toBe('failed');
      expect(result.failure).toEqual({ code: 'content_moderation', message: LEAKY_MESSAGE });
    });

    it('does NOT surface a stale `error` on a COMPLETED job', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, {
          id: JOB_ID,
          status: 'completed',
          error: { code: 'content_moderation', message: LEAKY_MESSAGE },
        }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });

      expect(result.status).toBe('completed');
      expect(result.failure).toBeUndefined();
      expect(Object.hasOwn(result, 'failure')).toBe(false);
    });

    it('omits failure on a failed job that carries no error block', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'failed' }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.status).toBe('failed');
      expect(result.failure).toBeUndefined();
    });

    it('a failed poll RESOLVES (it does not throw) — the caller records the terminal state', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, failedEnvelope('invalid_input')),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).resolves.toMatchObject({ status: 'failed' });
    });
  });

  describe('billing → charge', () => {
    it('settled carries microUsd', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, {
          id: JOB_ID,
          status: 'completed',
          billing: { state: 'settled', charge_micro_usd: 42_500 },
        }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.charge).toEqual({ state: 'settled', microUsd: 42_500 });
    });

    it('settled charge_micro_usd: 0 is PRESERVED as a real value, not dropped', async () => {
      // A failed job collects nothing, and a $0 quote reads 0. Treating 0
      // as "missing" would silently hide a real, durable, zero charge.
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, {
          id: JOB_ID,
          status: 'failed',
          billing: { state: 'settled', charge_micro_usd: 0 },
        }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });

      expect(result.charge).toBeDefined();
      expect(result.charge?.state).toBe('settled');
      expect(result.charge?.microUsd).toBe(0);
      expect(result.charge && 'microUsd' in result.charge).toBe(true);
    });

    it.each(['pending', 'unavailable'] as const)(
      '%s carries state with NO microUsd',
      async (state) => {
        const fetchFn = vi.fn(async () =>
          jsonResponse(200, { id: JOB_ID, status: 'completed', billing: { state } }),
        ) as typeof fetch;
        const provider = new PikaQueueProvider({ fetchFn });
        const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });

        expect(result.charge).toEqual({ state });
        expect(result.charge && 'microUsd' in result.charge).toBe(false);
      },
    );

    it.each([
      ['omitted', { id: JOB_ID, status: 'running' }],
      ['null', { id: JOB_ID, status: 'running', billing: null }],
    ])('charge is undefined when billing is %s', async (_label, body) => {
      const fetchFn = vi.fn(async () => jsonResponse(200, body)) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });

      expect(result.charge).toBeUndefined();
      expect(Object.hasOwn(result, 'charge')).toBe(false);
    });
  });

  describe('error mapping', () => {
    it.each([
      { status: 401, errorClass: ProviderAuthError, name: 'ProviderAuthError' },
      { status: 404, errorClass: NotFoundError, name: 'NotFoundError' },
      { status: 429, errorClass: ProviderRateLimitError, name: 'ProviderRateLimitError' },
    ])('$status → $name, single attempt, no retry metric', async (testCase) => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(testCase.status, { message: 'nope' }),
      ) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(testCase.errorClass);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(metrics.inc).not.toHaveBeenCalled();
    });

    it('HTTP 200 with a non-envelope body → ProviderError', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(200, { status: 'running' })) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('HTTP 200 with a non-JSON body → ProviderError', async () => {
      const fetchFn = vi.fn(async () => new Response('<html/>', { status: 200 })) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('non-retryable TimeoutError — single attempt, no metric', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        throw err;
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({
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

  describe('retry behavior (pollStatus is idempotent)', () => {
    it('5xx then 200: two attempts, one retry metric, no exhaustion', async () => {
      let calls = 0;
      const fetchFn = vi.fn(async () => {
        calls++;
        return calls === 1
          ? jsonResponse(503, { message: 'busy' })
          : jsonResponse(200, { id: JOB_ID, status: 'running' });
      }) as typeof fetch;
      const metrics = makeMetrics();
      const logger = makeLogger();
      const provider = new PikaQueueProvider({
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

      const attempts = metrics.inc.mock.calls.filter(
        ([n]: [string]) => n === 'provider_retry_attempt_total',
      );
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.[1]).toEqual({ provider: 'pika', operation: 'pollStatus' });
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_exhausted_total'),
      ).toHaveLength(0);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('5xx × N (exhausted) → ProviderUnavailableError + retry_exhausted × 1', async () => {
      const ATTEMPTS = 3;
      const fetchFn = vi.fn(async () => jsonResponse(502, { message: 'bad gw' })) as typeof fetch;
      const metrics = makeMetrics();
      const logger = makeLogger();
      const provider = new PikaQueueProvider({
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

      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_attempt_total'),
      ).toHaveLength(ATTEMPTS - 1);
      const exhausted = metrics.inc.mock.calls.filter(
        ([n]: [string]) => n === 'provider_retry_exhausted_total',
      );
      expect(exhausted).toHaveLength(1);
      expect(exhausted[0]?.[1]).toEqual({ provider: 'pika', operation: 'pollStatus' });
      expect(logger.warn).toHaveBeenCalledTimes(ATTEMPTS - 1);
      expect(logger.error).toHaveBeenCalledTimes(1);
    });

    it('network error (ECONNRESET) retried then succeeds', async () => {
      let calls = 0;
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ECONNRESET' };
      const fetchFn = vi.fn(async () => {
        calls++;
        if (calls === 1) throw networkErr;
        return jsonResponse(200, { id: JOB_ID, status: 'completed', runtime_s: 1.5 });
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      const result = await provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL });
      expect(result.status).toBe('completed');
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_attempt_total'),
      ).toHaveLength(1);
    });

    it('network error exhausted → ProviderError + retry_exhausted × 1', async () => {
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ECONNREFUSED' };
      const fetchFn = vi.fn(async () => {
        throw networkErr;
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(fetchFn).toHaveBeenCalledTimes(3);
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_exhausted_total'),
      ).toHaveLength(1);
    });

    it('does NOT retry a 4xx', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(422, { message: 'bad' })) as typeof fetch;
      const provider = new PikaQueueProvider({
        fetchFn,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: STATUS_URL }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });
  });

  describe('logging', () => {
    it('logs billingState when a charge is present', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, {
          id: JOB_ID,
          status: 'completed',
          billing: { state: 'settled', charge_micro_usd: 100 },
        }),
      ) as typeof fetch;
      const logger = makeLogger();
      const provider = new PikaQueueProvider({ fetchFn, logger });
      await provider.pollStatus({ apiKey: 'super-secret', statusUrl: STATUS_URL });

      expect(logger.debug).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'pika',
          operation: 'pollStatus',
          status: 'completed',
          billingState: 'settled',
        }),
        expect.any(String),
      );
    });

    it('logs billingState undefined when the job carries no billing block', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { id: JOB_ID, status: 'running' }),
      ) as typeof fetch;
      const logger = makeLogger();
      const provider = new PikaQueueProvider({ fetchFn, logger });
      await provider.pollStatus({ apiKey: 'super-secret', statusUrl: STATUS_URL });

      const [payload] = logger.debug.mock.calls[0] ?? [];
      expect((payload as Record<string, unknown>).billingState).toBeUndefined();
      // Never the key, never the body (CLAUDE.md §6.3).
      expect(payload).not.toHaveProperty('apiKey');
      expect(payload).not.toHaveProperty('output');
    });
  });

  describe('assertSameOrigin on statusUrl', () => {
    it.each([
      'https://evil.example/v1/media/jobs/abc',
      'https://api.dev.pika.art.evil.example/v1/media/jobs/abc',
      'http://api.dev.pika.art/v1/media/jobs/abc',
      'https://api.dev.pika.art:8443/v1/media/jobs/abc',
    ])('rejects a statusUrl on a different origin: %s', async (url) => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(provider.pollStatus({ apiKey: 'k', statusUrl: url })).rejects.toBeInstanceOf(
        ProviderError,
      );
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects a malformed statusUrl with ValidationError', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: 'not a url' }),
      ).rejects.toBeInstanceOf(ValidationError);
      expect(fetchFn).not.toHaveBeenCalled();
    });
  });
});

describe('PikaQueueProvider.fetchResult', () => {
  it('happy path: GETs responseUrl with X-API-Key and passes the body through raw', async () => {
    const pikaOutput = {
      assets: [{ url: 'https://cdn.pika.art/x.png', width: 1024, height: 1024 }],
      seed: 12345,
      nested: { anything: [1, 'two', null] },
    };
    const fetchFn = vi.fn(async () => jsonResponse(200, pikaOutput)) as typeof fetch;
    const provider = new PikaQueueProvider({ fetchFn });

    const result = await provider.fetchResult({
      apiKey: 'pika-secret-key',
      responseUrl: RESPONSE_URL,
    });

    expect(result).toEqual({ output: pikaOutput });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchCalls(fetchFn)[0] ?? [];
    expect(url).toBe(RESPONSE_URL);
    expect((init as RequestInit).method).toBe('GET');
    expect(headersOf(fetchFn)['X-API-Key']).toBe('pika-secret-key');
    expect(headersOf(fetchFn).Authorization).toBeUndefined();
  });

  it('passes through non-object outputs (arrays, primitives) without coercion', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, [1, 2, 3])) as typeof fetch;
    const provider = new PikaQueueProvider({ fetchFn });
    const result = await provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL });
    expect(result.output).toEqual([1, 2, 3]);
  });

  describe('non-ok body carrying a job envelope', () => {
    it('error.code=content_moderation → ProviderContentError (empty-result spend accounting)', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(422, failedEnvelope('content_moderation')),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });

      const promise = provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL });
      await expect(promise).rejects.toBeInstanceOf(ProviderContentError);
      // Without the envelope branch a 422 would map to ValidationError.
      await expect(promise).rejects.not.toBeInstanceOf(ValidationError);
      await expect(promise).rejects.toMatchObject({
        statusCode: 422,
        providerErrorType: 'content_moderation',
      });
    });

    it('does not echo the provider error.message into the thrown message', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(422, failedEnvelope('content_moderation')),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      try {
        await provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL });
        expect.unreachable('fetchResult must throw for a moderated job');
      } catch (err) {
        expect((err as Error).message).not.toContain(LEAKY_MESSAGE);
        expect((err as Error).message).toContain('fetchResult');
      }
    });

    it.each([
      { code: 'insufficient_balance', errorClass: ProviderAccountError, name: 'account' },
      { code: 'invalid_input', errorClass: ValidationError, name: 'validation' },
      { code: 'timed_out', errorClass: TimeoutError, name: 'timeout' },
    ])('error.code=$code maps through mapJobFailure ($name)', async (testCase) => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(409, failedEnvelope(testCase.code)),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(testCase.errorClass);
    });
  });

  describe('non-ok plain bodies map by HTTP status', () => {
    it.each([
      { status: 401, errorClass: ProviderAuthError, name: 'ProviderAuthError' },
      { status: 404, errorClass: NotFoundError, name: 'NotFoundError' },
      { status: 422, errorClass: ValidationError, name: 'ValidationError' },
      { status: 429, errorClass: ProviderRateLimitError, name: 'ProviderRateLimitError' },
    ])('$status → $name, single attempt', async (testCase) => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(testCase.status, { message: 'nope' }),
      ) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({ fetchFn, metrics });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(testCase.errorClass);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(metrics.inc).not.toHaveBeenCalled();
    });

    it('HTTP 200 with a non-JSON body → ProviderError, not a crash', async () => {
      const fetchFn = vi.fn(
        async () =>
          new Response('<html>plain</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      ) as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
    });
  });

  describe('retry behavior (fetchResult is idempotent)', () => {
    it('5xx then 200: two attempts, retry metric scoped to fetchResult', async () => {
      let calls = 0;
      const fetchFn = vi.fn(async () => {
        calls++;
        return calls === 1 ? jsonResponse(503, {}) : jsonResponse(200, { ok: true });
      }) as typeof fetch;
      const metrics = makeMetrics();
      const logger = makeLogger();
      const provider = new PikaQueueProvider({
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

      const attempts = metrics.inc.mock.calls.filter(
        ([n]: [string]) => n === 'provider_retry_attempt_total',
      );
      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.[1]).toEqual({ provider: 'pika', operation: 'fetchResult' });
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('5xx × N (exhausted) → ProviderUnavailableError + retry_exhausted scoped to fetchResult', async () => {
      const ATTEMPTS = 3;
      const fetchFn = vi.fn(async () => jsonResponse(500, { message: 'boom' })) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: ATTEMPTS,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(ProviderUnavailableError);
      expect(fetchFn).toHaveBeenCalledTimes(ATTEMPTS);
      const exhausted = metrics.inc.mock.calls.filter(
        ([n]: [string]) => n === 'provider_retry_exhausted_total',
      );
      expect(exhausted).toHaveLength(1);
      expect(exhausted[0]?.[1]).toEqual({ provider: 'pika', operation: 'fetchResult' });
    });

    it('network error exhausted → ProviderError + retry_exhausted × 1', async () => {
      const networkErr = new TypeError('fetch failed');
      (networkErr as TypeError & { cause: { code: string } }).cause = { code: 'ETIMEDOUT' };
      const fetchFn = vi.fn(async () => {
        throw networkErr;
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });

      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL }),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(fetchFn).toHaveBeenCalledTimes(3);
      expect(
        metrics.inc.mock.calls.filter(([n]: [string]) => n === 'provider_retry_exhausted_total'),
      ).toHaveLength(1);
    });

    it('non-retryable AbortError — single attempt, no metric', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('aborted');
        err.name = 'AbortError';
        throw err;
      }) as typeof fetch;
      const metrics = makeMetrics();
      const provider = new PikaQueueProvider({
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

  describe('assertSameOrigin on responseUrl', () => {
    it('rejects a responseUrl on a different origin without sending the API key', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({
          apiKey: 'k',
          responseUrl: 'https://api.dev.pika.art.evil.example/v1/media/jobs/abc/content',
        }),
      ).rejects.toBeInstanceOf(ProviderError);
      expect(fetchFn).not.toHaveBeenCalled();
    });

    it('rejects a malformed responseUrl with ValidationError', async () => {
      const fetchFn = vi.fn() as typeof fetch;
      const provider = new PikaQueueProvider({ fetchFn });
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: 'not a url' }),
      ).rejects.toBeInstanceOf(ValidationError);
    });
  });

  it('logs structured metadata on success — never the output body', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, { secret: 'do-not-log' })) as typeof fetch;
    const logger = makeLogger();
    const provider = new PikaQueueProvider({ fetchFn, logger });
    await provider.fetchResult({ apiKey: 'k', responseUrl: RESPONSE_URL });

    expect(logger.debug).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'pika', operation: 'fetchResult' }),
      expect.any(String),
    );
    for (const [payload] of logger.debug.mock.calls) {
      expect(payload).not.toHaveProperty('output');
      expect(payload).not.toHaveProperty('body');
    }
  });
});

describe('PikaQueueProvider — pre-creation validation detail pass-through', () => {
  /**
   * Pika's PRE-creation validation messages (the `{"message": …}` bodies
   * behind 400/409/422) are structural: a field name plus a constraint.
   * Verified against the live API on 2026-09-01 — even an over-long
   * PROMPT is reported by length, never by content:
   *
   *   {"message":"prompt: String should have at most 4000 characters"}
   *
   * Forwarding them is what lets a client of a 117-endpoint strict-schema
   * API tell a missing field from a bad enum from a typo'd key. This is
   * the opposite decision from `error.message` on a durable FAILED job,
   * which IS model-generated and is never forwarded.
   */
  const REAL_MESSAGES = [
    'duration: Input should be less than or equal to 20',
    'prompt: Field required',
    'nope: Extra inputs are not permitted',
    'duration: Input should be a valid number, unable to parse string as a number',
    'prompt: String should have at most 4000 characters',
  ];

  it.each(REAL_MESSAGES)('forwards the 422 detail %j to the caller', async (message) => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(422, { message }));
    const provider = new PikaQueueProvider({ baseUrl: BASE_URL, fetchFn });

    await expect(
      provider.submit({ apiKey: 'k', model: MODEL, input: { prompt: 'x' } }),
    ).rejects.toThrow(new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  });

  it('still names the model alongside the forwarded detail', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(jsonResponse(422, { message: 'prompt: Field required' }));
    const provider = new PikaQueueProvider({ baseUrl: BASE_URL, fetchFn });

    await expect(provider.submit({ apiKey: 'k', model: MODEL, input: {} })).rejects.toThrow(
      new RegExp(MODEL.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
    );
  });

  it('caps an over-long detail so a changed provider format cannot stream a prompt into logs', async () => {
    // Defence in depth: this string reaches BOTH the client and our logs
    // (the error plugin logs `error.message` at warn for 4xx). If Pika
    // ever starts echoing values, the cap bounds the exposure.
    const huge = `LEAK-${'x'.repeat(5_000)}`;
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(422, { message: huge }));
    const provider = new PikaQueueProvider({ baseUrl: BASE_URL, fetchFn });

    const err = await provider.submit({ apiKey: 'k', model: MODEL, input: {} }).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err).toBeInstanceOf(ValidationError);
    // 200-char cap + the ellipsis, plus our own prefix — nowhere near 5000.
    expect(err?.message.length).toBeLessThan(400);
    expect(err?.message).toContain('…');
    expect(err?.message).not.toContain('x'.repeat(300));
  });

  it('collapses newlines and tabs in provider detail (single-line log records)', async () => {
    const fetchFn = vi
      .fn()
      .mockResolvedValue(jsonResponse(422, { message: 'prompt:\n\tField\n  required' }));
    const provider = new PikaQueueProvider({ baseUrl: BASE_URL, fetchFn });

    const err = await provider.submit({ apiKey: 'k', model: MODEL, input: {} }).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err?.message).toContain('prompt: Field required');
    expect(err?.message).not.toMatch(/[\n\t]/);
  });

  it('a durable FAILED job still has its model-generated message withheld', async () => {
    // The contrast that makes the pass-through decision safe: pre-creation
    // detail is forwarded, model-generated `error.message` is not.
    const fetchFn = vi.fn().mockResolvedValue(
      jsonResponse(200, {
        id: JOB_ID,
        status: 'failed',
        error: { code: 'content_moderation', message: LEAKY_MESSAGE },
      }),
    );
    const provider = new PikaQueueProvider({ baseUrl: BASE_URL, fetchFn });

    const err = await provider.submit({ apiKey: 'k', model: MODEL, input: { prompt: 'x' } }).then(
      () => null,
      (e: unknown) => e as Error,
    );

    expect(err).toBeInstanceOf(ProviderContentError);
    expect(err?.message).not.toContain(LEAKY_MESSAGE);
    expect(err?.message).toContain('content_moderation');
  });

  it('a non-{message} body at 422 degrades to the generic text, not a crash', async () => {
    const fetchFn = vi.fn().mockResolvedValue(jsonResponse(422, { detail: [{ x: 1 }] }));
    const provider = new PikaQueueProvider({ baseUrl: BASE_URL, fetchFn });

    await expect(provider.submit({ apiKey: 'k', model: MODEL, input: {} })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });
});
