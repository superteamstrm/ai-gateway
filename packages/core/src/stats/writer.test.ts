import { ValidationError } from '@ai-gateway/shared';
import type { ClickHouseClient } from '@clickhouse/client';
import RedisMock from 'ioredis-mock';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../cache/client.js';
import {
  type ClickHouseConnection,
  connectTestClickHouse,
  truncateAllClickHouseTables,
} from '../clickhouse/index.js';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { RequestEvent } from './types.js';
import { ClickHouseStatsWriter } from './writer.js';

const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;

function makeEvent(overrides: Partial<RequestEvent> = {}): RequestEvent {
  return {
    ts: '2026-05-15T10:00:00.000Z',
    projectId: '11111111-1111-1111-1111-111111111111',
    projectName: 'test',
    provider: 'fal',
    model: 'flux',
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
    falRequestId: 'req-1',
    ...overrides,
  };
}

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
  // Self-referential child — keeps the mock-able shape.
  logger.child.mockImplementation(() => logger);
  return logger as Logger & typeof logger;
}

function makeMetrics(): MetricsRecorder & { inc: ReturnType<typeof vi.fn> } {
  return { inc: vi.fn() };
}

describe('ClickHouseStatsWriter (integration with real CH)', () => {
  let connection: ClickHouseConnection;
  let redis: RedisClient;
  let writer: ClickHouseStatsWriter;
  let metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
  let logger: ReturnType<typeof makeLogger>;

  beforeAll(() => {
    connection = connectTestClickHouse();
  });

  afterAll(async () => {
    await connection.close();
  });

  beforeEach(async () => {
    if (!CLICKHOUSE_TEST_URL) return;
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
      batchSize: 100,
    });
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

  it.skipIf(!CLICKHOUSE_TEST_URL)('drainOnce on empty buffer returns zero counters', async () => {
    const result = await writer.drainOnce();
    expect(result).toEqual({ written: 0, reEnqueued: 0, lost: 0 });
    expect(metrics.inc).not.toHaveBeenCalled();
    expect(await countEventsInCh()).toBe(0);
  });

  it.skipIf(!CLICKHOUSE_TEST_URL)(
    'drainOnce: 5 events end-to-end → 5 rows in CH, exactly one written metric inc by 5',
    async () => {
      for (let i = 0; i < 5; i++) {
        await redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: `req-${i}` })));
      }
      const result = await writer.drainOnce();
      expect(result).toEqual({ written: 5, reEnqueued: 0, lost: 0 });

      const rowsInCh = await countEventsInCh();
      expect(rowsInCh).toBe(5);

      // Exactly one metric call: counter inc'd by parsed.length, not 1.
      // Rate(worker_stats_written_total) shows event throughput, not drains.
      expect(metrics.inc).toHaveBeenCalledTimes(1);
      expect(metrics.inc).toHaveBeenCalledWith('worker_stats_written_total', undefined, 5);
    },
  );

  it.skipIf(!CLICKHOUSE_TEST_URL)(
    'drainOnce respects batchSize: 12 events with batchSize=10 → first call writes 10, second writes 2',
    async () => {
      // Build a writer with batchSize=10 specifically for this test.
      const smallBatchWriter = new ClickHouseStatsWriter({
        redis,
        clickhouse: connection.client,
        metrics,
        logger,
        batchSize: 10,
      });
      for (let i = 0; i < 12; i++) {
        await redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: `r-${i}` })));
      }
      const first = await smallBatchWriter.drainOnce();
      expect(first.written).toBe(10);
      const second = await smallBatchWriter.drainOnce();
      expect(second.written).toBe(2);
      expect(await countEventsInCh()).toBe(12);
    },
  );

  it.skipIf(!CLICKHOUSE_TEST_URL)(
    'drainOnce drops malformed JSON: parse_failed metric, warn log with sample, valid items still inserted',
    async () => {
      await redis.lpush('stats:buffer', 'not-valid-json-{');
      await redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: 'good' })));
      const result = await writer.drainOnce();

      expect(result.written).toBe(1);
      expect(metrics.inc).toHaveBeenCalledWith('worker_stats_parse_failed_total');
      expect(metrics.inc).toHaveBeenCalledWith('worker_stats_written_total', undefined, 1);
      expect(await countEventsInCh()).toBe(1);

      // Warn log captured the bad payload sample (first 200 chars).
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'stats_writer',
          sample: expect.stringContaining('not-valid-json'),
        }),
        expect.stringContaining('JSON parse failed'),
      );
    },
  );

  it.skipIf(!CLICKHOUSE_TEST_URL)(
    'drainOnce drops events that fail RequestEventSchema (e.g. missing required field) before they reach CH',
    async () => {
      // Valid JSON but missing required fields (no projectId, model, etc).
      const schemaInvalid = JSON.stringify({
        ts: '2026-05-15T10:00:00.000Z',
        projectName: 'incomplete',
      });
      await redis.lpush('stats:buffer', schemaInvalid);
      await redis.lpush(
        'stats:buffer',
        JSON.stringify(makeEvent({ falRequestId: 'good-after-bad' })),
      );

      const result = await writer.drainOnce();

      expect(result.written).toBe(1);
      expect(metrics.inc).toHaveBeenCalledWith('worker_stats_parse_failed_total');
      expect(metrics.inc).toHaveBeenCalledWith('worker_stats_written_total', undefined, 1);
      // Bad event never reached CH — only 1 row written.
      expect(await countEventsInCh()).toBe(1);

      // Warn log explicitly mentions schema validation (distinct from JSON parse failure).
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          source: 'stats_writer',
          sample: expect.any(String),
        }),
        expect.stringContaining('schema validation failed'),
      );
    },
  );
});

