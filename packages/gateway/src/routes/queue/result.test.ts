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
