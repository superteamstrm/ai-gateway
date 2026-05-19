import {
  type ProjectId,
  type ProjectSummary,
  type RequestId,
  systemClock,
  toProjectId,
} from '@ai-gateway/shared';
import { eq } from 'drizzle-orm';
import RedisMock from 'ioredis-mock';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../cache/client.js';
import {
  type ClickHouseConnection,
  connectTestClickHouse,
  truncateAllClickHouseTables,
} from '../clickhouse/index.js';
import { projects } from '../db/schema/projects.js';
import { requests } from '../db/schema/requests.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type {
  QueueFetchResultInput,
  QueuePollStatusInput,
  QueueProvider,
  QueueStatusResult,
  QueueSubmitInput,
} from '../providers/types.js';
import { createRequestsRepo } from '../repositories/requests-repo.js';
import type { RequestEvent } from '../stats/types.js';
import { ClickHouseStatsWriter } from '../stats/writer.js';
import { FlushStatsJob } from './flush-stats-job.js';
import { PollStaleJobsJob } from './poll-stale-jobs-job.js';

/**
 * Stage 8 C6 — end-to-end integration tests for the two worker jobs
 * against real Postgres / Redis (mocked via ioredis-mock per the
 * existing writer.test.ts convention) / ClickHouse.
 *
 * What this file covers that the unit tests don't:
 *
 *   - FlushStatsJob round-trips real RequestEvent JSON through a
 *     real ClickHouseStatsWriter into a real ClickHouse table, then
 *     verifies the rows match.
 *   - PollStaleJobsJob runs against a real requests table:
 *     findStaleInFlight does the real JOIN, updateStatusAndPolled
 *     runs real UPDATEs, acquireMetricEmitLock exercises the real
 *     atomic UPDATE pattern. The race-test pin from the unit suite
 *     is necessary; this confirms it under the real Postgres MVCC
 *     contention model too.
 *
 * Skipped when CLICKHOUSE_TEST_URL or POSTGRES_TEST_URL aren't set.
 */

const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;
const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;
const skip = !CLICKHOUSE_TEST_URL || !POSTGRES_TEST_URL;

function makeLogger(): Logger & {
  trace: ReturnType<typeof vi.fn>;
  debug: ReturnType<typeof vi.fn>;
  info: ReturnType<typeof vi.fn>;
  warn: ReturnType<typeof vi.fn>;
  error: ReturnType<typeof vi.fn>;
  fatal: ReturnType<typeof vi.fn>;
  child: ReturnType<typeof vi.fn>;
} {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockImplementation(() => logger);
  return logger as Logger & typeof logger;
}

function makeMetrics(): MetricsRecorder & {
  inc: ReturnType<typeof vi.fn>;
  observe: ReturnType<typeof vi.fn>;
} {
  return { inc: vi.fn(), observe: vi.fn() };
}

function makeEvent(overrides: Partial<RequestEvent> = {}): RequestEvent {
  return {
    ts: '2026-05-19T10:00:00.000Z',
    projectId: '11111111-1111-1111-1111-111111111111',
    projectName: 'test',
    provider: 'fal',
    model: 'fal-ai/flux/dev',
    endpoint: '/v1/queue/submit',
    status: 'completed',
    httpStatus: 200,
    latencyMs: 1000,
    requestBytes: 0,
    responseBytes: 0,
    costUnit: 'image',
    costUsd: '0.01',
    isUnpriced: 0,
    authSource: 'jwt',
    falRequestId: 'fal-req-1',
    ...overrides,
  };
}

/**
 * Pre-built stub provider for PollStaleJobsJob tests — caller picks
 * the status it should return on `pollStatus`. Throws on submit /
 * fetchResult because neither is exercised by the sweeper.
 */
function makeStubProvider(result: QueueStatusResult | Error): {
  provider: QueueProvider;
  pollStatus: ReturnType<typeof vi.fn>;
} {
  const pollStatus = vi.fn(async (_input: QueuePollStatusInput) => {
    if (result instanceof Error) throw result;
    return result;
  });
  return {
    provider: {
      pollStatus,
      submit: vi.fn(async (_i: QueueSubmitInput) => {
        throw new Error('not exercised');
      }),
      fetchResult: vi.fn(async (_i: QueueFetchResultInput) => {
        throw new Error('not exercised');
      }),
    },
    pollStatus,
  };
}

