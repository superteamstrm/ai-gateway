import type {
  ApiKeyService,
  JwtService,
  QueueService,
  RateLimitDecision,
  RateLimitService,
  StorageProvider,
} from '@ai-gateway/core';
import {
  type AuthenticatedContext,
  type ProjectId,
  toApiKeyId,
  toProjectId,
} from '@ai-gateway/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';

/**
 * Integration tests for the rate-limit Fastify plugin across every
 * /v1/* route. The RateLimitService is mocked so each test can
 * choose allow/block deterministically without touching Redis;
 * service-level Lua atomicity is covered by
 * `rate-limit-service.test.ts`.
 */

const PROJECT_ID: ProjectId = toProjectId('11111111-1111-1111-1111-111111111111');
const FAKE_FAL_API_KEY = 'env-default-key';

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
  ...JWT_CONTEXT,
  source: 'api_key',
  userId: undefined,
  apiKeyId: toApiKeyId('22222222-2222-2222-2222-222222222222'),
};

function makeQueueService(): QueueService & {
  submit: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  getResult: ReturnType<typeof vi.fn>;
} {
  const stub = { submit: vi.fn(), getStatus: vi.fn(), getResult: vi.fn() };
  return stub as unknown as QueueService & typeof stub;
}

function makeStorageProvider(): StorageProvider & { upload: ReturnType<typeof vi.fn> } {
  const stub = { upload: vi.fn() };
  return stub as unknown as StorageProvider & typeof stub;
}

function makeRateLimitService(decision: RateLimitDecision): RateLimitService & {
  consume: ReturnType<typeof vi.fn>;
} {
  const stub = { consume: vi.fn(async () => decision) };
  return stub as unknown as RateLimitService & typeof stub;
}

function makeMetrics() {
  return { inc: vi.fn(), observe: vi.fn() };
}

