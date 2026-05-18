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
