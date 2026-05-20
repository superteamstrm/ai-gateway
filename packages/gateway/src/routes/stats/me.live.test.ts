import {
  type AuthenticatedContext,
  RateLimitService,
  StatsService,
  createRedisClient,
  createStatsRepo,
  noopMetricsRecorder,
} from '@ai-gateway/core';
import {
  type ClickHouseConnection,
  connectTestClickHouse,
  truncateAllClickHouseTables,
} from '@ai-gateway/core';
import type { MetricsRecorder } from '@ai-gateway/core';
import { toProjectId } from '@ai-gateway/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * Live end-to-end smoke for `GET /v1/stats/me`.
 *
 * Real ClickHouse + real Redis + real Postgres-free assembly
 * (the route doesn't need Postgres — auth services are mocked, so
 * the projects table isn't read). The test catches DI / wiring
 * bugs that unit + integration tests miss:
 *
 *   - StatsService constructed with real repo wiring sees the
 *     SAME `request_events` shape the writer emits (round-trip
 *     via `toClickHouseTimestamp`).
 *   - Real Redis correctly stores + returns the JSON-encoded
 *     response within the 60 s TTL.
 *   - Real RateLimitService.consume() lands the ZSET entry
 *     BEFORE readOnlyCheck reads — the response's
 *     `rate_limit.current_rpm` is `1` (this request counts).
 *
 * Gated by `FAL_LIVE_TEST=1` like other live tests in this repo,
 * even though this one doesn't hit fal. The gate keeps the
 * default `pnpm test` run fast and infra-free.
 *
 * Required env:
 *   - `FAL_LIVE_TEST=1` — opt-in switch.
 *   - `CLICKHOUSE_TEST_URL` — real CH (docker-compose default
 *     works; uses `gateway_test` DB).
 *   - `REDIS_URL` — real Redis (docker-compose default works).
 */

const LIVE_ENABLED = process.env.FAL_LIVE_TEST === '1';
const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;
const REDIS_URL = process.env.REDIS_URL ?? '';

function assertEnv(): void {
  const missing: string[] = [];
  if (!CLICKHOUSE_TEST_URL) missing.push('CLICKHOUSE_TEST_URL');
  if (!REDIS_URL) missing.push('REDIS_URL');
  if (missing.length === 0) return;
  throw new Error(
    `FAL_LIVE_TEST=1 requires CLICKHOUSE_TEST_URL + REDIS_URL. Missing: ${missing.join(', ')}.`,
  );
}

const PROJECT_ID = toProjectId('77777777-7777-7777-7777-777777777777');

const TEST_CONTEXT: AuthenticatedContext = {
  project: {
    id: PROJECT_ID,
    name: 'live-stats-test',
    firebaseAud: null,
    status: 'active',
    falApiKey: null,
    // Tight limit to keep `rate_limit.limit_rpm` distinct from
    // the service default (60), proving the project override
    // path is wired end-to-end.
    rateLimitRpm: 120,
  },
  source: 'jwt',
  userId: 'live-test-user',
};

function buildEventRow(over: {
  ts: string;
  cost_usd?: string | null;
  status?: string;
  model?: string;
}): Record<string, unknown> {
  const costUsd: string | null = 'cost_usd' in over ? over.cost_usd ?? null : '0.0250';
  return {
    ts: over.ts.replace('T', ' ').replace(/Z$/, ''),
    project_id: PROJECT_ID,
    project_name: 'live-stats-test',
    provider: 'fal',
    model: over.model ?? 'fal-ai/flux/dev',
    endpoint: '/v1/queue/submit',
    status: over.status ?? 'completed',
    http_status: 200,
    latency_ms: 1200,
    request_bytes: 0,
    response_bytes: 0,
    num_images_input: 0,
    num_images_output: 1,
    cost_usd: costUsd,
    cost_unit: 'image',
    is_unpriced: costUsd === null ? 1 : 0,
    auth_source: 'jwt',
    fal_request_id: `fal-req-${Math.random().toString(36).slice(2)}`,
    error_code: '',
    error_message: '',
  };
}

interface MetricsSpy extends MetricsRecorder {
  inc: ReturnType<typeof vi.fn>;
}

function makeMetrics(): MetricsSpy {
  return {
    inc: vi.fn(),
    observe: vi.fn(),
  } as unknown as MetricsSpy;
}

const describeFn = LIVE_ENABLED ? describe : describe.skip;

describeFn('/v1/stats/me (live, FAL_LIVE_TEST=1, real CH + Redis)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let ch: ClickHouseConnection;
  let redis: ReturnType<typeof createRedisClient>;
  let metrics: MetricsSpy;

  beforeAll(async () => {
    assertEnv();
    ch = connectTestClickHouse();
    redis = createRedisClient({ url: REDIS_URL });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    if (redis) {
      // Wipe the stats cache keys we created so the next test
      // run starts fresh. Targeted DELs only — do not flushall
      // (other test suites share this Redis instance).
      await redis.del(`stats:${PROJECT_ID}:24h`);
      await redis.del(`stats:${PROJECT_ID}:7d`);
      await redis.del(`stats:${PROJECT_ID}:30d`);
      await redis.del(`ratelimit:${PROJECT_ID}`);
      await redis.quit();
    }
    if (ch) {
      await ch.close();
    }
  });

  beforeEach(async () => {
    // Both CH and Redis must be empty for deterministic shape
    // assertions. truncateAllClickHouseTables wipes
    // `request_events`; the cache + ratelimit DELs match the
    // pre-/postcondition the StatsService expects.
    await truncateAllClickHouseTables(ch);
    await redis.del(`stats:${PROJECT_ID}:24h`);
    await redis.del(`stats:${PROJECT_ID}:7d`);
    await redis.del(`stats:${PROJECT_ID}:30d`);
    await redis.del(`ratelimit:${PROJECT_ID}`);

    const statsRepo = createStatsRepo({ clickhouse: ch.client });
    const rateLimitService = new RateLimitService({ redis });
    metrics = makeMetrics();
    const statsService = new StatsService({
      statsRepo,
      rateLimitService,
      redis,
      metrics: noopMetricsRecorder,
    });

    app = await buildApp({
      logger: false,
      authServices: {
        jwtService: { verify: vi.fn(async () => TEST_CONTEXT) },
        apiKeyService: { verify: vi.fn(async () => TEST_CONTEXT) },
      },
      rateLimitService,
      statsService,
      metrics,
    });
  });

  it('full pipeline: insert events → first call queries CH → second call hits cache', async () => {
    // Seed a deterministic mix of events inside the 24h window.
    // `now - 1h` is comfortably inside any of the period windows.
    const nowIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    await ch.client.insert({
      table: 'request_events',
      format: 'JSONEachRow',
      values: [
        buildEventRow({ ts: nowIso, model: 'fal-ai/flux/dev', cost_usd: '0.0500' }),
        buildEventRow({ ts: nowIso, model: 'fal-ai/flux/dev', cost_usd: '0.0500' }),
        buildEventRow({
          ts: nowIso,
          model: 'fal-ai/flux/schnell',
          cost_usd: '0.0100',
        }),
        buildEventRow({
          ts: nowIso,
          model: 'fal-ai/flux/schnell',
          status: 'failed',
          cost_usd: '0.0100',
        }),
        // An unpriced event — should count toward unpriced_count
        // but contribute 0 to total_cost_usd.
        buildEventRow({ ts: nowIso, model: 'fal-ai/unknown', cost_usd: null }),
      ],
    });
    // CH may buffer the INSERT briefly; force a flush by issuing
    // a sync SELECT before the route call.
    await ch.client.query({
      query: 'SELECT count() FROM request_events WHERE project_id = {p:String}',
      query_params: { p: PROJECT_ID },
      format: 'JSON',
    });

    // ---- First call: should be a cache miss → live CH query.
    const res1 = await app.inject({
      method: 'GET',
      url: '/v1/stats/me?period=24h',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res1.statusCode).toBe(200);
    const body1 = res1.json();

    expect(body1.period).toBe('24h');
    expect(body1.totals.request_count).toBe(5);
    expect(body1.totals.by_status.completed).toBe(4);
    expect(body1.totals.by_status.failed).toBe(1);
    expect(body1.totals.by_status.timeout).toBe(0);
    expect(body1.totals.unpriced_count).toBe(1);
    // 2 × 0.0500 + 2 × 0.0100 = 0.1200. Unpriced row excluded.
    expect(body1.totals.total_cost_usd).toBe('0.1200');

    // by_model: top 3 distinct models, sorted DESC by request_count.
    expect(body1.by_model[0].model).toBe('fal-ai/flux/dev');
    expect(body1.by_model[0].request_count).toBe(2);
    expect(body1.by_model[0].total_cost_usd).toBe('0.1000');

    // Rate limit: consume() landed before readOnlyCheck → count is 1.
    // limit_rpm reflects the project override (120), not the service default.
    expect(body1.rate_limit).toEqual({ current_rpm: 1, limit_rpm: 120 });

    // Route-level entry counter fired once for this request.
    expect(metrics.inc).toHaveBeenCalledWith('gateway_stats_requests_total', {
      period: '24h',
      auth_source: 'jwt',
    });

    // Verify the cache key got written.
    const cached = await redis.get(`stats:${PROJECT_ID}:24h`);
    expect(cached).not.toBeNull();
    expect(JSON.parse(cached as string).period).toBe('24h');

    // ---- Second call: should hit the cache. Same response body
    // (modulo rate_limit echo, which advances by 1 only because
    // consume() landed another ZSET entry — but cache short-circuits
    // BEFORE readOnlyCheck runs, so the cached rate_limit is what
    // we get back).
    const res2 = await app.inject({
      method: 'GET',
      url: '/v1/stats/me?period=24h',
      headers: { authorization: 'Bearer eyJ-fake-jwt' },
    });
    expect(res2.statusCode).toBe(200);
    const body2 = res2.json();
    // Identical body — cache returns the same JSON.
    expect(body2).toEqual(body1);

    // Second `gateway_stats_requests_total` increment is the route
    // counter; the route ALWAYS fires regardless of cache outcome.
    expect(
      metrics.inc.mock.calls.filter(
        (call) =>
          call[0] === 'gateway_stats_requests_total' && call[1]?.period === '24h',
      ).length,
    ).toBe(2);
  }, 30_000);
});