describe('ClickHouseStatsWriter (unit — failure paths with mocked CH)', () => {
  function makeWriter(chStub: Partial<ClickHouseClient>): {
    writer: ClickHouseStatsWriter;
    redis: RedisClient;
    metrics: ReturnType<typeof makeMetrics>;
    logger: ReturnType<typeof makeLogger>;
  } {
    const redis = new RedisMock() as unknown as RedisClient;
    const metrics = makeMetrics();
    const logger = makeLogger();
    const writer = new ClickHouseStatsWriter({
      redis,
      clickhouse: chStub as unknown as ClickHouseClient,
      metrics,
      logger,
      batchSize: 100,
    });
    return { writer, redis, metrics, logger };
  }

  it('CH insert rejects → re-push to Redis, worker_stats_repush_total emitted', async () => {
    const chStub = {
      insert: vi.fn(async () => {
        throw new Error('CH unreachable');
      }),
    };
    const { writer, redis, metrics, logger } = makeWriter(chStub);
    await redis.flushall();
    await redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: 'e1' })));
    await redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: 'e2' })));

    const result = await writer.drainOnce();
    expect(result).toEqual({ written: 0, reEnqueued: 2, lost: 0 });
    expect(metrics.inc).toHaveBeenCalledWith('worker_stats_repush_total', undefined, 2);

    // Items are back in the buffer.
    expect(await redis.llen('stats:buffer')).toBe(2);

    // Warn-level log captured with the right shape.
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'stats_writer', count: 2 }),
      expect.stringContaining('ClickHouse insert failed'),
    );

    await redis.quit();
  });

  it('CH insert rejects AND Redis re-push rejects → worker_stats_data_loss_total + data_loss log', async () => {
    // Hand-rolled redis fake — RedisMock + prototype-override hacks break
    // RedisMock's `this`-bound internal state. Pure fake is cleaner here.
    const seeded = [
      JSON.stringify(makeEvent({ falRequestId: 'lost-1' })),
      JSON.stringify(makeEvent({ falRequestId: 'lost-2' })),
    ];
    const fakeRedis = {
      async lpop(_key: string, count?: number) {
        if (count !== undefined) {
          // Atomic native lpop returns array
          const out = seeded.splice(0, count);
          return out.length > 0 ? out : null;
        }
        return seeded.shift() ?? null;
      },
      async lpush() {
        throw new Error('Redis down');
      },
    };

    const chStub = {
      insert: vi.fn(async () => {
        throw new Error('CH down');
      }),
    };

    const metrics = makeMetrics();
    const logger = makeLogger();
    const writer = new ClickHouseStatsWriter({
      redis: fakeRedis as unknown as RedisClient,
      clickhouse: chStub as unknown as ClickHouseClient,
      metrics,
      logger,
      batchSize: 100,
    });

    const result = await writer.drainOnce();
    expect(result).toEqual({ written: 0, reEnqueued: 0, lost: 2 });

    expect(metrics.inc).toHaveBeenCalledWith('worker_stats_repush_total', undefined, 2);
    expect(metrics.inc).toHaveBeenCalledWith('worker_stats_data_loss_total', undefined, 2);

    // data_loss log carries the Sentry-ready tag/sample fields plus both
    // underlying errors (chErr and err) for forensics.
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'data_loss',
        tag: 'data_loss',
        sample: true,
        source: 'stats_writer',
        count: 2,
        err: expect.any(Error),
        chErr: expect.any(Error),
      }),
      expect.stringContaining('dropped events'),
    );
  });

  it('exactly one written metric per drainOnce success', async () => {
    const chStub = {
      insert: vi.fn(async () => {
        /* success */
      }),
    };
    const { writer, redis, metrics } = makeWriter(chStub);
    await redis.flushall();
    for (let i = 0; i < 3; i++) {
      await redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: `e${i}` })));
    }
    await writer.drainOnce();
    // Exactly one increment of worker_stats_written_total, regardless of
    // how many events were in the batch (counter is per-batch, not per-event).
    const writtenCalls = metrics.inc.mock.calls.filter(
      ([name]: [string]) => name === 'worker_stats_written_total',
    );
    expect(writtenCalls).toHaveLength(1);
    await redis.quit();
  });

  it('drainOnce on empty buffer: returns zeros, no CH calls, no metrics', async () => {
    const chStub = { insert: vi.fn() };
    const { writer, redis, metrics } = makeWriter(chStub);
    await redis.flushall();
    const result = await writer.drainOnce();
    expect(result).toEqual({ written: 0, reEnqueued: 0, lost: 0 });
    expect(chStub.insert).not.toHaveBeenCalled();
    expect(metrics.inc).not.toHaveBeenCalled();
    await redis.quit();
  });
});

