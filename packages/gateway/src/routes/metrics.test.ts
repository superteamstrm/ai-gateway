import {
  type ApiKeyService,
  type JwtService,
  type RateLimitService,
  createPrometheusMetricsRecorder,
} from '@ai-gateway/core';
import { type AuthenticatedContext, toProjectId } from '@ai-gateway/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../app.js';

/**
 * Integration tests for `GET /metrics`. Verify:
 *
 *   - 200 + Prometheus text exposition Content-Type.
 *   - Response body contains known schema metric names (zero-baseline).
 *   - Counter increments are reflected in subsequent scrapes.
 *   - Performance budget: < 100 ms scrape time per §11.6.
 *   - Endpoint bypasses auth — no Authorization header required.
 *   - Endpoint bypasses rate-limit — repeated scrapes don't trigger
 *     the rate-limit plugin even when one is registered for `/v1/*`.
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
  userId: 'user-1',
};

interface AppHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  registry: ReturnType<typeof createPrometheusMetricsRecorder>['registry'];
  recorder: ReturnType<typeof createPrometheusMetricsRecorder>['recorder'];
  rateLimitConsume?: ReturnType<typeof vi.fn>;
  jwtVerify?: ReturnType<typeof vi.fn>;
}

async function setup(opts: { withRateLimit?: boolean } = {}): Promise<AppHandles> {
  // Omit `registry` → factory creates a fresh one. Keeps prom-client
  // out of the gateway-package import surface (only @ai-gateway/core
  // depends on it; the gateway just uses the bundle types).
  const bundle = createPrometheusMetricsRecorder({
    collectNodeDefaults: false,
  });
  const handles: AppHandles = {
    app: undefined as unknown as AppHandles['app'],
    registry: bundle.registry,
    recorder: bundle.recorder,
  };
  const appOpts: Parameters<typeof buildApp>[0] = {
    logger: false,
    metricsRegistry: bundle.registry,
  };
  if (opts.withRateLimit) {
    // Register auth + rate-limit so the /v1 scope mounts. We keep
    // refs to the mocks so the bypass test can assert .toHaveBeenCalled
    // counts AFTER scrapes — proves `/metrics` skipped the scope.
    const jwtVerify = vi.fn(async () => JWT_CONTEXT);
    const apiKeyVerify = vi.fn(async () => JWT_CONTEXT);
    const consume = vi.fn(async () => ({ allowed: true }));
    const jwt: Pick<JwtService, 'verify'> = { verify: jwtVerify };
    const apiKey: Pick<ApiKeyService, 'verify'> = { verify: apiKeyVerify };
    const rateLimitService = {
      consume,
      readOnlyCheck: vi.fn(),
    } as unknown as RateLimitService;
    appOpts.authServices = { jwtService: jwt, apiKeyService: apiKey };
    appOpts.rateLimitService = rateLimitService;
    handles.rateLimitConsume = consume;
    handles.jwtVerify = jwtVerify;
  }
  handles.app = await buildApp(appOpts);
  return handles;
}

describe('GET /metrics', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('returns 200 with Prometheus text/plain content-type', async () => {
    handles = await setup();

    const res = await handles.app.inject({ method: 'GET', url: '/metrics' });

    expect(res.statusCode).toBe(200);
    // prom-client serves: 'text/plain; version=0.0.4; charset=utf-8'.
    expect(res.headers['content-type']).toMatch(/^text\/plain/);
    expect(res.headers['content-type']).toContain('version=');
    expect(res.headers['content-type']).toContain('charset=utf-8');
  });

  it('body carries every schema metric as TYPE declaration (zero baseline)', async () => {
    handles = await setup();

    const res = await handles.app.inject({ method: 'GET', url: '/metrics' });
    const text = res.body;

    // Spot-check each category (gateway / core / worker / histogram).
    expect(text).toContain('# TYPE gateway_requests_submitted_total counter');
    expect(text).toContain('# TYPE gateway_request_duration_seconds histogram');
    expect(text).toContain('# TYPE pricing_unpriced_total counter');
    expect(text).toContain('# TYPE worker_stats_written_total counter');
    expect(text).toContain('# TYPE worker_jobs_duration_seconds histogram');
  });

  it('counter inc is reflected in the next /metrics scrape', async () => {
    handles = await setup();

    handles.recorder.inc('pricing_unpriced_total', { provider: 'fal' });
    handles.recorder.inc('pricing_unpriced_total', { provider: 'fal' });
    handles.recorder.inc('pricing_unpriced_total', { provider: 'fal' });

    const res = await handles.app.inject({ method: 'GET', url: '/metrics' });

    expect(res.body).toContain('pricing_unpriced_total{provider="fal"} 3');
  });

  it('histogram observe is reflected as bucket + _sum + _count series', async () => {
    handles = await setup();

    handles.recorder.observe('gateway_request_duration_seconds', 0.3, {
      provider: 'fal',
      status: 'completed',
    });

    const res = await handles.app.inject({ method: 'GET', url: '/metrics' });
    const text = res.body;

    expect(text).toMatch(
      /gateway_request_duration_seconds_bucket\{le="0\.5",provider="fal",status="completed"\}\s+1/,
    );
    expect(text).toMatch(
      /gateway_request_duration_seconds_count\{provider="fal",status="completed"\}\s+1/,
    );
  });

  it('scrape completes in well under 100ms (perf budget §11.6)', async () => {
    handles = await setup();

    // Plant a representative load — every counter incremented once
    // so all known label combos materialize and the serializer does
    // non-trivial work.
    handles.recorder.inc('gateway_requests_submitted_total', {
      provider: 'fal',
      auth_source: 'jwt',
    });
    handles.recorder.inc('gateway_requests_total', {
      provider: 'fal',
      status: 'completed',
      auth_source: 'jwt',
    });
    for (const period of ['24h', '7d', '30d']) {
      handles.recorder.inc('gateway_stats_cache_hits_total', { period });
      handles.recorder.inc('gateway_stats_cache_misses_total', { period });
    }
    handles.recorder.observe('gateway_request_duration_seconds', 0.5, {
      provider: 'fal',
      status: 'completed',
    });

    const t0 = performance.now();
    const res = await handles.app.inject({ method: 'GET', url: '/metrics' });
    const elapsed = performance.now() - t0;

    expect(res.statusCode).toBe(200);
    // 100ms is the §11.6 budget; we expect ~5-15ms in practice. CI
    // jitter could push it higher — we assert against a generous
    // upper bound that still catches order-of-magnitude regressions.
    expect(elapsed).toBeLessThan(100);
  });

  it('endpoint requires NO Authorization header (Prometheus scrapers have no JWT)', async () => {
    handles = await setup();

    // No `authorization` header — would fail under auth plugin.
    const res = await handles.app.inject({ method: 'GET', url: '/metrics' });

    expect(res.statusCode).toBe(200);
  });

  it('rate-limit + auth plugins do NOT fire on /metrics even when registered for /v1', async () => {
    handles = await setup({ withRateLimit: true });

    // Hammer /metrics — repeated scrapes should never touch the
    // `/v1` scope's onRequest hooks.
    for (let i = 0; i < 5; i += 1) {
      const res = await handles.app.inject({ method: 'GET', url: '/metrics' });
      expect(res.statusCode).toBe(200);
    }

    // The smoking gun: neither auth.verify nor rate-limit.consume
    // was invoked. (Fastify mounts hooks per-scope via
    // `register({ prefix: '/v1' }, ...)`; only requests matching a
    // route INSIDE the scope trigger the hooks. The `/metrics`
    // route is OUTSIDE the scope.)
    expect(handles.jwtVerify).not.toHaveBeenCalled();
    expect(handles.rateLimitConsume).not.toHaveBeenCalled();
  });
});
