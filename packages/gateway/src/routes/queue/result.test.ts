import type { ApiKeyService, JwtService, QueueService } from '@ai-gateway/core';
import {
  type AuthenticatedContext,
  NotFoundError,
  RequestFailedError,
  RequestTimedOutError,
  TooEarlyError,
  toApiKeyId,
  toProjectId,
  toRequestId,
} from '@ai-gateway/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * Integration tests for `GET /v1/queue/result/:request_id`.
 *
 * Unlike submit and status, this route returns the RAW fal output
 * (ARCHITECTURE.md §6.4) — no envelope. The tests pin three things:
 *  1. The proxy is literally byte-for-byte transparent for happy
 *     completion paths.
 *  2. The four error states (TooEarly, NotFound, RequestFailed,
 *     RequestTimedOut) map to their documented HTTP codes.
 *  3. UUID validation lives at the boundary.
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
  const stub = { submit: vi.fn(), getStatus: vi.fn(), getResult: vi.fn() };
  return stub as unknown as QueueService & typeof stub;
}

type JwtMock = Pick<JwtService, 'verify'>;
type ApiKeyMock = Pick<ApiKeyService, 'verify'>;

interface AppHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  queueService: ReturnType<typeof makeQueueService>;
}

async function setup(authContext: AuthenticatedContext = JWT_CONTEXT): Promise<AppHandles> {
  const jwt: JwtMock = { verify: vi.fn(async () => authContext) };
  const apiKey: ApiKeyMock = { verify: vi.fn(async () => authContext) };
  const queueService = makeQueueService();
  const app = await buildApp({
    logger: false,
    authServices: { jwtService: jwt, apiKeyService: apiKey },
    queueService,
  });
  return { app, queueService };
}

describe('GET /v1/queue/result/:request_id — happy path (raw pass-through)', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('returns 200 with fal output verbatim — no envelope, no normalization', async () => {
    // Realistic flux response shape: contract is "whatever fal said,
    // we forward". A future change that wraps the body in any way
    // (e.g. `{ data: result.output }`) breaks this test.
    const falOutput = {
      images: [
        {
          url: 'https://v3.fal.media/files/elephant/cat.png',
          width: 1024,
          height: 1024,
          content_type: 'image/png',
        },
      ],
      seed: 12345,
      timings: { inference: 0.523 },
      prompt: 'a cat',
    };
    handles = await setup();
    handles.queueService.getResult.mockResolvedValue({ output: falOutput });

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(falOutput);
    expect(handles.queueService.getResult).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: REQUEST_ID,
        project: JWT_CONTEXT.project,
      }),
    );
  });

  it('passes non-object outputs (arrays, primitives) through unchanged', async () => {
    // Defensive: a model could return an array or scalar JSON. We
    // assert we don't coerce or wrap.
    handles = await setup();
    handles.queueService.getResult.mockResolvedValue({ output: [1, 2, 3] });
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([1, 2, 3]);
  });

  it('API-key auth path: same pass-through, JWT service not consulted', async () => {
    handles = await setup(API_KEY_CONTEXT);
    handles.queueService.getResult.mockResolvedValue({ output: { ok: true } });
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345' },
    });
    expect(res.statusCode).toBe(200);
    expect(handles.queueService.getResult).toHaveBeenCalledWith(
      expect.objectContaining({ project: API_KEY_CONTEXT.project }),
    );
  });
});

