import { QUEUE_PROVIDER_LABELS } from '@ai-gateway/core';
import type { ApiKeyService, JwtService, QueueService } from '@ai-gateway/core';
import {
  AuthError,
  type AuthenticatedContext,
  ForbiddenError,
  ProviderAuthError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
  toApiKeyId,
  toProjectId,
  toRequestId,
} from '@ai-gateway/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * Integration tests for `POST /v1/queue/submit`. The auth services
 * and the queue service are mocked at their public interfaces —
 * no DB, no Redis, no fal. The point of these tests is the route
 * boundary: body validation, auth-context plumbing, DTO shape,
 * error envelope, and the response info-leak guard.
 *
 * Unit tests for the underlying logic live in
 * `core/queue/queue-service.test.ts` (mocked provider + mocked repo).
 */

const PROJECT_ID = toProjectId('11111111-1111-1111-1111-111111111111');
const REQUEST_ID = toRequestId('33333333-3333-3333-3333-333333333333');

const JWT_CONTEXT: AuthenticatedContext = {
  project: {
    id: PROJECT_ID,
    name: 'jwt-project',
    firebaseAud: 'firebase-aud',
    status: 'active',
    falApiKey: null,
    rateLimitRpm: null,
  },
  source: 'jwt',
  userId: 'firebase-user-1',
};

const API_KEY_CONTEXT: AuthenticatedContext = {
  project: {
    id: toProjectId('22222222-2222-2222-2222-222222222222'),
    name: 'api-key-project',
    firebaseAud: null,
    status: 'active',
    falApiKey: 'project-override-key',
    rateLimitRpm: 120,
  },
  source: 'api_key',
  apiKeyId: toApiKeyId('44444444-4444-4444-4444-444444444444'),
};

const VALID_BODY = {
  provider: 'fal',
  model: 'fal-ai/flux/dev',
  input: { prompt: 'a cat' },
};

function makeQueueService(): QueueService & {
  submit: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  getResult: ReturnType<typeof vi.fn>;
} {
  // Pick<>-shaped mock — only the methods the route actually calls.
  // Casting to QueueService once at the boundary keeps test sites
  // type-safe without forcing every test to reconstruct the full
  // surface.
  const stub = {
    submit: vi.fn(),
    getStatus: vi.fn(),
    getResult: vi.fn(),
  };
  return stub as unknown as QueueService & typeof stub;
}

type JwtMock = Pick<JwtService, 'verify'>;
type ApiKeyMock = Pick<ApiKeyService, 'verify'>;

interface AppHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  jwt: JwtMock & { verify: ReturnType<typeof vi.fn> };
  apiKey: ApiKeyMock & { verify: ReturnType<typeof vi.fn> };
  queueService: ReturnType<typeof makeQueueService>;
}

async function setup(
  overrides: {
    jwt?: JwtMock;
    apiKey?: ApiKeyMock;
    queueService?: QueueService;
  } = {},
): Promise<AppHandles> {
  const jwt = (overrides.jwt as AppHandles['jwt']) ?? {
    verify: vi.fn(async () => JWT_CONTEXT),
  };
  const apiKey = (overrides.apiKey as AppHandles['apiKey']) ?? {
    verify: vi.fn(async () => API_KEY_CONTEXT),
  };
  const queueService = (overrides.queueService as AppHandles['queueService']) ?? makeQueueService();
  const app = await buildApp({
    logger: false,
    authServices: { jwtService: jwt, apiKeyService: apiKey },
    queueService,
  });
  return { app, jwt, apiKey, queueService };
}

const ALLOWED_RESPONSE_KEYS = ['request_id', 'status', 'status_url', 'result_url'] as const;

