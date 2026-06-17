import {
  ProviderAuthError,
  ProviderError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import { FalAccountProvider } from './fal-account-provider.js';

const BASE_URL = 'https://api.fal.ai';
const ENDPOINT = `${BASE_URL}/v1/models/billing-events`;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    request_id: 'req-1',
    endpoint_id: 'fal-ai/flux/dev',
    timestamp: '2026-06-01T10:00:00.000Z',
    output_units: 1,
    unit_price: 0.025,
    percent_discount: 0,
    cost_estimate_nano_usd: 1_500_000_000,
    ...overrides,
  };
}

const WINDOW = { start: '2026-06-01T00:00:00.000Z', end: '2026-06-01T12:00:00.000Z' };

describe('FalAccountProvider constructor', () => {
  it('rejects an empty adminApiKey', () => {
    expect(() => new FalAccountProvider({ adminApiKey: '' })).toThrow(ValidationError);
  });

  it.each(['', 'not-a-url', '://malformed', 'just text'])('rejects invalid baseUrl: %s', (bad) => {
    expect(() => new FalAccountProvider({ adminApiKey: 'k', baseUrl: bad })).toThrow(
      ValidationError,
    );
  });

  it('accepts a custom baseUrl and strips the trailing slash', () => {
    expect(
      () => new FalAccountProvider({ adminApiKey: 'k', baseUrl: 'https://api.fal.ai/' }),
    ).not.toThrow();
  });
});

describe('FalAccountProvider.fetchBillingEvents request id bounds', () => {
  const provider = new FalAccountProvider({
    adminApiKey: 'k',
    fetchFn: (() => Promise.resolve(jsonResponse(200, { billing_events: [] }))) as typeof fetch,
  });

  it('rejects an empty id list', async () => {
    await expect(provider.fetchBillingEvents({ requestIds: [], ...WINDOW })).rejects.toBeInstanceOf(
      ValidationError,
    );
  });

  it('rejects more than 50 ids', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => `req-${i}`);
    await expect(
      provider.fetchBillingEvents({ requestIds: ids, ...WINDOW }),
    ).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('FalAccountProvider.fetchBillingEvents happy path', () => {
  it('GETs the billing-events endpoint with the admin Key header, request_id + window params', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { billing_events: [event()] }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'admin-secret', fetchFn });

    await provider.fetchBillingEvents({ requestIds: ['req-1', 'req-2'], ...WINDOW });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [rawUrl, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    const url = new URL(rawUrl as string);
    expect(url.origin + url.pathname).toBe(ENDPOINT);
    expect(url.searchParams.getAll('request_id')).toEqual(['req-1', 'req-2']);
    expect(url.searchParams.get('start')).toBe(WINDOW.start);
    expect(url.searchParams.get('end')).toBe(WINDOW.end);
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Key admin-secret');
  });

  it('uses a per-call adminApiKey override instead of the constructor key', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { billing_events: [event()] }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'constructor-key', fetchFn });

    await provider.fetchBillingEvents({
      requestIds: ['req-1'],
      ...WINDOW,
      adminApiKey: 'per-call-key',
    });

    const init = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Key per-call-key');
  });

  it('falls back to the constructor adminApiKey when no per-call override', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { billing_events: [event()] }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'constructor-key', fetchFn });

    await provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW });

    const init = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0]?.[1];
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Key constructor-key');
  });

  it('normalizes fields and converts nano-USD → USD', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { billing_events: [event({ cost_estimate_nano_usd: 1_500_000_000 })] }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn });

    const events = await provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW });

    expect(events).toEqual([
      {
        requestId: 'req-1',
        endpointId: 'fal-ai/flux/dev',
        billedAt: '2026-06-01T10:00:00.000Z',
        outputUnits: 1,
        unitPrice: 0.025,
        percentDiscount: 0,
        costUsd: '1.5',
      },
    ]);
  });

  it('keeps sub-cent precision (no float rounding)', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { billing_events: [event({ cost_estimate_nano_usd: 12_345_678 })] }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn });

    const [e] = await provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW });
    expect(e?.costUsd).toBe('0.012345678');
  });

  it('maps missing nullable usage fields to null', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, {
        billing_events: [
          {
            request_id: 'req-1',
            endpoint_id: 'fal-ai/flux/dev',
            timestamp: '2026-06-01T10:00:00.000Z',
            cost_estimate_nano_usd: 1_000_000_000,
          },
        ],
      }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn });

    const [e] = await provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW });
    expect(e?.outputUnits).toBeNull();
    expect(e?.unitPrice).toBeNull();
    expect(e?.percentDiscount).toBeNull();
    expect(e?.costUsd).toBe('1');
  });
});