describe('GET /v1/queue/result/:request_id — terminal-state errors', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('425 TOO_EARLY when status is still queued/in_progress', async () => {
    // The signal to the client: "this is the right id, just not
    // ready yet, back off per §10.2 schedule and try again."
    handles = await setup();
    handles.queueService.getResult.mockRejectedValue(
      new TooEarlyError('Request not yet complete (status: in_progress)'),
    );
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(425);
    expect(res.json().error.code).toBe('TOO_EARLY');
  });

  it('422 REQUEST_FAILED when fal reports the job failed', async () => {
    // S5 review item 3 consistency: /status surfaces 'failed', and
    // /result reflects that with a typed terminal-state error (not
    // 404, which would suggest "this id never existed").
    handles = await setup();
    handles.queueService.getResult.mockRejectedValue(
      new RequestFailedError('Request abc failed; no result available'),
    );
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('REQUEST_FAILED');
  });

  it('422 REQUEST_TIMED_OUT when we abandoned the request after 1h', async () => {
    handles = await setup();
    handles.queueService.getResult.mockRejectedValue(
      new RequestTimedOutError('Request abc timed out; no result available'),
    );
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('REQUEST_TIMED_OUT');
  });
});

describe('GET /v1/queue/result/:request_id — auth + lookup errors', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('400 VALIDATION for malformed request_id (not a UUID)', async () => {
    handles = await setup();
    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/queue/result/not-a-uuid',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.queueService.getResult).not.toHaveBeenCalled();
  });

  it('404 NOT_FOUND when service reports missing/cross-project', async () => {
    handles = await setup();
    handles.queueService.getResult.mockRejectedValue(new NotFoundError('Request not found'));
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res.statusCode).toBe(404);
    expect(res.json().error.code).toBe('NOT_FOUND');
  });

  it('401 AUTH_FAILED when Authorization header is missing', async () => {
    handles = await setup();
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
    });
    expect(res.statusCode).toBe(401);
    expect(handles.queueService.getResult).not.toHaveBeenCalled();
  });
});

describe('GET /v1/queue/result/:request_id — response info-leak guard', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('happy-path body is exactly result.output — no wrapping, no extras', async () => {
    // Different from submit/status: there's no "allowed keys" envelope
    // here — the route returns whatever fal gave us. The guard is
    // structural: body === result.output (deep equality), no added
    // keys, no parent envelope.
    const falOutput = { images: [{ url: 'x' }], seed: 1 };
    handles = await setup();
    handles.queueService.getResult.mockResolvedValue({ output: falOutput });
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    const body = res.json();
    expect(body).toEqual(falOutput);
    // Specifically: no `output`, no `data`, no envelope wrapping.
    expect(body).not.toHaveProperty('output');
    expect(body).not.toHaveProperty('data');
    expect(body).not.toHaveProperty('result');
  });

  it('terminal-state error bodies still follow the {error: {code,message}} envelope', async () => {
    // The result endpoint flips between "raw fal output" (200) and
    // "standard error envelope" (4xx/5xx). Pin that switch.
    handles = await setup();
    handles.queueService.getResult.mockRejectedValue(new RequestFailedError('Request abc failed'));
    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['error']);
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
  });
});

/**
 * ---------------------------------------------------------------------------
 * Per-ROW provider dispatch.
 *
 * The blocks above mock `QueueService` wholesale — correct for the
 * pass-through / envelope contract, silent on WHICH provider served the
 * bytes. `/v1/queue/result/:id` carries no `provider` either, so the row is
 * the only dispatch input. Below: the REAL `QueueService` behind the real
 * route, a `ProviderRegistry` holding two distinguishable fakes, and
 * assertions on which fake was reached.
 * ---------------------------------------------------------------------------
 */

const PIKA_REQUEST_ID = toRequestId('55555555-5555-5555-5555-555555555555');
const PIKA_STATUS_URL = 'https://api.dev.pika.art/v1/media/jobs/pika-job-abc';
const PIKA_RESPONSE_URL = `${PIKA_STATUS_URL}/content`;
const FIXED_NOW = new Date('2026-05-15T12:00:00.000Z');

/**
 * What Pika's `/content` route actually returned in live testing: a FLAT
 * `{"url": ...}`, not the richer MediaAsset object its schema implies.
 * The gateway is a byte-for-byte proxy precisely so this discrepancy is
 * the client's to handle and never ours to "normalize" — a route that
 * reshaped it would be inventing an API neither vendor documents.
 */
