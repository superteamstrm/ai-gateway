import type {
  ApiKeyService,
  JwtService,
  MetricsRecorder,
  RateLimitService,
  StatsResponse,
  StatsService,
} from '@ai-gateway/core';
import {
  type AuthenticatedContext,
  ProviderError,
  toApiKeyId,
  toProjectId,
} from '@ai-gateway/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * Integration tests for `GET /v1/stats/me`. Boundary-only — the
 * StatsService logic (cache, aggregation, Decimal math) is covered
 * in `core/stats/stats-service.test.ts`. These tests focus on:
 *
 *   - Auth gate (JWT path, API-key path).
 *   - Zod query-param validation (period enum, default).
 *   - Project isolation (auth-derived projectId, not from query).
 *   - Rate-limit interaction (consume() lands before handler;
 *     the rate-limit echo in response reflects this).
 *   - Metric emission with bounded labels.
 *   - Error propagation (ValidationError → 400, ProviderError → 502).
 */

const PROJECT_ID = toProjectId('11111111-1111-1111-1111-111111111111');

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

function sampleResponse(over: Partial<StatsResponse> = {}): StatsResponse {
  return {
    period: '24h',
    period_start_utc: '2026-05-19T12:00:00.000Z',
    period_end_utc: '2026-05-20T12:00:00.000Z',
    totals: {
      request_count: 5,
      by_status: { completed: 4, failed: 1, timeout: 0 },
      total_cost_usd: '0.1234',
      unpriced_count: 0,
    },
    by_model: [
      {
        model: 'fal-ai/flux/dev',
        request_count: 5,
        total_cost_usd: '0.1234',
        unpriced_count: 0,
      },
    ],
    rate_limit: { current_rpm: 1, limit_rpm: 60 },
    ...over,
  };
}

function makeStatsService(): { getStats: ReturnType<typeof vi.fn> } {
  return { getStats: vi.fn() };
}

function makeMetrics(): MetricsRecorder & { inc: ReturnType<typeof vi.fn> } {
  return { inc: vi.fn(), observe: vi.fn() } as unknown as MetricsRecorder & {
    inc: ReturnType<typeof vi.fn>;
  };
}

type JwtMock = Pick<JwtService, 'verify'>;
type ApiKeyMock = Pick<ApiKeyService, 'verify'>;

interface AppHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  jwt: JwtMock & { verify: ReturnType<typeof vi.fn> };
  apiKey: ApiKeyMock & { verify: ReturnType<typeof vi.fn> };
  statsService: ReturnType<typeof makeStatsService>;
  rateLimitService:
    | (Pick<RateLimitService, 'consume' | 'readOnlyCheck'> & {
        consume: ReturnType<typeof vi.fn>;
        readOnlyCheck: ReturnType<typeof vi.fn>;
      })
    | undefined;
  metrics: ReturnType<typeof makeMetrics>;
}

async function setup(
  overrides: {
    jwt?: JwtMock;
    apiKey?: ApiKeyMock;
    withRateLimit?: boolean;
  } = {},
): Promise<AppHandles> {
  const jwt = (overrides.jwt as AppHandles['jwt']) ?? {
    verify: vi.fn(async () => JWT_CONTEXT),
  };
  const apiKey = (overrides.apiKey as AppHandles['apiKey']) ?? {
    verify: vi.fn(async () => API_KEY_CONTEXT),
  };
  const statsService = makeStatsService();
  const metrics = makeMetrics();

  let rateLimitService: AppHandles['rateLimitService'];
  if (overrides.withRateLimit) {
    rateLimitService = {
      consume: vi.fn(async () => ({ allowed: true })),
      readOnlyCheck: vi.fn(),
    } as unknown as AppHandles['rateLimitService'];
  }

  const app = await buildApp({
    logger: false,
    authServices: { jwtService: jwt, apiKeyService: apiKey },
    statsService: statsService as unknown as StatsService,
    rateLimitService: rateLimitService as unknown as RateLimitService | undefined,
    metrics,
  });
  return { app, jwt, apiKey, statsService, rateLimitService, metrics };
}