describe('POST /v1/queue/submit — happy paths', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('JWT path: returns 202 with the snake_case DTO; service called with auth context', async () => {
    handles = await setup();
    handles.queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
    });

    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJhbGciOi-fake-jwt' },
      payload: VALID_BODY,
    });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body).toEqual({
      request_id: REQUEST_ID,
      status: 'queued',
      status_url: `/v1/queue/status/${REQUEST_ID}`,
      result_url: `/v1/queue/result/${REQUEST_ID}`,
    });

    expect(handles.queueService.submit).toHaveBeenCalledTimes(1);
    expect(handles.queueService.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        project: JWT_CONTEXT.project,
        authSource: 'jwt',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        input: { prompt: 'a cat' },
      }),
    );
    // Regression pin: route MUST NOT forward `request.signal` into the
    // service chain — see routes/queue/submit.ts comment + TODO #20.
    // Fastify v5's request.signal aborts ~40ms after the handler
    // starts (pre-S6 we had this and every submit returned 504).
    const callArgs = handles.queueService.submit.mock.calls[0]?.[0];
    expect(callArgs).not.toHaveProperty('signal');
  });

  it('API-key path: same DTO shape, authSource=api_key, JWT service not consulted', async () => {
    handles = await setup();
    handles.queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
    });

    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345' },
      payload: VALID_BODY,
    });

    expect(res.statusCode).toBe(202);
    expect(handles.apiKey.verify).toHaveBeenCalledTimes(1);
    expect(handles.jwt.verify).not.toHaveBeenCalled();
    expect(handles.queueService.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        project: API_KEY_CONTEXT.project,
        authSource: 'api_key',
      }),
    );
  });
});

describe('POST /v1/queue/submit — auth errors', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('401 AUTH_FAILED when Authorization header is missing', async () => {
    handles = await setup();
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(401);
    expect(res.json().error.code).toBe('AUTH_FAILED');
    expect(handles.queueService.submit).not.toHaveBeenCalled();
  });

  it('403 FORBIDDEN when token is valid but no project matches (unknown firebase aud)', async () => {
    // ForbiddenError from JwtService models the "valid signature, but
    // we don't recognize the aud → project mapping" case.
    handles = await setup({
      jwt: {
        verify: vi.fn(async () => {
          throw new ForbiddenError('No active project for aud=unknown');
        }),
      },
    });
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-valid-sig-unknown-aud' },
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
    expect(handles.queueService.submit).not.toHaveBeenCalled();
  });

  it('401 when ApiKeyService rejects an api-key token', async () => {
    handles = await setup({
      apiKey: {
        verify: vi.fn(async () => {
          throw new AuthError('Invalid API key');
        }),
      },
    });
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer agw_live_revoked' },
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(401);
  });
});

describe('POST /v1/queue/submit — body validation', () => {
  let handles: AppHandles;

  beforeEach(async () => {
    handles = await setup();
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it('400 VALIDATION when provider is wrong literal', async () => {
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: { ...VALID_BODY, provider: 'replicate' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.queueService.submit).not.toHaveBeenCalled();
  });

  it('400 when model is empty', async () => {
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: { ...VALID_BODY, model: '' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toContain('model');
  });

  it('400 when input is missing entirely', async () => {
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: { provider: 'fal', model: 'fal-ai/flux/dev' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('400 when an unknown top-level field is included (.strict)', async () => {
    // Strict mode rejects unknown keys — defensive against a client
    // accidentally putting their config alongside the input payload
    // and us silently dropping it.
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: { ...VALID_BODY, debug: true },
    });
    expect(res.statusCode).toBe(400);
  });

  it('accepts an empty input object (transparent proxy contract)', async () => {
    // Empty body submit is the smoke-test case (docs/fal-api-notes.md
    // — zero billable units). The route must NOT block it; the
    // provider will give us a real 422 with diagnostic if the model
    // requires fields.
    handles.queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
    });
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: { provider: 'fal', model: 'fal-ai/flux/dev', input: {} },
    });
    expect(res.statusCode).toBe(202);
  });
});