const PIKA_OUTPUT = { url: 'https://cdn.pika.art/media/pika-job-abc.mp4' };

/**
 * Project with a fal key override. Pika has no `resolveProjectKey` by
 * design, so this fal credential must never travel to the pika binding.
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
  acquireResultOutcomeLock: ReturnType<typeof vi.fn>;
};

function makeFakeRepo(): FakeRequestsRepo {
  const stub = {
    findById: vi.fn(async () => null),
    updateStatusAndPolled: vi.fn(async () => true),
    acquireMetricEmitLock: vi.fn(async () => true),
    // Default: this /result call is the first one, so it wins the
    // once-per-request accounting lock.
    acquireResultOutcomeLock: vi.fn(async () => true),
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
    status: 'completed',
    authSource: 'jwt',
    statusUrl: PIKA_STATUS_URL,
    responseUrl: PIKA_RESPONSE_URL,
    providerMetadata: {},
    metricEmittedAt: null,
    resultOutcomeRecordedAt: null,
    createdAt: new Date('2026-05-15T11:59:00.000Z'),
    completedAt: FIXED_NOW,
    lastPolledAt: FIXED_NOW,
    ...overrides,
  };
}

interface DispatchHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  fal: FakeQueueProvider;
  pika: FakeQueueProvider;
  repo: FakeRequestsRepo;
  statsBuffer: { emit: ReturnType<typeof vi.fn> };
}

async function setupDispatch(options: { enablePika?: boolean } = {}): Promise<DispatchHandles> {
  const fal = makeFakeProvider();
  const pika = makeFakeProvider();
  const repo = makeFakeRepo();
  const statsBuffer = { emit: vi.fn(async () => undefined) };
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
      // Wired so the empty-result accounting path is observable —
      // without a buffer `emitEmptyResultEvent` returns immediately.
      statsBuffer,
    }),
  });
  return { app, fal, pika, repo, statsBuffer };
}

/** Total calls across the whole provider surface — "never touched" == 0. */
function totalCalls(provider: FakeQueueProvider): number {
  return (
    provider.submit.mock.calls.length +
    provider.pollStatus.mock.calls.length +
    provider.fetchResult.mock.calls.length
  );
}

