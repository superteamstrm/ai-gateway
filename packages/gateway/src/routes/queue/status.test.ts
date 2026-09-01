import type { ApiKeyService, JwtService, QueueService } from '@ai-gateway/core';
import {
  type AuthenticatedContext,
  NotFoundError,
  ProviderUnavailableError,
  toApiKeyId,
  toProjectId,
  toRequestId,
} from '@ai-gateway/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * Integration tests for `GET /v1/queue/status/:request_id`.
 * Same mocking pattern as submit.test.ts — boundary-only,
 * service logic covered in queue-service.test.ts.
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
  ...JWT_CONTEXT,
  source: 'api_key',
  userId: undefined,
  apiKeyId: toApiKeyId('44444444-4444-4444-4444-444444444444'),
};

function makeQueueService(): QueueService & {
  submit: ReturnType<typeof vi.fn>;
  getStatus: ReturnType<typeof vi.fn>;
  getResult: ReturnType<typeof vi.fn>;
} {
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
  } = {},
): Promise<AppHandles> {
  const jwt = (overrides.jwt as AppHandles['jwt']) ?? {
    verify: vi.fn(async () => JWT_CONTEXT),
  };
  const apiKey = (overrides.apiKey as AppHandles['apiKey']) ?? {
    verify: vi.fn(async () => API_KEY_CONTEXT),
  };
  const queueService = makeQueueService();
  const app = await buildApp({
    logger: false,
    authServices: { jwtService: jwt, apiKeyService: apiKey },
    queueService,
  });
  return { app, jwt, apiKey, queueService };
}

const ALLOWED_RESPONSE_KEYS = ['request_id', 'status', 'status_url', 'result_url'] as const;

describe('GET /v1/queue/status/:request_id — happy paths', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('JWT path: returns 200 with snake_case DTO; passes branded request_id to service', async () => {
    handles = await setup();
    handles.queueService.getStatus.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'in_progress',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
    });

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      request_id: REQUEST_ID,
      status: 'in_progress',
      status_url: `/v1/queue/status/${REQUEST_ID}`,
      result_url: `/v1/queue/result/${REQUEST_ID}`,
    });
    expect(handles.queueService.getStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: REQUEST_ID,
        project: JWT_CONTEXT.project,
      }),
    );
  });

  it('API-key path: same DTO shape, service called with api_key project', async () => {
    handles = await setup();
    handles.queueService.getStatus.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'completed',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
    });

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${REQUEST_ID}`,
      headers: { authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('completed');
    expect(handles.queueService.getStatus).toHaveBeenCalledWith(
      expect.objectContaining({ project: API_KEY_CONTEXT.project }),
    );
    expect(handles.jwt.verify).not.toHaveBeenCalled();
  });

  it.each(['queued', 'in_progress', 'completed', 'failed', 'timeout'] as const)(
    'forwards %s status verbatim — no normalization in the route',
    async (status) => {
      handles = await setup();
      handles.queueService.getStatus.mockResolvedValue({
        requestId: REQUEST_ID,
        status,
        statusUrl: `/v1/queue/status/${REQUEST_ID}`,
        resultUrl: `/v1/queue/result/${REQUEST_ID}`,
      });
      const res = await handles.app.inject({
        method: 'GET',
        url: `/v1/queue/status/${REQUEST_ID}`,
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
      });
      expect(res.json().status).toBe(status);
    },
  );
});

describe('GET /v1/queue/status/:request_id — errors', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('400 VALIDATION for malformed request_id (not a UUID)', async () => {
    handles = await setup();
    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/queue/status/not-a-uuid',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.queueService.getStatus).not.toHaveBeenCalled();
  });

  it('404 NOT_FOUND when service reports missing/cross-project (info-hiding)', async () => {
    // Same response for "request doesn't exist" and "belongs to
    // another tenant" — pinned in the service layer; here we just
    // verify the route surfaces it as 404.
    handles = await setup();
    handles.queueService.getStatus.mockRejectedValue(new NotFoundError('Request not found'));
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('401 AUTH_FAILED when Authorization header is missing', async () => {
    handles = await setup();
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${REQUEST_ID}`,
    });
    expect(res.statusCode).toBe(401);
    expect(handles.queueService.getStatus).not.toHaveBeenCalled();
  });

  it('502 PROVIDER_UNAVAILABLE when sync-poll to fal fails (5xx exhausted)', async () => {
    // Confirms that errors from the sync-poll path inside QueueService
    // surface through the standard envelope without re-mapping.
    handles = await setup();
    handles.queueService.getStatus.mockRejectedValue(
      new ProviderUnavailableError('fal pollStatus returned 503 after retries'),
    );
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('PROVIDER_UNAVAILABLE');
  });
});