describe('POST /v1/queue/submit — provider-error propagation', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('500 PROVIDER_AUTH_FAILED when our fal key is bad', async () => {
    // ProviderAuthError is 500 because the user is fine — our env
    // key needs rotation (see app-error.ts JSDoc anti-refactor
    // guard).
    handles = await setup();
    handles.queueService.submit.mockRejectedValue(new ProviderAuthError('fal rejected our key'));
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('PROVIDER_AUTH_FAILED');
  });

  it('502 PROVIDER_UNAVAILABLE when fal is down', async () => {
    handles = await setup();
    handles.queueService.submit.mockRejectedValue(
      new ProviderUnavailableError('fal returned 503 after retries'),
    );
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('504 TIMEOUT when outbound fetch times out', async () => {
    handles = await setup();
    handles.queueService.submit.mockRejectedValue(
      new TimeoutError('fal submit timed out after 30000ms'),
    );
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(504);
    expect(res.json().error.code).toBe('TIMEOUT');
  });
});

describe('POST /v1/queue/submit — response info-leak regression guard', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('response body has EXACTLY the 4 allowed snake_case keys; no internal field leaks', async () => {
    // Most likely shape drift if someone "helpfully" passes through
    // a richer DTO: externalId (provider's request id), statusUrl
    // (camelCase from the service), or full provider response.
    handles = await setup();
    handles.queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
    });
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: VALID_BODY,
    });
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual([...ALLOWED_RESPONSE_KEYS].sort());
  });

  it('body never contains internal field names or secrets even when service result has them', async () => {
    // Hostile mock: service returns extra fields the route should
    // ignore. If the route ever switches to a spread (`...result`),
    // these substrings would leak and the test fails loudly.
    handles = await setup();
    // biome-ignore lint/suspicious/noExplicitAny: hostile-mock shape, intentionally wider than the interface
    const hostileResult: any = {
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
      externalId: 'fal-internal-id-leaked',
      apiKey: 'should-never-leak',
      FAL_API_KEY: 'env-secret-should-never-leak',
    };
    handles.queueService.submit.mockResolvedValue(hostileResult);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: VALID_BODY,
    });
    const serialized = JSON.stringify(res.json());
    for (const needle of [
      'externalId',
      'statusUrl', // camelCase form must not appear (only snake_case status_url)
      'resultUrl',
      'apiKey',
      'FAL_API_KEY',
      'fal-internal-id-leaked',
      'env-secret-should-never-leak',
    ]) {
      expect(serialized, `body must not contain ${JSON.stringify(needle)}`).not.toContain(needle);
    }
  });

  it('error responses follow the standard envelope (no extra fields)', async () => {
    handles = await setup();
    handles.queueService.submit.mockRejectedValue(
      new ProviderAuthError('fal rejected key — env-secret: hunter2'),
    );
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: VALID_BODY,
    });
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['error']);
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
    // The "hunter2" substring is only in the AppError message itself
    // (the route can't prevent that — the message is the contract).
    // What MUST NOT leak: `cause`, `stack`, or upstream payload
    // bodies. Those are guarded in error.test.ts; we re-spot-check
    // the envelope shape here.
    expect(body.error.code).toBe('PROVIDER_AUTH_FAILED');
  });
});

/**
 * Multi-provider dispatch. The body schema moved from `z.literal('fal')`
 * to `z.enum(QUEUE_PROVIDER_LABELS)`, so the route now admits every label
 * core knows about and forwards it untouched. Two invariants are worth
 * pinning here because both are easy to "helpfully" break later:
 *
 * 1. The route is provider-AGNOSTIC. It validates the label against the
 *    enum and nothing else — not the model shape, not whether this
 *    deployment actually has a binding for that label. Model allowlists
 *    belong to the provider; enablement belongs to `ProviderRegistry`.
 * 2. Being IN the enum is not the same as being ENABLED. A deployment
 *    without PIKA_API_KEY has no `pika` binding, and `ProviderRegistry.get`
 *    answers with a `ValidationError` → 400, deliberately not a 5xx.
 */