describe('GET /v1/queue/result/:request_id — per-ROW provider dispatch (pika)', () => {
  let handles: DispatchHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('fetches a completed pika row through the PIKA binding; fal fake never touched', async () => {
    handles = await setupDispatch();
    handles.repo.findById.mockResolvedValue(makePikaRow());
    handles.pika.fetchResult.mockResolvedValue({ output: PIKA_OUTPUT });

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${PIKA_REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(PIKA_OUTPUT);
    expect(handles.pika.fetchResult).toHaveBeenCalledTimes(1);
    expect(handles.pika.fetchResult).toHaveBeenCalledWith({
      // pika's own env key — never the project's fal override.
      apiKey: 'env-pika-key',
      // Verbatim from the row; the provider re-checks its origin.
      responseUrl: PIKA_RESPONSE_URL,
      signal: undefined,
    });
    expect(totalCalls(handles.fal)).toBe(0);
  });

  it.each([
    ['queued', 425, 'TOO_EARLY'],
    ['in_progress', 425, 'TOO_EARLY'],
    ['failed', 422, 'REQUEST_FAILED'],
    ['timeout', 422, 'REQUEST_TIMED_OUT'],
  ] as const)(
    'pika row in %s → %i %s, decided from the row with no provider call',
    async (status, httpStatus, code) => {
      // Every non-completed terminal state is answered from the stored
      // row. 425 says "right id, come back later"; the two 422s say
      // "right id, this one is over — resubmit, do not retry". None of
      // them may cost an upstream round-trip.
      handles = await setupDispatch();
      handles.repo.findById.mockResolvedValue(makePikaRow({ status }));

      const res = await handles.app.inject({
        method: 'GET',
        url: `/v1/queue/result/${PIKA_REQUEST_ID}`,
        headers: { authorization: 'Bearer eyJ-fake-jwt' },
      });

      expect(res.statusCode).toBe(httpStatus);
      expect(res.json().error.code).toBe(code);
      expect(totalCalls(handles.pika)).toBe(0);
      expect(totalCalls(handles.fal)).toBe(0);
    },
  );

  it('completed → 200 with the raw pika body byte-for-byte', async () => {
    handles = await setupDispatch();
    handles.repo.findById.mockResolvedValue(makePikaRow({ status: 'completed' }));
    handles.pika.fetchResult.mockResolvedValue({ output: PIKA_OUTPUT });

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${PIKA_REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(200);
    // Byte-for-byte, not merely deep-equal: no re-keying, no re-ordering,
    // no envelope. The fal shape (`images[]`) must not be synthesized for
    // a pika payload that simply doesn't have one.
    expect(res.payload).toBe(JSON.stringify(PIKA_OUTPUT));
    const body = res.json();
    expect(body).not.toHaveProperty('images');
    expect(body).not.toHaveProperty('output');
    expect(body).not.toHaveProperty('data');
  });

  it('pika content_moderation on fetch → 422 PROVIDER_CONTENT + empty-result accounting', async () => {
    // The job reached `completed` upstream — it ran, so it was billed —
    // but the fetch yields no media. The `completed` request_events row
    // (with its cost) already exists, so without this second row the
    // "paid for nothing" outcome is invisible per-project.
    const promptEcho = 'no media generated for prompt: a cat wearing a hat';
    handles = await setupDispatch();
    handles.repo.findById.mockResolvedValue(makePikaRow());
    handles.pika.fetchResult.mockRejectedValue(
      new ProviderContentError(promptEcho, { providerErrorType: 'content_moderation' }),
    );

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${PIKA_REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(422);
    expect(res.json().error.code).toBe('PROVIDER_CONTENT');
    // Idempotency: the lock is what keeps a client polling /result in a
    // loop from emitting one accounting row per poll.
    expect(handles.repo.acquireResultOutcomeLock).toHaveBeenCalledWith(PIKA_REQUEST_ID);
    expect(handles.statsBuffer.emit).toHaveBeenCalledTimes(1);
    const event = handles.statsBuffer.emit.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      provider: 'pika',
      model: 'pika/pika-2.5/image-to-video',
      // Distinguishes this row from a submit-failure row in the history
      // table — both are status:'failed'.
      endpoint: '/v1/queue/result',
      status: 'failed',
      httpStatus: 422,
      // The billed cost lives on the earlier `completed` row; repeating
      // it here would double-count project spend.
      costUsd: null,
      errorCode: 'content_moderation',
      // EMPTY on purpose (CLAUDE.md §6.3): the provider's diagnostic text
      // can echo the prompt, so it stays in server logs only.
      errorMessage: '',
    });
    expect(JSON.stringify(event)).not.toContain('a cat wearing a hat');
    expect(totalCalls(handles.fal)).toBe(0);
  });

  it('400 VALIDATION when the row names a provider this deployment no longer serves', async () => {
    // Same deployment-skew case as the status route, and the same answer:
    // the label is unknown HERE, which is a 4xx about this gateway's
    // configuration — not an upstream fault (5xx) and not a missing
    // request (404).
    handles = await setupDispatch({ enablePika: false });
    handles.repo.findById.mockResolvedValue(makePikaRow());

    const res = await handles.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${PIKA_REQUEST_ID}`,
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(400);
    expect(res.statusCode).toBeLessThan(500);
    expect(res.statusCode).not.toBe(404);
    const body = res.json();
    expect(body.error.code).toBe('VALIDATION');
    expect(body.error.message).toContain('pika');
    expect(body.error.message).toContain('fal');
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
    // Never fall back to the one binding we still have — that would
    // fetch a pika job id from fal.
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
import { ProviderContentError } from '@ai-gateway/shared';
