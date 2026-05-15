import { ValidationError } from '@ai-gateway/shared';
import RedisMock from 'ioredis-mock';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RedisClient } from '../cache/client.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import { StatsBuffer } from './buffer.js';
import type { RequestEvent } from './types.js';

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
    isUnpriced: 0,
    authSource: 'jwt',
    falRequestId: 'req-1',
    ...overrides,
  };
}

interface Harness {
  buffer: StatsBuffer;
  redis: RedisClient;
  metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
}

function makeHarness(opts: { maxLength?: number; timeoutMs?: number } = {}): Harness {
  const redis = new RedisMock() as unknown as RedisClient;
  const metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> } = { inc: vi.fn() };
  const buffer = new StatsBuffer({
    redis,
    metrics,
    maxLength: opts.maxLength,
    timeoutMs: opts.timeoutMs,
  });
  return { buffer, redis, metrics };
}

interface StubHarness {
  buffer: StatsBuffer;
  metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> };
}

function makeWithRedisStub(
  stub: Partial<RedisClient>,
  opts: { timeoutMs?: number } = {},
): StubHarness {
  const metrics: MetricsRecorder & { inc: ReturnType<typeof vi.fn> } = { inc: vi.fn() };
  const buffer = new StatsBuffer({
    redis: stub as unknown as RedisClient,
    metrics,
    timeoutMs: opts.timeoutMs ?? 30,
  });
  return { buffer, metrics };
}