describe.skipIf(skip)('Stage 8 — FlushStatsJob (integration, real CH + ioredis-mock)', () => {
  let connection: ClickHouseConnection;
  let redis: RedisClient;
  let writer: ClickHouseStatsWriter;
  let job: FlushStatsJob;
  let metrics: ReturnType<typeof makeMetrics>;
  let logger: ReturnType<typeof makeLogger>;

  beforeAll(() => {
    connection = connectTestClickHouse();
  });

  afterAll(async () => {
    await connection.close();
  });

  beforeEach(async () => {
    await truncateAllClickHouseTables(connection);
    redis = new RedisMock() as unknown as RedisClient;
    await redis.flushall();
    metrics = makeMetrics();
    logger = makeLogger();
    writer = new ClickHouseStatsWriter({
      redis,
      clickhouse: connection.client,
      metrics,
      logger,
      batchSize: 10,
    });
    job = new FlushStatsJob({ writer, logger, maxIterations: 100 });
  });

  afterEach(async () => {
    if (redis) await redis.quit();
  });

  async function countEventsInCh(): Promise<number> {
    const rs = await connection.client.query({
      query: 'SELECT count() AS c FROM request_events',
      format: 'JSONEachRow',
    });
    const rows = (await rs.json()) as Array<{ c: string }>;
    return Number(rows[0]?.c ?? 0);
  }

  it('empty buffer → status=skipped, no CH writes', async () => {
    const result = await job.run();
    expect(result.status).toBe('skipped');
    expect(result.details).toMatchObject({ reason: 'empty_buffer' });
    expect(await countEventsInCh()).toBe(0);
  });

  it('25 events with batchSize=10 → 3 drains → status=success, 25 rows in CH', async () => {
    for (let i = 0; i < 25; i++) {
      await redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: `req-${i}` })));
    }
    const result = await job.run();
    expect(result.status).toBe('success');
    // 3 drains: 10 + 10 + 5, plus a 4th to discover empty buffer.
    expect(result.details).toMatchObject({
      drainCount: 4,
      written: 25,
      reEnqueued: 0,
      lost: 0,
    });
    expect(await countEventsInCh()).toBe(25);
  });

  it('maxIterations=2 cap → partial, remaining events stay in Redis for next tick', async () => {
    // 25 events, batchSize=10, maxIterations=2 → drains 10 + 10,
    // truncates with 5 left in Redis.
    for (let i = 0; i < 25; i++) {
      await redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: `req-${i}` })));
    }
    const capped = new FlushStatsJob({ writer, logger, maxIterations: 2 });
    const result = await capped.run();
    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({
      drainCount: 2,
      written: 20,
      truncatedByIterations: true,
    });
    expect(await countEventsInCh()).toBe(20);
    // Remainder still in Redis for the next tick.
    expect(await redis.llen('stats:buffer')).toBe(5);
  });
});

