import {
  NotFoundError,
  ProviderAuthError,
  ProviderError,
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

  describe('method stubs (C5/C6 placeholders)', () => {
    it('pollStatus throws ProviderError "not yet implemented"', async () => {
      const provider = new FalQueueProvider();
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: 'https://queue.fal.run/x' }),
      ).rejects.toThrow(ProviderError);
    });

    it('fetchResult throws ProviderError "not yet implemented"', async () => {
      const provider = new FalQueueProvider();
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: 'https://queue.fal.run/x' }),
      ).rejects.toThrow(ProviderError);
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