describe('GET /v1/queue/status/:request_id — response info-leak guard', () => {
  let handles: AppHandles;

  beforeEach(async () => {
    handles = await setup();
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it('response keys EXACTLY the 4 allowed snake_case fields', async () => {
    handles.queueService.getStatus.mockResolvedValue({
      requestId: REQUEST_ID,
      status: 'in_progress',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
    });
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(Object.keys(res.json()).sort()).toEqual([...ALLOWED_RESPONSE_KEYS].sort());
  });

  it('hostile service result with extra fields → none leak to body', async () => {
    // biome-ignore lint/suspicious/noExplicitAny: hostile-mock shape, intentionally wider than the interface
    const hostileResult: any = {
      requestId: REQUEST_ID,
      status: 'in_progress',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
      externalId: 'fal-internal-id-leaked',
      apiKey: 'should-never-leak',
      FAL_API_KEY: 'env-secret-should-never-leak',
    };
    handles.queueService.getStatus.mockResolvedValue(hostileResult);

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    const serialized = JSON.stringify(res.json());
    for (const needle of [
      'externalId',
      'statusUrl',
      'resultUrl',
      'apiKey',
      'FAL_API_KEY',
      'fal-internal-id-leaked',
      'env-secret-should-never-leak',
    ]) {
      expect(serialized, `body must not contain ${JSON.stringify(needle)}`).not.toContain(needle);
    }
  });
});

/**
 * ---------------------------------------------------------------------------
 * Per-ROW provider dispatch.
 *
 * Everything above mocks `QueueService` wholesale — the right boundary for
 * DTO / envelope questions, but it says nothing about WHICH provider a GET
 * actually reaches. On `/v1/queue/status/:id` the caller supplies no
 * `provider`: the stored row is the only source of truth for dispatch. So
 * the blocks below wire the REAL `QueueService` behind the real route, with
 * a `ProviderRegistry` holding two distinguishable fakes, and assert on
 * which fake was touched.
 * ---------------------------------------------------------------------------
 */

const PIKA_REQUEST_ID = toRequestId('55555555-5555-5555-5555-555555555555');
const PIKA_STATUS_URL = 'https://api.dev.pika.art/v1/media/jobs/pika-job-abc';
const FIXED_NOW = new Date('2026-05-15T12:00:00.000Z');

/**
 * Project carrying a fal key override. Pika deliberately has NO
 * `resolveProjectKey` (see the `ProviderRegistry` JSDoc) — so
 * `projects.fal_api_key` must never be handed to the pika binding. That
 * would be a cross-provider credential leak, and the assertion on
 * `apiKey: 'env-pika-key'` below is what pins it.
 */
const DISPATCH_CONTEXT: AuthenticatedContext = {
  ...JWT_CONTEXT,
  project: { ...JWT_CONTEXT.project, falApiKey: 'project-fal-override-key' },
};

type FakeQueueProvider = QueueProvider & {
  submit: ReturnType<typeof vi.fn>;
  pollStatus: ReturnType<typeof vi.fn>;
  fetchResult: ReturnType<typeof vi.fn>;
};

function makeFakeProvider(): FakeQueueProvider {
  const stub = { submit: vi.fn(), pollStatus: vi.fn(), fetchResult: vi.fn() };
  return stub as unknown as FakeQueueProvider;
}

type FakeRequestsRepo = RequestsRepo & {
  findById: ReturnType<typeof vi.fn>;
  updateStatusAndPolled: ReturnType<typeof vi.fn>;
  acquireMetricEmitLock: ReturnType<typeof vi.fn>;
  recordProviderCharge: ReturnType<typeof vi.fn>;
};

function makeFakeRepo(): FakeRequestsRepo {
  const stub = {
    findById: vi.fn(async () => null),
    updateStatusAndPolled: vi.fn(async () => true),
    acquireMetricEmitLock: vi.fn(async () => true),
    recordProviderCharge: vi.fn(async () => undefined),
  };
  return stub as unknown as FakeRequestsRepo;
}

/** A `requests` row as the repo hands it back — pika-submitted. */
function makePikaRow(overrides: Record<string, unknown> = {}) {
  return {
    id: PIKA_REQUEST_ID,
    projectId: PROJECT_ID,
    provider: 'pika',
    model: 'pika/pika-2.5/image-to-video',
    externalId: 'pika-job-abc',
    status: 'queued',
    authSource: 'jwt',
    statusUrl: PIKA_STATUS_URL,
    responseUrl: `${PIKA_STATUS_URL}/content`,
    providerMetadata: {},
    metricEmittedAt: null,
    resultOutcomeRecordedAt: null,
    createdAt: new Date('2026-05-15T11:59:00.000Z'),
    completedAt: null,
    lastPolledAt: null,
    ...overrides,
  };
}

interface DispatchHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  fal: FakeQueueProvider;
  pika: FakeQueueProvider;
  repo: FakeRequestsRepo;
}

async function setupDispatch(options: { enablePika?: boolean } = {}): Promise<DispatchHandles> {
  const fal = makeFakeProvider();
  const pika = makeFakeProvider();
  const repo = makeFakeRepo();
  const bindings = new Map<string, ProviderBinding>([
    [
      'fal',
      {
        provider: fal,
        defaultApiKey: 'env-fal-key',
        resolveProjectKey: (project) => project.falApiKey,
      },
    ],
  ]);
  if (options.enablePika !== false) {
    // No `resolveProjectKey`: pika is env-key-only by design.
    bindings.set('pika', { provider: pika, defaultApiKey: 'env-pika-key' });
  }
  const app = await buildApp({
    logger: false,
    authServices: {
      jwtService: { verify: vi.fn(async () => DISPATCH_CONTEXT) },
      apiKeyService: { verify: vi.fn(async () => DISPATCH_CONTEXT) },
    },
    queueService: new RealQueueService({
      providers: new ProviderRegistry(bindings),
      requestsRepo: repo,
      clock: { now: () => FIXED_NOW },
    }),
  });
  return { app, fal, pika, repo };
}

/** Total calls across the whole provider surface — "never touched" == 0. */
function totalCalls(provider: FakeQueueProvider): number {
  return (
    provider.submit.mock.calls.length +
    provider.pollStatus.mock.calls.length +
    provider.fetchResult.mock.calls.length
  );
}

describe('GET /v1/queue/status/:request_id — per-ROW provider dispatch (pika)', () => {
  let handles: DispatchHandles;

  beforeEach(async () => {
    handles = await setupDispatch();
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it('polls a pika row through the PIKA binding; the fal fake is never touched', async () => {
    handles.repo.findById.mockResolvedValue(makePikaRow({ status: 'queued' }));
    handles.pika.pollStatus.mockResolvedValue({ status: 'in_progress', metrics: {} });

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${PIKA_REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().status).toBe('in_progress');
    expect(handles.pika.pollStatus).toHaveBeenCalledTimes(1);
    expect(handles.pika.pollStatus).toHaveBeenCalledWith({
      // `env-pika-key`, NOT the project's `project-fal-override-key`:
      // the fal override is a fal credential and the pika binding has
      // no per-project hook. Sending it upstream would leak one
      // provider's key to another.
      apiKey: 'env-pika-key',
      // Verbatim from the row — never reconstructed from model/id.
      statusUrl: PIKA_STATUS_URL,
      signal: undefined,
    });
    // The registry holds a perfectly usable fal binding. Nothing about
    // this request may reach it: dispatch is decided by the ROW.
    expect(totalCalls(handles.fal)).toBe(0);
  });

  it.each(['completed', 'failed', 'timeout'] as const)(
    'terminal pika row (%s) returns the cached status with ZERO provider calls',
    async (status) => {
      // Terminal rows short-circuit before dispatch — re-polling a
      // finished job costs an upstream round-trip per client poll and
      // can never change the answer.
      handles.repo.findById.mockResolvedValue(makePikaRow({ status, completedAt: FIXED_NOW }));

      const res = await handles.app.inject({
        method: 'GET',
        url: `/v1/queue/status/${PIKA_REQUEST_ID}`,
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
      });

      expect(res.statusCode).toBe(200);
      expect(res.json().status).toBe(status);
      expect(totalCalls(handles.pika)).toBe(0);
      expect(totalCalls(handles.fal)).toBe(0);
      // No poll happened, so there is nothing to write back either.
      expect(handles.repo.updateStatusAndPolled).not.toHaveBeenCalled();
    },
  );

  it('pika `failed` with a provider failure code still returns the plain 4-key DTO', async () => {
    // Pika reports a machine-readable `ModelErrorCode` plus free text on
    // a failed poll. The code rides into `request_events.error_code` for
    // diagnosis; NEITHER may reach the HTTP body — the message is
    // provider-influenced text that can echo the prompt (CLAUDE.md §6.3),
    // and the status DTO's contract is exactly four keys.
    const promptEcho = 'no media generated for prompt: a cat wearing a hat';
    handles.repo.findById.mockResolvedValue(makePikaRow({ status: 'in_progress' }));
    handles.pika.pollStatus.mockResolvedValue({
      status: 'failed',
      metrics: { inferenceTimeSec: '4.25' },
      failure: { code: 'content_moderation', message: promptEcho },
    });

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${PIKA_REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    // A failed job is a successful STATUS lookup — 200 with status:'failed'.
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      request_id: PIKA_REQUEST_ID,
      status: 'failed',
      status_url: `/v1/queue/status/${PIKA_REQUEST_ID}`,
      result_url: `/v1/queue/result/${PIKA_REQUEST_ID}`,
    });
    expect(Object.keys(res.json()).sort()).toEqual([...ALLOWED_RESPONSE_KEYS].sort());
    const serialized = JSON.stringify(res.json());
    for (const needle of ['content_moderation', 'a cat wearing a hat', 'failure', 'message']) {
      expect(serialized, `body must not contain ${JSON.stringify(needle)}`).not.toContain(needle);
    }
  });

  it("another project's pika row → 404 NOT_FOUND (never 403), no provider call", async () => {
    // `findById` is tenant-scoped and answers `null` for BOTH "no such
    // row" and "row belongs to another project" — a 403 here would
    // confirm the id exists somewhere, which is precisely what the
    // single response shape exists to hide. Cross-provider rows are not
    // special: the tenant check runs before dispatch.
    handles.repo.findById.mockResolvedValue(null);

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${PIKA_REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(404);
    expect(res.statusCode).not.toBe(403);
    expect(res.json().error.code).toBe('NOT_FOUND');
    expect(handles.repo.findById).toHaveBeenCalledWith(PIKA_REQUEST_ID, PROJECT_ID);
    expect(totalCalls(handles.pika)).toBe(0);
    expect(totalCalls(handles.fal)).toBe(0);
  });
});

describe('GET /v1/queue/status/:request_id — row names a provider this deployment lost', () => {
  let handles: DispatchHandles;

  beforeEach(async () => {
    handles = await setupDispatch({ enablePika: false });
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it('400 VALIDATION naming the enabled providers — not a 5xx, not a 404', async () => {
    // Deployment skew, and the reason this is worth a test: the row was
    // created while PIKA_API_KEY was set, then the process restarted
    // without it. The registry has no pika binding any more, so
    // `ProviderRegistry.get` throws ValidationError.
    //
    // Why 400 and not 5xx: nothing upstream is unhealthy and a retry
    // cannot help — this deployment simply does not serve that label.
    // A 5xx would page the on-call about a perfectly healthy fal.
    // Why not 404: the request DOES exist and the client's id is good;
    // a 404 would tell them to stop polling a job that may well be
    // running, and hide the operator-side misconfiguration that is the
    // actual fault.
    handles.repo.findById.mockResolvedValue(makePikaRow({ status: 'queued' }));

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/status/${PIKA_REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(res.statusCode).not.toBe(404);
    const body = res.json();
    expect(body.error.code).toBe('VALIDATION');
    // The message must name BOTH the label that failed and what this
    // deployment does serve — that pair is what turns a support ticket
    // into a one-line env fix.
    expect(body.error.message).toContain('pika');
    expect(body.error.message).toContain('fal');
    expect(Object.keys(body).sort()).toEqual(['error']);
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
    // The miss must not silently fall through to the one provider we do
    // have — that would poll fal with a pika job id.
    expect(totalCalls(handles.fal)).toBe(0);
  });
});

import {
  type ProviderBinding,
  ProviderRegistry,
  type QueueProvider,
  // Aliased: the top-of-file import already binds `QueueService` as a TYPE
  // for the whole-service mock helpers. These blocks need the runtime
  // constructor, which cannot share that name.
  QueueService as RealQueueService,
  type RequestsRepo,
} from '@ai-gateway/core';
