import { Registry } from 'prom-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../logger.js';
import {
  FAL_PROVIDER_LATENCY_BUCKETS,
  JOB_DURATION_BUCKETS,
  METRIC_SCHEMA,
  UPLOAD_BYTES_BUCKETS,
  createPrometheusMetricsRecorder,
} from './prometheus.js';

/**
 * Unit tests for createPrometheusMetricsRecorder. Schema-driven, so each
 * scenario picks a representative metric (counter with labels, counter
 * without labels, histogram, etc.) rather than enumerating all 28.
 */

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
  logger.child.mockReturnValue(logger);
  return logger;
}

function freshBundle(
  opts: { logger?: Logger } = {},
): ReturnType<typeof createPrometheusMetricsRecorder> {
  // Fresh Registry per bundle — Counter/Histogram instances from
  // METRIC_SCHEMA can't be registered into the same Registry twice
  // (prom-client throws "metric has already been registered"). Each
  // test must build its own isolated Registry.
  return createPrometheusMetricsRecorder({
    registry: new Registry(),
    collectNodeDefaults: false,
    logger: opts.logger,
  });
}

describe('createPrometheusMetricsRecorder', () => {
  let activeRegistries: Registry[] = [];

  afterEach(() => {
    // Defensive cleanup — Registry retains internal state across tests
    // if not cleared. Each test makes its own; no real cleanup needed,
    // but the array makes leak detection trivial if we ever add a
    // top-level Registry helper.
    activeRegistries = [];
  });

  describe('counter — inc()', () => {
    it('inc with all required labels lands in /metrics output', async () => {
      const { recorder, registry } = freshBundle();
      activeRegistries.push(registry);

      recorder.inc('gateway_requests_submitted_total', {
        provider: 'fal',
        auth_source: 'jwt',
      });

      const text = await registry.metrics();
      expect(text).toContain(
        'gateway_requests_submitted_total{provider="fal",auth_source="jwt"} 1',
      );
    });

    it('inc with explicit value increments by that amount, not 1', async () => {
      const { recorder, registry } = freshBundle();

      recorder.inc('worker_stats_written_total', undefined, 42);
      recorder.inc('worker_stats_written_total', undefined, 8);

      const text = await registry.metrics();
      expect(text).toContain('worker_stats_written_total 50');
    });

    it('inc on label-free counter accepts undefined labels', async () => {
      const { recorder, registry } = freshBundle();

      recorder.inc('worker_stats_data_loss_total');
      recorder.inc('worker_stats_data_loss_total');

      const text = await registry.metrics();
      expect(text).toContain('worker_stats_data_loss_total 2');
    });
  });

  describe('histogram — observe()', () => {
    it('observe lands in the correct bucket', async () => {
      const { recorder, registry } = freshBundle();

      // FAL_PROVIDER_LATENCY_BUCKETS = [0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30].
      // observe(0.15) → falls into the le="0.25" bucket and all greater.
      recorder.observe('gateway_request_duration_seconds', 0.15, {
        provider: 'fal',
        status: 'completed',
      });

      const text = await registry.metrics();
      // The 0.15 value is < 0.25 → bucket le="0.25" has count 1.
      expect(text).toMatch(
        /gateway_request_duration_seconds_bucket\{le="0\.25",provider="fal",status="completed"\}\s+1/,
      );
      // It's also ≥ 0.1 → bucket le="0.1" has count 0.
      expect(text).toMatch(
        /gateway_request_duration_seconds_bucket\{le="0\.1",provider="fal",status="completed"\}\s+0/,
      );
      // _sum reflects the raw value.
      expect(text).toMatch(
        /gateway_request_duration_seconds_sum\{provider="fal",status="completed"\}\s+0\.15/,
      );
      // _count is 1.
      expect(text).toMatch(
        /gateway_request_duration_seconds_count\{provider="fal",status="completed"\}\s+1/,
      );
    });
  });

  describe('label validation', () => {
    it('unknown label key → log warn + drop (no emission, no crash)', async () => {
      const logger = makeLogger();
      const { recorder, registry } = freshBundle({ logger });

      recorder.inc('gateway_rate_limit_blocked_total', {
        auth_source: 'jwt',
        // biome-ignore lint/suspicious/noExplicitAny: testing runtime label validation
        bogus: 'value' as any,
      } as unknown as Record<string, string>);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          metric: 'gateway_rate_limit_blocked_total',
          key: 'bogus',
        }),
        expect.stringContaining('unknown label key'),
      );

      const text = await registry.metrics();
      // Drop path: no labeled series emitted, but the metric is still
      // declared in the registry (HELP/TYPE headers visible). prom-client
      // only writes a sample line once a labels combo has been inc'd at
      // least once successfully — the dropped emission means no labeled
      // line exists.
      expect(text).toMatch(/# TYPE gateway_rate_limit_blocked_total counter/);
      expect(text).not.toMatch(/gateway_rate_limit_blocked_total\{[^}]*\}\s+[1-9]/);
    });

    it('missing required label → log warn + drop', () => {
      const logger = makeLogger();
      const { recorder } = freshBundle({ logger });

      // gateway_requests_total requires {provider, status, auth_source}.
      recorder.inc('gateway_requests_total', {
        provider: 'fal',
        // status + auth_source missing.
      } as unknown as Record<string, string>);

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          metric: 'gateway_requests_total',
          missingKey: expect.any(String),
        }),
        expect.stringContaining('missing required label'),
      );
    });

    it('all-allowed labels pass through unchanged', async () => {
      const { recorder, registry } = freshBundle();

      recorder.inc('gateway_requests_total', {
        provider: 'fal',
        status: 'completed',
        auth_source: 'api_key',
      });

      const text = await registry.metrics();
      expect(text).toContain(
        'gateway_requests_total{provider="fal",status="completed",auth_source="api_key"} 1',
      );
    });

    it('gateway_upload_total accepts the auth_source label (schema/emit parity)', async () => {
      // Regression pin: the upload route emits {provider, status,
      // auth_source}; the schema MUST declare all three or the real
      // recorder silently drops every upload-outcome emission. A mock
      // recorder (as upload.test uses) can't catch this drift — only
      // the real registry can.
      const { recorder, registry } = freshBundle();

      recorder.inc('gateway_upload_total', {
        provider: 'fal',
        status: 'success',
        auth_source: 'jwt',
      });

      const text = await registry.metrics();
      expect(text).toContain(
        'gateway_upload_total{provider="fal",status="success",auth_source="jwt"} 1',
      );
    });
  });

  describe('type-mismatch protection', () => {
    it('inc() on histogram metric → log warn + drop', () => {
      const logger = makeLogger();
      const { recorder } = freshBundle({ logger });

      recorder.inc('gateway_request_duration_seconds', { provider: 'fal', status: 'completed' });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ metric: 'gateway_request_duration_seconds' }),
        expect.stringContaining('inc() called on histogram'),
      );
    });

    it('observe() on counter metric → log warn + drop', () => {
      const logger = makeLogger();
      const { recorder } = freshBundle({ logger });

      recorder.observe('gateway_rate_limit_blocked_total', 1, { auth_source: 'jwt' });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ metric: 'gateway_rate_limit_blocked_total' }),
        expect.stringContaining('observe() called on counter'),
      );
    });
  });

  describe('unregistered metric protection', () => {
    it('inc() on unknown metric → log warn + drop', () => {
      const logger = makeLogger();
      const { recorder } = freshBundle({ logger });

      recorder.inc('totally_made_up_total', { x: 'y' });

      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ metric: 'totally_made_up_total' }),
        expect.stringContaining('unregistered metric'),
      );
    });
  });

  describe('bucket snapshots — pin against accidental edits', () => {
    it('FAL_PROVIDER_LATENCY_BUCKETS unchanged', () => {
      expect(FAL_PROVIDER_LATENCY_BUCKETS).toEqual([
        0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30,
      ]);
    });

    it('UPLOAD_BYTES_BUCKETS unchanged', () => {
      expect(UPLOAD_BYTES_BUCKETS).toEqual([1024, 10240, 102400, 1048576, 5242880, 20971520]);
    });

    it('JOB_DURATION_BUCKETS unchanged', () => {
      expect(JOB_DURATION_BUCKETS).toEqual([0.1, 0.5, 1, 5, 10, 30, 60, 300, 600]);
    });
  });

  describe('Prometheus text format', () => {
    it('registry.metrics() returns valid exposition format with HELP + TYPE headers', async () => {
      const { recorder, registry } = freshBundle();

      recorder.inc('pricing_unpriced_total', { provider: 'fal' });

      const text = await registry.metrics();
      // Required Prometheus headers for the touched metric.
      expect(text).toMatch(/# HELP pricing_unpriced_total /);
      expect(text).toMatch(/# TYPE pricing_unpriced_total counter/);
      expect(text).toContain('pricing_unpriced_total{provider="fal"} 1');
    });

    it('all schema metrics present in the first scrape (zero-value baseline)', async () => {
      const { registry } = freshBundle();
      const text = await registry.metrics();

      // Spot-check across each category. The full schema is 28 entries;
      // testing every one is noise — these representatives cover the
      // gateway / worker / core split + each label-arity bucket.
      const expectedNames = [
        'gateway_requests_submitted_total',
        'gateway_request_duration_seconds',
        'gateway_upload_bytes',
        'gateway_stats_cache_misses_total',
        'pricing_unpriced_total',
        'provider_retry_attempt_total',
        'stats_emit_failed_total',
        'worker_jobs_processed_total',
        'worker_jobs_duration_seconds',
        'worker_stats_written_total',
      ];
      for (const name of expectedNames) {
        expect(text).toContain(`# TYPE ${name}`);
      }
    });
  });

  describe('Node defaults', () => {
    it('collectNodeDefaults: true adds process_cpu_seconds_total + nodejs_* metrics', async () => {
      const { registry } = createPrometheusMetricsRecorder({
        registry: new Registry(),
        collectNodeDefaults: true,
      });

      const text = await registry.metrics();
      expect(text).toMatch(/^# TYPE process_cpu_seconds_total /m);
      expect(text).toMatch(/^# TYPE nodejs_heap_size_total_bytes /m);
    });

    it('collectNodeDefaults: false omits Node defaults — clean registry for unit tests', async () => {
      const { registry } = freshBundle();

      const text = await registry.metrics();
      expect(text).not.toMatch(/process_cpu_seconds_total/);
      expect(text).not.toMatch(/nodejs_heap_size_total_bytes/);
    });
  });

  describe('METRIC_SCHEMA invariants', () => {
    it('every entry is a recognized type (counter or histogram)', () => {
      for (const [name, spec] of Object.entries(METRIC_SCHEMA)) {
        expect(['counter', 'histogram']).toContain(spec.type);
        expect(spec.help).toMatch(/.+/);
        // Sanity: name follows the gateway_*/worker_*/core convention.
        expect(name).toMatch(/^[a-z]+_/);
      }
    });

    it('histogram entries have non-empty buckets in ascending order', () => {
      for (const [name, spec] of Object.entries(METRIC_SCHEMA)) {
        if (spec.type !== 'histogram') continue;
        expect(spec.buckets.length, name).toBeGreaterThan(0);
        for (let i = 1; i < spec.buckets.length; i += 1) {
          expect(spec.buckets[i], `${name} buckets must be strictly ascending`).toBeGreaterThan(
            spec.buckets[i - 1] as number,
          );
        }
      }
    });

    it('no forbidden labels (project_id, request_id, model, user_id) appear in any schema entry', () => {
      const forbidden = new Set([
        'project_id',
        'request_id',
        'model',
        'user_id',
        'projectId',
        'requestId',
        'userId',
      ]);
      for (const [name, spec] of Object.entries(METRIC_SCHEMA)) {
        for (const label of spec.labelNames) {
          expect(
            forbidden.has(label),
            `${name} uses forbidden high-cardinality label ${label}`,
          ).toBe(false);
        }
      }
    });
  });
});