describe('FalAccountProvider.fetchBillingEvents pagination', () => {
  it('follows next_cursor while has_more is true, then stops, concatenating events', async () => {
    const fetchFn = vi.fn();
    fetchFn
      .mockResolvedValueOnce(
        jsonResponse(200, {
          billing_events: [event({ request_id: 'req-1' })],
          has_more: true,
          next_cursor: 'CURSOR_2',
        }),
      )
      .mockResolvedValueOnce(
        jsonResponse(200, {
          billing_events: [event({ request_id: 'req-2' })],
          has_more: false,
          next_cursor: null,
        }),
      );
    const provider = new FalAccountProvider({
      adminApiKey: 'k',
      fetchFn: fetchFn as unknown as typeof fetch,
    });

    const events = await provider.fetchBillingEvents({
      requestIds: ['req-1', 'req-2'],
      ...WINDOW,
    });

    expect(events.map((e) => e.requestId)).toEqual(['req-1', 'req-2']);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    // First call has no cursor; the second carries the cursor from page 1.
    const firstUrl = new URL((fetchFn.mock.calls[0]?.[0] as string) ?? '');
    const secondUrl = new URL((fetchFn.mock.calls[1]?.[0] as string) ?? '');
    expect(firstUrl.searchParams.has('cursor')).toBe(false);
    expect(secondUrl.searchParams.get('cursor')).toBe('CURSOR_2');
  });

  it('stops after one page when has_more is absent', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { billing_events: [event()], next_cursor: 'X' }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn });

    await provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});

describe('FalAccountProvider.fetchBillingEvents error mapping', () => {
  it('401 → ProviderAuthError', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(401, { detail: 'nope' })) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn });
    await expect(
      provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW }),
    ).rejects.toBeInstanceOf(ProviderAuthError);
  });

  it('403 → ProviderAuthError', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(403, {})) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn });
    await expect(
      provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW }),
    ).rejects.toBeInstanceOf(ProviderAuthError);
  });

  it('500 → ProviderUnavailableError (after exhausting retries)', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(500, {})) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn, retryAttempts: 1 });
    await expect(
      provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
  });

  it('non-JSON body → ProviderError', async () => {
    const fetchFn = vi.fn(
      async () =>
        new Response('<html>oops</html>', {
          status: 200,
          headers: { 'Content-Type': 'text/html' },
        }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn });
    await expect(
      provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW }),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('schema mismatch → ProviderError', async () => {
    const fetchFn = vi.fn(async () =>
      jsonResponse(200, { billing_events: [{ request_id: 'req-1' }] }),
    ) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn });
    await expect(
      provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW }),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('timeout/abort → TimeoutError', async () => {
    const fetchFn = vi.fn(async () => {
      const err = new Error('timed out');
      err.name = 'TimeoutError';
      throw err;
    }) as typeof fetch;
    const provider = new FalAccountProvider({ adminApiKey: 'k', fetchFn, retryAttempts: 1 });
    await expect(
      provider.fetchBillingEvents({ requestIds: ['req-1'], ...WINDOW }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });
});