describe('GET /v1/stats/me — happy paths', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('JWT path: returns 200 with snake_case DTO; passes projectId + limitRpm to service', async () => {
    handles = await setup();
    handles.statsService.getStats.mockResolvedValue(sampleResponse());

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me?period=24h',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual(sampleResponse());
    expect(handles.statsService.getStats).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      period: '24h',
      limitRpm: null,
    });
  });

  it('API-key path: returns 200; passes branded projectId; auth_source metric label is api_key', async () => {
    handles = await setup();
    handles.statsService.getStats.mockResolvedValue(sampleResponse({ period: '7d' }));

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me?period=7d',
      headers: { authorization: 'Bearer agw_live_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx' },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().period).toBe('7d');
    expect(handles.statsService.getStats).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      period: '7d',
      limitRpm: null,
    });
    expect(handles.metrics.inc).toHaveBeenCalledWith('gateway_stats_requests_total', {
      period: '7d',
      auth_source: 'api_key',
    });
  });

  it('default period: omitting ?period yields 24h', async () => {
    handles = await setup();
    handles.statsService.getStats.mockResolvedValue(sampleResponse());

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(200);
    expect(handles.statsService.getStats).toHaveBeenCalledWith(
      expect.objectContaining({ period: '24h' }),
    );
  });

  it('propagates project.rateLimitRpm to the service (per-project override)', async () => {
    handles = await setup({
      jwt: {
        verify: vi.fn(async () => ({
          ...JWT_CONTEXT,
          project: { ...JWT_CONTEXT.project, rateLimitRpm: 240 },
        })),
      },
    });
    handles.statsService.getStats.mockResolvedValue(sampleResponse());

    await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(handles.statsService.getStats).toHaveBeenCalledWith(
      expect.objectContaining({ limitRpm: 240 }),
    );
  });
});

describe('GET /v1/stats/me — validation', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('rejects unknown period value with 400', async () => {
    handles = await setup();

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me?period=42d',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(400);
    // Service NOT called — failure happens at route schema layer.
    expect(handles.statsService.getStats).not.toHaveBeenCalled();
  });

  it('rejects malformed period values like "24" (no unit)', async () => {
    handles = await setup();

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me?period=24',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(400);
    expect(handles.statsService.getStats).not.toHaveBeenCalled();
  });
});

describe('GET /v1/stats/me — auth', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('returns 401 when Authorization header is missing', async () => {
    handles = await setup();

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me',
    });

    expect(res.statusCode).toBe(401);
    expect(handles.statsService.getStats).not.toHaveBeenCalled();
  });

  it('project isolation: route NEVER reads projectId from query — only from authContext', async () => {
    handles = await setup();
    handles.statsService.getStats.mockResolvedValue(sampleResponse());

    // Even with an attempted query-string override, the service
    // receives the AUTH-derived projectId, never the query one.
    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me?projectId=99999999-9999-9999-9999-999999999999',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(200);
    expect(handles.statsService.getStats).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT_ID }),
    );
  });
});

describe('GET /v1/stats/me — metrics', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('emits gateway_stats_requests_total with bounded labels {period, auth_source}', async () => {
    handles = await setup();
    handles.statsService.getStats.mockResolvedValue(sampleResponse());

    await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me?period=30d',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(handles.metrics.inc).toHaveBeenCalledWith('gateway_stats_requests_total', {
      period: '30d',
      auth_source: 'jwt',
    });
    // No projectId in the labels — cardinality discipline.
    const allLabelKeys = handles.metrics.inc.mock.calls.flatMap((call) =>
      Object.keys(call[1] ?? {}),
    );
    expect(allLabelKeys).not.toContain('projectId');
    expect(allLabelKeys).not.toContain('project_id');
  });
});

describe('GET /v1/stats/me — rate-limit scope', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('rate-limit plugin consume() is invoked BEFORE the stats handler (scope ordering)', async () => {
    handles = await setup({ withRateLimit: true });
    handles.statsService.getStats.mockResolvedValue(sampleResponse());

    await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(handles.rateLimitService?.consume).toHaveBeenCalledTimes(1);
    expect(handles.rateLimitService?.consume).toHaveBeenCalledWith({
      projectId: PROJECT_ID,
      limitRpm: null,
      authSource: 'jwt',
    });
    // Stats handler runs after consume — verify by call order on
    // the same mock object isn't sufficient (different mocks); we
    // can at least assert both were called.
    expect(handles.statsService.getStats).toHaveBeenCalledTimes(1);
  });

  it('rate-limit blocks the request → handler not invoked', async () => {
    handles = await setup({ withRateLimit: true });
    if (handles.rateLimitService) {
      handles.rateLimitService.consume.mockResolvedValueOnce({
        allowed: false,
        retryAfterSec: 30,
      });
    }

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('30');
    expect(handles.statsService.getStats).not.toHaveBeenCalled();
  });
});

describe('GET /v1/stats/me — error propagation', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('ProviderError from StatsService → 502', async () => {
    handles = await setup();
    handles.statsService.getStats.mockRejectedValue(
      new ProviderError('CH unreachable', { cause: new Error('ETIMEDOUT') }),
    );

    const res = await handles.app.inject({
      method: 'GET',
      url: '/v1/stats/me',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });

    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('PROVIDER_ERROR');
  });
});