describe('ClickHouseStatsWriter constructor validation', () => {
  function makeStubOpts(): {
    redis: RedisClient;
    clickhouse: ClickHouseClient;
    metrics: MetricsRecorder;
    logger: Logger;
  } {
    return {
      redis: new RedisMock() as unknown as RedisClient,
      clickhouse: {} as unknown as ClickHouseClient,
      metrics: makeMetrics(),
      logger: makeLogger(),
    };
  }

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
    'rejects batchSize=%s (ValidationError)',
    (bad) => {
      expect(() => new ClickHouseStatsWriter({ ...makeStubOpts(), batchSize: bad })).toThrow(
        ValidationError,
      );
    },
  );

  it('rejects key=""', () => {
    expect(() => new ClickHouseStatsWriter({ ...makeStubOpts(), key: '' })).toThrow(
      ValidationError,
    );
  });

  it('rejects table=""', () => {
    expect(() => new ClickHouseStatsWriter({ ...makeStubOpts(), table: '' })).toThrow(
      ValidationError,
    );
  });
});

describe('ClickHouseStatsWriter.drainLoop', () => {
  it('exits when AbortSignal is aborted', async () => {
    const chStub = {
      insert: vi.fn(async () => {
        /* success */
      }),
    };
    const redis = new RedisMock() as unknown as RedisClient;
    const writer = new ClickHouseStatsWriter({
      redis,
      clickhouse: chStub as unknown as ClickHouseClient,
      metrics: makeMetrics(),
      logger: makeLogger(),
    });
    const controller = new AbortController();
    const loop = writer.drainLoop({ intervalMs: 1000, signal: controller.signal });
    // Abort immediately; the loop should exit without waiting the full
    // intervalMs (sleep listens for the signal).
    controller.abort();
    await expect(loop).resolves.toBeUndefined();
    await redis.quit();
  });

  it('rejects intervalMs=0', () => {
    const redis = new RedisMock() as unknown as RedisClient;
    const writer = new ClickHouseStatsWriter({
      redis,
      clickhouse: {} as unknown as ClickHouseClient,
      metrics: makeMetrics(),
      logger: makeLogger(),
    });
    const controller = new AbortController();
    expect(writer.drainLoop({ intervalMs: 0, signal: controller.signal })).rejects.toThrow(
      ValidationError,
    );
  });
});