describe('StatsBuffer', () => {
  describe('emit happy path', () => {
    let h: Harness;

    beforeEach(async () => {
      h = makeHarness();
      await h.redis.flushall();
    });

    afterEach(async () => {
      await h.redis.quit();
    });

    it('LPUSHes the JSON-serialized event onto stats:buffer', async () => {
      const event = makeEvent();
      await h.buffer.emit(event);
      const items = await h.redis.lrange('stats:buffer', 0, -1);
      expect(items).toHaveLength(1);
      const decoded = JSON.parse(items[0] as string);
      expect(decoded).toEqual(event);
      expect(h.metrics.inc).not.toHaveBeenCalled();
    });

    it('multiple emits stack in the buffer (newest-first via LPUSH)', async () => {
      await h.buffer.emit(makeEvent({ falRequestId: 'req-1' }));
      await h.buffer.emit(makeEvent({ falRequestId: 'req-2' }));
      const items = await h.redis.lrange('stats:buffer', 0, -1);
      expect(items).toHaveLength(2);
      expect(JSON.parse(items[0] as string).falRequestId).toBe('req-2');
      expect(JSON.parse(items[1] as string).falRequestId).toBe('req-1');
    });
  });

  describe('overflow', () => {
    it('drops the event and emits buffer_overflow when LLEN >= maxLength', async () => {
      const h = makeHarness({ maxLength: 2 });
      await h.redis.flushall();

      // Pre-fill to capacity (LPUSH twice — buffer is now at maxLength).
      await h.redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: 'pre-1' })));
      await h.redis.lpush('stats:buffer', JSON.stringify(makeEvent({ falRequestId: 'pre-2' })));
      expect(await h.redis.llen('stats:buffer')).toBe(2);

      await h.buffer.emit(makeEvent({ falRequestId: 'overflow-event' }));

      expect(await h.redis.llen('stats:buffer')).toBe(2);
      expect(h.metrics.inc).toHaveBeenCalledWith('stats_emit_failed_total', {
        reason: 'buffer_overflow',
      });
      await h.redis.quit();
    });
  });

  describe('serialization error', () => {
    it('drops the event when JSON.stringify throws (circular ref)', async () => {
      const h = makeHarness();
      await h.redis.flushall();

      const circular: Record<string, unknown> = { ts: 'now' };
      circular.self = circular;
      await h.buffer.emit(circular as unknown as RequestEvent);

      expect(await h.redis.llen('stats:buffer')).toBe(0);
      expect(h.metrics.inc).toHaveBeenCalledWith('stats_emit_failed_total', {
        reason: 'serialization_error',
      });
      await h.redis.quit();
    });
  });

  describe('Redis failures via Promise.race', () => {
    it('slow Redis (llen exceeds timeout): emits redis_timeout and skips LPUSH', async () => {
      const slowRedis = {
        llen: vi.fn(async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 200));
          return 0;
        }),
        lpush: vi.fn(),
      };
      const { buffer, metrics } = makeWithRedisStub(slowRedis, { timeoutMs: 30 });
      await buffer.emit(makeEvent());

      expect(metrics.inc).toHaveBeenCalledWith('stats_emit_failed_total', {
        reason: 'redis_timeout',
      });
      // LPUSH was never called because llen never resolved before timeout.
      expect(slowRedis.lpush).not.toHaveBeenCalled();
    });

    it('dead Redis (llen rejects): emits redis_error and skips LPUSH', async () => {
      const deadRedis = {
        llen: vi.fn(async () => {
          throw new Error('ECONNREFUSED');
        }),
        lpush: vi.fn(),
      };
      const { buffer, metrics } = makeWithRedisStub(deadRedis);
      await buffer.emit(makeEvent());

      expect(metrics.inc).toHaveBeenCalledWith('stats_emit_failed_total', {
        reason: 'redis_error',
      });
      expect(deadRedis.lpush).not.toHaveBeenCalled();
    });

    it('lpush rejects after successful llen: emits redis_error and ran llen BEFORE lpush', async () => {
      const partialFailure = {
        llen: vi.fn(async () => 0),
        lpush: vi.fn(async () => {
          throw new Error('connection lost during write');
        }),
      };
      const { buffer, metrics } = makeWithRedisStub(partialFailure);
      await buffer.emit(makeEvent());

      expect(metrics.inc).toHaveBeenCalledWith('stats_emit_failed_total', {
        reason: 'redis_error',
      });

      // Verify the read-then-write order via vi's global invocationCallOrder
      // (a monotonic counter shared across all mocks). llen must execute
      // before lpush so the overflow check actually gates the write.
      const llenOrder = partialFailure.llen.mock.invocationCallOrder[0];
      const lpushOrder = partialFailure.lpush.mock.invocationCallOrder[0];
      expect(llenOrder).toBeDefined();
      expect(lpushOrder).toBeDefined();
      expect(llenOrder as number).toBeLessThan(lpushOrder as number);
    });
  });

  describe('contract invariants', () => {
    it('emit never throws, even on every Redis failure mode', async () => {
      const deadRedis = {
        llen: vi.fn(async () => {
          throw new Error('boom');
        }),
        lpush: vi.fn(),
      };
      const { buffer } = makeWithRedisStub(deadRedis);
      await expect(buffer.emit(makeEvent())).resolves.toBeUndefined();
    });

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5])(
      'rejects maxLength=%s (ValidationError)',
      (bad) => {
        expect(
          () =>
            new StatsBuffer({
              redis: {} as RedisClient,
              metrics: { inc: vi.fn() },
              maxLength: bad,
            }),
        ).toThrow(ValidationError);
      },
    );

    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1.5])(
      'rejects timeoutMs=%s (ValidationError)',
      (bad) => {
        expect(
          () =>
            new StatsBuffer({
              redis: {} as RedisClient,
              metrics: { inc: vi.fn() },
              timeoutMs: bad,
            }),
        ).toThrow(ValidationError);
      },
    );

    it('rejects key="" (empty string) at construction (ValidationError)', () => {
      expect(
        () =>
          new StatsBuffer({
            redis: {} as RedisClient,
            metrics: { inc: vi.fn() },
            key: '',
          }),
      ).toThrow(ValidationError);
    });

    it('emits exactly one failure metric per failed call', async () => {
      const deadRedis = {
        llen: vi.fn(async () => {
          throw new Error('boom');
        }),
        lpush: vi.fn(),
      };
      const { buffer, metrics } = makeWithRedisStub(deadRedis);
      await buffer.emit(makeEvent());
      expect(metrics.inc).toHaveBeenCalledTimes(1);
    });
  });
});