const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function multipartBody(
  parts: Array<{ name: string; filename: string; contentType: string; body: Buffer }>,
): { contentType: string; body: Buffer } {
  const boundary = `----TestBoundary${Math.random().toString(36).slice(2)}`;
  const sections: Buffer[] = [];
  for (const p of parts) {
    sections.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.contentType}\r\n\r\n`,
        'utf8',
      ),
    );
    sections.push(p.body);
    sections.push(Buffer.from('\r\n', 'utf8'));
  }
  sections.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(sections),
  };
}

interface AppHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  queueService: ReturnType<typeof makeQueueService>;
  storageProvider: ReturnType<typeof makeStorageProvider>;
  rateLimitService: ReturnType<typeof makeRateLimitService>;
  metrics: ReturnType<typeof makeMetrics>;
}

async function setup(args: {
  rateDecision: RateLimitDecision;
  authContext?: AuthenticatedContext;
}): Promise<AppHandles> {
  const ctx = args.authContext ?? JWT_CONTEXT;
  const jwt: Pick<JwtService, 'verify'> = { verify: vi.fn(async () => ctx) };
  const apiKey: Pick<ApiKeyService, 'verify'> = { verify: vi.fn(async () => ctx) };
  const queueService = makeQueueService();
  const storageProvider = makeStorageProvider();
  const rateLimitService = makeRateLimitService(args.rateDecision);
  const metrics = makeMetrics();
  const app = await buildApp({
    logger: false,
    authServices: { jwtService: jwt, apiKeyService: apiKey },
    queueService,
    storage: { provider: storageProvider, defaultFalApiKey: FAKE_FAL_API_KEY },
    rateLimitService,
    metrics: metrics as unknown as Parameters<typeof buildApp>[0]['metrics'],
  });
  return { app, queueService, storageProvider, rateLimitService, metrics };
}

const REQUEST_ID = '33333333-3333-3333-3333-333333333333';

describe('rate-limit plugin — applies to ALL /v1/* routes', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  // Tabulated across every route. The rate-limit plugin doesn't
  // know about routes — it fires at onRequest, before routing
  // resolution. But pinning each route individually catches a
  // future refactor that accidentally scoped rate-limit to a
  // subset (e.g. moved it into a queue-specific scope).
  type RouteCase = { name: string; inject: () => Parameters<typeof handles.app.inject>[0] };
  const routes: RouteCase[] = [
    {
      name: 'POST /v1/queue/submit',
      inject: () => ({
        method: 'POST',
        url: '/v1/queue/submit',
        headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
        payload: { provider: 'fal', model: 'fal-ai/flux/dev', input: {} },
      }),
    },
    {
      name: 'GET /v1/queue/status/:id',
      inject: () => ({
        method: 'GET',
        url: `/v1/queue/status/${REQUEST_ID}`,
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
      }),
    },
    {
      name: 'GET /v1/queue/result/:id',
      inject: () => ({
        method: 'GET',
        url: `/v1/queue/result/${REQUEST_ID}`,
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
      }),
    },
    {
      name: 'POST /v1/images/upload',
      inject: () => {
        const mp = multipartBody([
          { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
        ]);
        return {
          method: 'POST',
          url: '/v1/images/upload',
          headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
          payload: mp.body,
        };
      },
    },
  ];

  for (const route of routes) {
    it(`${route.name}: blocked → 429 + Retry-After + standard envelope`, async () => {
      handles = await setup({
        rateDecision: { allowed: false, retryAfterSec: 17 },
      });
      const res = await handles.app.inject(route.inject());
      expect(res.statusCode).toBe(429);
      expect(res.headers['retry-after']).toBe('17');
      expect(res.json()).toEqual({
        error: { code: 'RATE_LIMIT', message: 'Rate limit exceeded' },
      });
      // Downstream services NEVER reached.
      expect(handles.queueService.submit).not.toHaveBeenCalled();
      expect(handles.queueService.getStatus).not.toHaveBeenCalled();
      expect(handles.queueService.getResult).not.toHaveBeenCalled();
      expect(handles.storageProvider.upload).not.toHaveBeenCalled();
    });

    it(`${route.name}: allowed → request proceeds, service.consume called once`, async () => {
      // Each route's downstream stub returns a minimal success so
      // the request actually completes through to the handler.
      handles = await setup({ rateDecision: { allowed: true } });
      handles.queueService.submit.mockResolvedValue({
        requestId: REQUEST_ID,
        status: 'queued',
        statusUrl: `/v1/queue/status/${REQUEST_ID}`,
        resultUrl: `/v1/queue/result/${REQUEST_ID}`,
      });
      handles.queueService.getStatus.mockResolvedValue({
        requestId: REQUEST_ID,
        status: 'completed',
        statusUrl: `/v1/queue/status/${REQUEST_ID}`,
        resultUrl: `/v1/queue/result/${REQUEST_ID}`,
      });
      handles.queueService.getResult.mockResolvedValue({ output: { ok: true } });
      handles.storageProvider.upload.mockResolvedValue({
        url: 'https://v3b.fal.media/files/b/x/y.png',
        provider: 'fal',
      });

      const res = await handles.app.inject(route.inject());
      expect(res.statusCode).not.toBe(429);
      expect(handles.rateLimitService.consume).toHaveBeenCalledTimes(1);
    });
  }
});

describe('rate-limit plugin — limit resolution + auth_source', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it("passes the project's rate_limit_rpm verbatim (override path)", async () => {
    const overrideCtx: AuthenticatedContext = {
      ...JWT_CONTEXT,
      project: { ...JWT_CONTEXT.project, rateLimitRpm: 600 },
    };
    handles = await setup({ rateDecision: { allowed: true }, authContext: overrideCtx });
    handles.queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: '/x',
      resultUrl: '/y',
    });
    await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: { provider: 'fal', model: 'fal-ai/flux/dev', input: {} },
    });
    expect(handles.rateLimitService.consume).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      limitRpm: 600,
      authSource: 'jwt',
    });
  });

  it('passes null limitRpm when project has no override (service falls back to default)', async () => {
    handles = await setup({ rateDecision: { allowed: true } });
    handles.queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: '/x',
      resultUrl: '/y',
    });
    await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: { provider: 'fal', model: 'fal-ai/flux/dev', input: {} },
    });
    expect(handles.rateLimitService.consume).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
  });

  it.each([
    { auth: 'jwt' as const, ctx: JWT_CONTEXT, token: 'eyJ-fake-jwt' },
    {
      auth: 'api_key' as const,
      ctx: API_KEY_CONTEXT,
      token: 'agw_live_abcdefghijklmnopqrstuvwxyz012345',
    },
  ])('forwards auth_source=$auth to the service', async ({ auth, ctx, token }) => {
    handles = await setup({ rateDecision: { allowed: true }, authContext: ctx });
    handles.queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: '/x',
      resultUrl: '/y',
    });
    await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { provider: 'fal', model: 'fal-ai/flux/dev', input: {} },
    });
    expect(handles.rateLimitService.consume).toHaveBeenCalledWith(
      expect.objectContaining({ authSource: auth }),
    );
  });
});

describe('rate-limit plugin — metric emission (C5)', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('blocked → gateway_rate_limit_blocked_total{auth_source} increments by 1', async () => {
    handles = await setup({ rateDecision: { allowed: false, retryAfterSec: 5 } });
    await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: { provider: 'fal', model: 'x', input: {} },
    });
    expect(handles.metrics.inc).toHaveBeenCalledWith('gateway_rate_limit_blocked_total', {
      auth_source: 'jwt',
    });
    expect(handles.metrics.inc).toHaveBeenCalledTimes(1);
  });

  it('counter labels EXACTLY {auth_source} — no project_id leak', async () => {
    // Cardinality discipline (ARCHITECTURE.md §7.4 + §11.2):
    // project_id MUST stay out of labels. Pinned via exact-equality
    // — a future refactor that adds it would fail this check
    // immediately.
    handles = await setup({ rateDecision: { allowed: false, retryAfterSec: 1 } });
    await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: { provider: 'fal', model: 'x', input: {} },
    });
    const call = handles.metrics.inc.mock.calls.find(
      ([n]: [string]) => n === 'gateway_rate_limit_blocked_total',
    );
    expect(Object.keys(call?.[1] ?? {}).sort()).toEqual(['auth_source']);
  });

  it('allowed → NO metric emission (only blocks count)', async () => {
    handles = await setup({ rateDecision: { allowed: true } });
    handles.queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: '/x',
      resultUrl: '/y',
    });
    await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: { provider: 'fal', model: 'x', input: {} },
    });
    const blockedCalls = handles.metrics.inc.mock.calls.filter(
      ([n]: [string]) => n === 'gateway_rate_limit_blocked_total',
    );
    expect(blockedCalls).toHaveLength(0);
  });

  it('auth_source=api_key flows through correctly', async () => {
    handles = await setup({
      rateDecision: { allowed: false, retryAfterSec: 5 },
      authContext: API_KEY_CONTEXT,
    });
    await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: {
        authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345',
        'content-type': 'application/json',
      },
      payload: { provider: 'fal', model: 'x', input: {} },
    });
    expect(handles.metrics.inc).toHaveBeenCalledWith('gateway_rate_limit_blocked_total', {
      auth_source: 'api_key',
    });
  });
});

describe('rate-limit plugin — hook ordering regression (CRITICAL)', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('malformed JSON body STILL counts against rate limit — onRequest fires before body parsing', async () => {
    // The most important regression test in this file. Defends
    // against a refactor that moves rate-limit from onRequest to
    // preValidation (after body parse) — that would skip the
    // limit check whenever the body is malformed, opening a
    // DDoS vector through invalid POSTs.
    //
    // Pin: even with garbage JSON, the rate-limit service IS
    // consulted; the block returns 429 (not 400 from body
    // validation).
    handles = await setup({ rateDecision: { allowed: false, retryAfterSec: 3 } });
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: '{ this is not valid json',
    });
    expect(res.statusCode).toBe(429);
    expect(res.json().error.code).toBe('RATE_LIMIT');
    expect(handles.rateLimitService.consume).toHaveBeenCalledTimes(1);
  });

  it('unmatched route in /v1 → 404 WITHOUT consulting rate-limit (Fastify v5 behavior)', async () => {
    // Documented pin: Fastify v5 skips scoped onRequest hooks
    // when no route matches inside the scope — 404 is handled
    // at the parent level. An attacker probing /v1/nonsense
    // does NOT consume quota.
    //
    // Mildly unfortunate for DDoS protection (someone could spam
    // /v1/nonsense for free), but the cost per 404 is also low
    // (no DB, no Redis, no provider calls). Stage 7 accepts the
    // tradeoff. If unmatched-route abuse becomes real, the fix
    // is `app.setNotFoundHandler` with explicit rate-limit
    // invocation inside.
    handles = await setup({ rateDecision: { allowed: false, retryAfterSec: 1 } });
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/nonsense',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(404);
    expect(handles.rateLimitService.consume).not.toHaveBeenCalled();
  });

  it('rate-limit does NOT fire on /health (outside /v1 scope)', async () => {
    // Health checks must remain free — load balancer probes
    // would saturate the quota otherwise. Pinned because moving
    // rate-limit to the global scope (rather than nested in /v1)
    // would break this.
    handles = await setup({ rateDecision: { allowed: false, retryAfterSec: 1 } });
    const res = await handles.app.inject({ method: 'GET', url: '/health' });
    expect(res.statusCode).toBe(200);
    expect(handles.rateLimitService.consume).not.toHaveBeenCalled();
  });
});

describe('rate-limit plugin — graceful degradation', () => {
  // No outer `handles` here — these tests build their own app
  // shapes with bespoke service configs, so they manage their
  // own teardown inline.

  it('service throws → 500 INTERNAL_ERROR (fail-closed)', async () => {
    // If RateLimitService.consume throws (e.g. Redis went away),
    // the plugin lets the error propagate. Stage 7 design choice:
    // fail closed (5xx blocks everything) rather than fail open
    // (silently disable rate-limit and let the world through).
    // Failing closed surfaces the outage; failing open hides it
    // until quota damage is done.
    const jwt: Pick<JwtService, 'verify'> = { verify: vi.fn(async () => JWT_CONTEXT) };
    const apiKey: Pick<ApiKeyService, 'verify'> = { verify: vi.fn(async () => JWT_CONTEXT) };
    const queueService = makeQueueService();
    const broken: RateLimitService = {
      consume: vi.fn(async () => {
        throw new Error('redis EAGAIN');
      }),
    } as unknown as RateLimitService;
    const app = await buildApp({
      logger: false,
      authServices: { jwtService: jwt, apiKeyService: apiKey },
      queueService,
      rateLimitService: broken,
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: { provider: 'fal', model: 'x', input: {} },
    });
    expect(res.statusCode).toBe(500);
    expect(queueService.submit).not.toHaveBeenCalled();
    await app.close();
  });

  it('omitting rateLimitService disables rate-limiting entirely (test convenience)', async () => {
    // Pre-Stage-7 tests built buildApp without a rateLimitService.
    // That path must still work — otherwise existing route tests
    // would all break.
    const jwt: Pick<JwtService, 'verify'> = { verify: vi.fn(async () => JWT_CONTEXT) };
    const apiKey: Pick<ApiKeyService, 'verify'> = { verify: vi.fn(async () => JWT_CONTEXT) };
    const queueService = makeQueueService();
    queueService.submit.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'queued',
      statusUrl: '/x',
      resultUrl: '/y',
    });
    const app = await buildApp({
      logger: false,
      authServices: { jwtService: jwt, apiKeyService: apiKey },
      queueService,
      // No rateLimitService — plugin not registered.
    });
    const res = await app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: { provider: 'fal', model: 'fal-ai/flux/dev', input: {} },
    });
    expect(res.statusCode).toBe(202);
    await app.close();
  });
});