const PIKA_BODY = {
  provider: 'pika',
  model: 'pika/pika-2.5/image-to-video',
  input: { image_url: 'https://example.test/cat.png', promptText: 'a cat, dancing' },
};

const ACCEPTED_RESULT = {
  requestId: REQUEST_ID,
  status: 'queued',
  statusUrl: `/v1/queue/status/${REQUEST_ID}`,
  resultUrl: `/v1/queue/result/${REQUEST_ID}`,
};

describe('POST /v1/queue/submit — provider enum (multi-provider dispatch)', () => {
  let handles: AppHandles;

  beforeEach(async () => {
    handles = await setup();
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it("202 for provider='pika'; the label reaches the service verbatim", async () => {
    handles.queueService.submit.mockResolvedValue(ACCEPTED_RESULT);

    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: PIKA_BODY,
    });

    expect(res.statusCode).toBe(202);
    expect(res.json()).toEqual({
      request_id: REQUEST_ID,
      status: 'queued',
      status_url: `/v1/queue/status/${REQUEST_ID}`,
      result_url: `/v1/queue/result/${REQUEST_ID}`,
    });
    expect(handles.queueService.submit).toHaveBeenCalledTimes(1);
    expect(handles.queueService.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        project: JWT_CONTEXT.project,
        authSource: 'jwt',
        provider: 'pika',
        model: 'pika/pika-2.5/image-to-video',
        input: PIKA_BODY.input,
      }),
    );
    // The route must not translate, normalize or default the label —
    // it is the registry's map key AND a Prometheus/ClickHouse label.
    expect(handles.queueService.submit.mock.calls[0]?.[0].provider).toBe('pika');
  });

  it("202 for provider='fal' with an unchanged call shape (regression guard)", async () => {
    // The z.literal('fal') → z.enum widening must be purely additive:
    // the fal path keeps the exact status code, DTO and service-call
    // shape it had before pika existed.
    handles.queueService.submit.mockResolvedValue(ACCEPTED_RESULT);

    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: VALID_BODY,
    });

    expect(res.statusCode).toBe(202);
    expect(handles.queueService.submit).toHaveBeenCalledWith(
      expect.objectContaining({
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        input: { prompt: 'a cat' },
      }),
    );
    expect(handles.queueService.submit.mock.calls[0]?.[0]).not.toHaveProperty('signal');
  });

  it.each(QUEUE_PROVIDER_LABELS)(
    'every QUEUE_PROVIDER_LABELS entry is accepted by the body schema: %s',
    async (label) => {
      // Table-driven off the core constant so adding a label there
      // without teaching the route about it fails here rather than in
      // production. The route accepting it says nothing about the
      // deployment serving it — that is the registry's answer.
      handles.queueService.submit.mockResolvedValue(ACCEPTED_RESULT);
      const res = await handles.app.inject({
        method: 'POST',
        url: '/v1/queue/submit',
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
        payload: { ...VALID_BODY, provider: label },
      });
      expect(res.statusCode).toBe(202);
      expect(handles.queueService.submit).toHaveBeenCalledWith(
        expect.objectContaining({ provider: label }),
      );
    },
  );

  it.each(['replicate', 'FAL', 'Pika', 'pika ', '', 'fal,pika'])(
    '400 VALIDATION for unknown provider %j; the service is never reached',
    async (bad) => {
      // Case-sensitivity matters: 'FAL' must NOT be coerced. The label
      // is a metric/column value — a second casing would silently split
      // every dashboard series in two.
      const res = await handles.app.inject({
        method: 'POST',
        url: '/v1/queue/submit',
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
        payload: { ...VALID_BODY, provider: bad },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION');
      expect(handles.queueService.submit).not.toHaveBeenCalled();
    },
  );

  it.each([undefined, null, 42, ['fal'], { name: 'fal' }])(
    '400 VALIDATION when provider is a non-string %j',
    async (bad) => {
      const res = await handles.app.inject({
        method: 'POST',
        url: '/v1/queue/submit',
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
        payload: { ...VALID_BODY, provider: bad },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION');
      expect(handles.queueService.submit).not.toHaveBeenCalled();
    },
  );

  it.each(QUEUE_PROVIDER_LABELS)(
    '.strict() still rejects an unknown top-level key for provider=%s',
    async (label) => {
      // The enum widening must not have relaxed strict mode: a client
      // that puts its own config next to `input` gets a 400, never a
      // silent drop.
      const res = await handles.app.inject({
        method: 'POST',
        url: '/v1/queue/submit',
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
        payload: { ...VALID_BODY, provider: label, webhook_url: 'https://example.test/hook' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.code).toBe('VALIDATION');
      expect(handles.queueService.submit).not.toHaveBeenCalled();
    },
  );
});

describe('POST /v1/queue/submit — model is opaque to the route', () => {
  let handles: AppHandles;

  beforeEach(async () => {
    handles = await setup();
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it.each(QUEUE_PROVIDER_LABELS)(
    "forwards a pika-shaped model id verbatim for provider=%s (allowlist is the provider's job)",
    async (label) => {
      // 'pika/pika-2.5/image-to-video' is only meaningful to pika, and
      // the route knows nothing about that. Cross-pairing it with fal
      // must still reach the service untouched — fal answers with a real
      // 422 diagnostic, which beats a generic 400 invented here.
      handles.queueService.submit.mockResolvedValue(ACCEPTED_RESULT);
      const res = await handles.app.inject({
        method: 'POST',
        url: '/v1/queue/submit',
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
        payload: { provider: label, model: 'pika/pika-2.5/image-to-video', input: {} },
      });
      expect(res.statusCode).toBe(202);
      expect(handles.queueService.submit).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: label,
          model: 'pika/pika-2.5/image-to-video',
        }),
      );
    },
  );

  it.each([
    'fal-ai/flux/dev',
    'pika/pika-2.5/image-to-video',
    'not-an-allowlisted-model',
    'a',
    'vendor/model/function/with/extra/segments',
    '  leading-and-trailing-space  ',
  ])('forwards model %j untouched — no shape check, no trimming', async (model) => {
    handles.queueService.submit.mockResolvedValue(ACCEPTED_RESULT);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: { ...PIKA_BODY, model },
    });
    expect(res.statusCode).toBe(202);
    expect(handles.queueService.submit).toHaveBeenCalledWith(expect.objectContaining({ model }));
  });
});

describe('POST /v1/queue/submit — provider known but not enabled on this deployment', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it("400 VALIDATION when the registry has no binding for 'pika' (no PIKA_API_KEY)", async () => {
    // ProviderRegistry.get throws ValidationError, NOT a provider error:
    // the client asked this deployment for something it does not serve.
    // Retrying will not help and no upstream is unhealthy — so it must
    // stay a 4xx and out of `gateway_submit_failed_total`, or a client
    // typo pages the on-call about a perfectly healthy fal.
    handles = await setup();
    handles.queueService.submit.mockRejectedValue(
      new ValidationError('provider "pika" is not enabled on this gateway (enabled: fal)'),
    );

    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: PIKA_BODY,
    });

    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.code).toBe('VALIDATION');
    // Anti-regression pin on the status class itself: any 5xx here
    // means someone re-typed the registry miss as a provider fault.
    expect(res.statusCode).toBeLessThan(500);
    expect(body.error.message).toContain('pika');
  });

  it('the not-enabled 400 uses the standard error envelope (code + message only)', async () => {
    handles = await setup();
    handles.queueService.submit.mockRejectedValue(
      new ValidationError('provider "pika" is not enabled on this gateway (enabled: fal)'),
    );
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
      payload: PIKA_BODY,
    });
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['error']);
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  });
});