describe.skipIf(skip)('Stage 8 — PollStaleJobsJob (integration, real Postgres)', () => {
  let db: TestDbClient;
  let projectA: ProjectId;
  let projectAStuff: ProjectSummary;

  beforeAll(() => {
    db = connectTestDb();
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    const inserted = await db.db
      .insert(projects)
      .values([{ name: 'A' }])
      .returning({ id: projects.id });
    if (!inserted[0]) throw new Error('seed');
    projectA = toProjectId(inserted[0].id);
    projectAStuff = {
      id: projectA,
      name: 'A',
      falApiKey: null,
      status: 'active',
      rateLimitRpm: null,
    } satisfies ProjectSummary;
    // Use projectAStuff to avoid unused-var lint; tests build on top.
    void projectAStuff;
  });

  async function insertStaleRow(opts: {
    createdAt: Date;
    status?: 'queued' | 'in_progress';
    lastPolledAt?: Date | null;
  }): Promise<RequestId> {
    const repo = createRequestsRepo(db);
    const inserted = await repo.insert({
      projectId: projectA,
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      externalId: 'ext-1',
      status: opts.status ?? 'queued',
      authSource: 'jwt',
      statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/x/status',
      responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/x',
    });
    if (opts.createdAt || opts.lastPolledAt !== undefined) {
      await db.db
        .update(requests)
        .set({
          ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
          ...(opts.lastPolledAt !== undefined ? { lastPolledAt: opts.lastPolledAt } : {}),
        })
        .where(eq(requests.id, inserted.id));
    }
    return inserted.id as RequestId;
  }

  async function fetchRequest(id: RequestId): Promise<{
    status: string;
    completedAt: Date | null;
    metricEmittedAt: Date | null;
  } | null> {
    const rows = await db.db
      .select({
        status: requests.status,
        completedAt: requests.completedAt,
        metricEmittedAt: requests.metricEmittedAt,
      })
      .from(requests)
      .where(eq(requests.id, id))
      .limit(1);
    return rows[0] ?? null;
  }

  it('terminal upstream → row updated to completed + metric_emitted_at stamped', async () => {
    const id = await insertStaleRow({
      createdAt: new Date(Date.now() - 30 * 60 * 1000), // 30 min ago (stale, not ancient)
    });
    const metrics = makeMetrics();
    const { provider } = makeStubProvider({ status: 'completed', metrics: {} });
    const job = new PollStaleJobsJob({
      requestsRepo: createRequestsRepo(db),
      provider,
      defaultFalApiKey: 'env-key',
      clock: systemClock,
      logger: makeLogger(),
      metrics,
    });

    const result = await job.run();
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ terminated: 1, polled: 0 });

    const row = await fetchRequest(id);
    expect(row?.status).toBe('completed');
    expect(row?.completedAt).toBeInstanceOf(Date);
    expect(row?.metricEmittedAt).toBeInstanceOf(Date);

    // Terminal counter + duration histogram fired exactly once.
    const terminalEmits = metrics.inc.mock.calls.filter(
      ([n]: [string]) => n === 'gateway_requests_total',
    );
    expect(terminalEmits).toHaveLength(1);
  });

  it('ancient row (>1h) → timeout WITHOUT fal call', async () => {
    const id = await insertStaleRow({
      createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000), // 2h ago
    });
    const metrics = makeMetrics();
    const { provider, pollStatus } = makeStubProvider({
      status: 'completed',
      metrics: {},
    });
    const job = new PollStaleJobsJob({
      requestsRepo: createRequestsRepo(db),
      provider,
      defaultFalApiKey: 'env-key',
      clock: systemClock,
      logger: makeLogger(),
      metrics,
    });

    const result = await job.run();
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ timeout: 1, terminated: 0, polled: 0 });
    expect(pollStatus).not.toHaveBeenCalled();

    const row = await fetchRequest(id);
    expect(row?.status).toBe('timeout');
    expect(row?.metricEmittedAt).toBeInstanceOf(Date);

    // Bounded metric label = 'timeout' for the counter inc.
    const counterCall = metrics.inc.mock.calls.find(
      ([n]: [string]) => n === 'gateway_requests_total',
    );
    expect(counterCall?.[1]).toEqual({
      provider: 'fal',
      status: 'timeout',
      auth_source: 'jwt',
    });
  });

  it('in-flight upstream → last_polled_at bumped, status unchanged, no terminal emit', async () => {
    const id = await insertStaleRow({
      createdAt: new Date(Date.now() - 30 * 60 * 1000),
    });
    const metrics = makeMetrics();
    const { provider } = makeStubProvider({ status: 'in_progress', metrics: {} });
    const job = new PollStaleJobsJob({
      requestsRepo: createRequestsRepo(db),
      provider,
      defaultFalApiKey: 'env-key',
      clock: systemClock,
      logger: makeLogger(),
      metrics,
    });

    const result = await job.run();
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ polled: 1, terminated: 0 });

    const row = await fetchRequest(id);
    expect(row?.status).toBe('in_progress');
    expect(row?.metricEmittedAt).toBeNull(); // not terminal, no metric
  });

  it('race (load-bearing): two parallel emit attempts on a real Postgres row → exactly one wins', async () => {
    // Integration version of the C3 race-pin: the unit test mocked
    // the repo's emit-lock; this exercises the REAL Postgres
    // atomic UPDATE...WHERE metric_emitted_at IS NULL pattern under
    // genuine MVCC contention. 20 concurrent emit attempts; only
    // one should succeed (no double-counting under real load).
    const id = await insertStaleRow({
      createdAt: new Date(Date.now() - 30 * 60 * 1000),
    });
    // Pre-flip status to terminal so acquireMetricEmitLock is the
    // sole contention point — sidesteps updateStatusAndPolled race
    // which is a separate primitive.
    await db.db
      .update(requests)
      .set({ status: 'completed', completedAt: new Date() })
      .where(eq(requests.id, id));

    const repo = createRequestsRepo(db);
    const results = await Promise.all(
      Array.from({ length: 20 }, () => repo.acquireMetricEmitLock(id as RequestId)),
    );
    expect(results.filter((r) => r === true)).toHaveLength(1);
    expect(results.filter((r) => r === false)).toHaveLength(19);
  });
});
