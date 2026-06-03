import { toRequestId } from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { PricingService } from '../pricing/pricing-service.js';
import type { RequestsRepo } from '../repositories/requests-repo.js';
import type { RequestEvent } from '../stats/types.js';
import {
  type EmitTerminalMetricsInput,
  type StatsEventProduction,
  emitTerminalMetricsIfFirst,
} from './terminal-metrics.js';

const REQUEST_ID = toRequestId('11111111-1111-1111-1111-111111111111');

function makeRepo(won: boolean): RequestsRepo {
  return { acquireMetricEmitLock: vi.fn(async () => won) } as unknown as RequestsRepo;
}

function makeMetrics(): MetricsRecorder {
  return { inc: vi.fn(), observe: vi.fn() } as unknown as MetricsRecorder;
}

function makePricing(
  price: { provider: string; model: string; unit: 'second'; unitPriceUsd: string } | null,
): Pick<PricingService, 'getPrice' | 'calculateCost'> {
  return {
    getPrice: vi.fn(async () => price),
    calculateCost: vi.fn(() =>
      price === null
        ? { costUsd: null, isUnpriced: true as const, errorReason: 'no_price' as const }
        : { costUsd: '0.05', isUnpriced: false as const, errorReason: null },
    ),
  };
}

function baseInput(over: Partial<EmitTerminalMetricsInput> = {}): EmitTerminalMetricsInput {
  return {
    repo: makeRepo(true),
    metrics: makeMetrics(),
    requestId: REQUEST_ID,
    provider: 'fal',
    status: 'completed',
    authSource: 'api_key',
    createdAt: new Date('2026-06-01T00:00:00.000Z'),
    completedAt: new Date('2026-06-01T00:00:05.000Z'),
    ...over,
  };
}

function statsEvent(
  over: Partial<StatsEventProduction> = {},
  pricing = makePricing({
    provider: 'fal',
    model: 'fal-ai/flux/dev',
    unit: 'second',
    unitPriceUsd: '0.01',
  }),
): { production: StatsEventProduction; emit: ReturnType<typeof vi.fn> } {
  const emit = vi.fn(async () => {});
  return {
    emit,
    production: {
      statsBuffer: { emit },
      pricingService: pricing,
      projectId: 'proj-1',
      projectName: 'cleaner',
      model: 'fal-ai/flux/dev',
      endpoint: '/v1/queue/submit',
      falRequestId: 'fal-req-abc',
      inferenceTimeSec: '5',
      ...over,
    },
  };
}

describe('emitTerminalMetricsIfFirst', () => {
  it('emits the Prometheus counter + histogram when the lock is won', async () => {
    const metrics = makeMetrics();
    const won = await emitTerminalMetricsIfFirst(baseInput({ metrics }));
    expect(won).toBe(true);
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'fal',
      status: 'completed',
      auth_source: 'api_key',
    });
    expect(metrics.observe).toHaveBeenCalledWith('gateway_request_duration_seconds', 5, {
      provider: 'fal',
      status: 'completed',
    });
  });

  it('no-ops (returns false, emits nothing) when the lock is lost', async () => {
    const metrics = makeMetrics();
    const { production, emit } = statsEvent();
    const won = await emitTerminalMetricsIfFirst(
      baseInput({ repo: makeRepo(false), metrics, statsEvent: production }),
    );
    expect(won).toBe(false);
    expect(metrics.inc).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  });

  it('produces a priced RequestEvent on a completed second-based model', async () => {
    const { production, emit } = statsEvent();
    await emitTerminalMetricsIfFirst(baseInput({ statsEvent: production }));
    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0] as RequestEvent;
    expect(event).toMatchObject({
      projectId: 'proj-1',
      projectName: 'cleaner',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      endpoint: '/v1/queue/submit',
      status: 'completed',
      httpStatus: 200,
      latencyMs: 5000,
      costUsd: '0.05',
      costUnit: 'second',
      isUnpriced: 0,
      authSource: 'api_key',
      falRequestId: 'fal-req-abc',
    });
    expect(event.ts).toBe('2026-06-01T00:00:05.000Z');
  });

  it('records is_unpriced=1 when the model has no price', async () => {
    const { production, emit } = statsEvent({}, makePricing(null));
    await emitTerminalMetricsIfFirst(baseInput({ statsEvent: production }));
    const event = emit.mock.calls[0]?.[0] as RequestEvent;
    expect(event.isUnpriced).toBe(1);
    expect(event.costUsd).toBeNull();
    expect(event.costUnit).toBe('');
  });

  it('emits nothing to the buffer when no statsEvent is supplied', async () => {
    const input = baseInput();
    const won = await emitTerminalMetricsIfFirst(input);
    expect(won).toBe(true);
    // No throw, no buffer — Prometheus-only path (unit-test default).
  });

  it('swallows + logs a price-lookup failure (analytics best-effort)', async () => {
    const error = vi.fn();
    const pricing: Pick<PricingService, 'getPrice' | 'calculateCost'> = {
      getPrice: vi.fn(async () => {
        throw new Error('redis down');
      }),
      calculateCost: vi.fn(),
    };
    const { production, emit } = statsEvent({ logger: { error } as never }, pricing);
    // Must NOT throw even though getPrice rejects.
    const won = await emitTerminalMetricsIfFirst(baseInput({ statsEvent: production }));
    expect(won).toBe(true);
    expect(emit).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'request_event_emit_failed' }),
      expect.any(String),
    );
  });
});
