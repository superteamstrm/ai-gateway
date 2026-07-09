import {
  NotFoundError,
  ProviderAuthError,
  ProviderError,
  ProviderRateLimitError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import { GeminiChatProvider } from './gemini-chat-provider.js';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const BASE = 'https://generativelanguage.googleapis.com';

describe('GeminiChatProvider constructor', () => {
  it('defaults baseUrl and accepts no options', () => {
    expect(new GeminiChatProvider()).toBeInstanceOf(GeminiChatProvider);
  });

  it.each(['', 'not-a-url', '://malformed', 'http://'])('rejects invalid baseUrl: %s', (bad) => {
    expect(() => new GeminiChatProvider({ baseUrl: bad })).toThrow(ValidationError);
  });

  it.each([0, -1, Number.NaN, 1.5])('rejects timeoutMs=%s', (bad) => {
    expect(() => new GeminiChatProvider({ timeoutMs: bad })).toThrow(ValidationError);
  });
});

describe('GeminiChatProvider.complete', () => {
  it('POSTs to the generateContent URL with x-goog-api-key and the body verbatim', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        candidates: [{ content: { parts: [{ text: 'hi' }] } }],
        usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 34 },
      }),
    );
    const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });

    const input = { contents: [{ role: 'user', parts: [{ text: 'hello' }] }] };
    const result = await provider.complete({
      apiKey: 'secret-key',
      model: 'gemini-3-flash',
      input,
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${BASE}/v1beta/models/gemini-3-flash:generateContent`);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['x-goog-api-key']).toBe('secret-key');
    // No Authorization header — Gemini uses x-goog-api-key.
    expect((init.headers as Record<string, string>).Authorization).toBeUndefined();
    expect(init.body).toBe(JSON.stringify(input));

    // Raw pass-through output + parsed usage.
    expect(result.usage).toEqual({ inputTokens: 12, outputTokens: 34 });
    expect((result.output as { candidates: unknown }).candidates).toBeDefined();
  });

  it('folds thoughtsTokenCount into outputTokens (thinking billed at output rate)', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse({
        usageMetadata: {
          promptTokenCount: 100,
          candidatesTokenCount: 50,
          thoughtsTokenCount: 200,
        },
      }),
    );
    const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await provider.complete({ apiKey: 'k', model: 'gemini-3-pro', input: {} });
    expect(result.usage).toEqual({ inputTokens: 100, outputTokens: 250 });
  });

  it('reports 0/0 usage (and still returns output) when usageMetadata is absent', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ candidates: [] }));
    const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    const result = await provider.complete({ apiKey: 'k', model: 'gemini-3-flash', input: {} });
    expect(result.usage).toEqual({ inputTokens: 0, outputTokens: 0 });
    expect(result.output).toEqual({ candidates: [] });
  });

  it('encodes model path segments', async () => {
    const fetchFn = vi.fn(async () => jsonResponse({ usageMetadata: {} }));
    const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    await provider.complete({ apiKey: 'k', model: 'tuned models/my model', input: {} });
    const [url] = fetchFn.mock.calls[0] as [string];
    expect(url).toBe(`${BASE}/v1beta/models/tuned%20models/my%20model:generateContent`);
  });

  it.each(['', 'a/../b'])('rejects bad model %s with ValidationError', async (model) => {
    const fetchFn = vi.fn(async () => jsonResponse({}));
    const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
    await expect(provider.complete({ apiKey: 'k', model, input: {} })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(fetchFn).not.toHaveBeenCalled();
  });

  describe('error mapping', () => {
    it.each([
      [401, ProviderAuthError],
      [403, ProviderAuthError],
      [404, NotFoundError],
      [429, ProviderRateLimitError],
      [400, ValidationError],
      [500, ProviderUnavailableError],
      [503, ProviderUnavailableError],
      [418, ProviderError],
    ])('maps HTTP %s to the right AppError', async (status, ErrClass) => {
      const fetchFn = vi.fn(async () =>
        jsonResponse({ error: { code: status, message: 'boom', status: 'X' } }, status),
      );
      const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
      await expect(
        provider.complete({ apiKey: 'k', model: 'gemini-3-flash', input: {} }),
      ).rejects.toBeInstanceOf(ErrClass);
      // Non-idempotent: NO retry, even on 5xx.
      expect(fetchFn).toHaveBeenCalledTimes(1);
    });

    it('maps a generic network throw to ProviderError', async () => {
      const fetchFn = vi.fn(async () => {
        throw new Error('socket hang up');
      });
      const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
      await expect(
        provider.complete({ apiKey: 'k', model: 'gemini-3-flash', input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('maps an AbortError/timeout to TimeoutError', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('aborted');
        err.name = 'TimeoutError';
        throw err;
      });
      const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
      await expect(
        provider.complete({ apiKey: 'k', model: 'gemini-3-flash', input: {} }),
      ).rejects.toBeInstanceOf(TimeoutError);
    });

    it('maps non-JSON 200 body to ProviderError', async () => {
      const fetchFn = vi.fn(
        async () =>
          new Response('not json', { status: 200, headers: { 'content-type': 'text/plain' } }),
      );
      const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
      await expect(
        provider.complete({ apiKey: 'k', model: 'gemini-3-flash', input: {} }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('carries Gemini error.status as providerErrorType (RESOURCE_EXHAUSTED = no balance)', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(
          { error: { code: 429, message: 'quota exceeded', status: 'RESOURCE_EXHAUSTED' } },
          429,
        ),
      );
      const provider = new GeminiChatProvider({ fetchFn: fetchFn as unknown as typeof fetch });
      await expect(
        provider.complete({ apiKey: 'k', model: 'gemini-3-flash', input: {} }),
      ).rejects.toMatchObject({
        code: 'PROVIDER_RATE_LIMIT',
        providerErrorType: 'RESOURCE_EXHAUSTED',
      });
    });
  });
});
