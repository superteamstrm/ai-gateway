import { WORKER_DEFAULTS } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import { describe, expect, it } from 'vitest';
import { loadWorkerConfig } from './config.js';

/**
 * Unit coverage for the worker env parser. The pattern matches the
 * gateway's `config.test.ts` — pin defaults to the central
 * `WORKER_DEFAULTS` constants so the test breaks loudly if either
 * the schema or the constants module drifts. Cross-process drift
 * (env default vs job-constructor default) is the bug class this
 * test exists to prevent.
 */

const REQUIRED_ENV = {
  FAL_API_KEY: 'test-key',
  POSTGRES_URL: 'postgres://gateway:gateway@localhost:5432/gateway',
  REDIS_URL: 'redis://localhost:6379/0',
  CLICKHOUSE_URL: 'http://gateway:gateway@localhost:8123/gateway',
};

describe('loadWorkerConfig — required vars', () => {
  it('rejects missing FAL_API_KEY (no default, must error)', () => {
    const { FAL_API_KEY: _omit, ...rest } = REQUIRED_ENV;
    expect(() => loadWorkerConfig(rest)).toThrow(ValidationError);
  });

  it('rejects missing POSTGRES_URL', () => {
    const { POSTGRES_URL: _omit, ...rest } = REQUIRED_ENV;
    expect(() => loadWorkerConfig(rest)).toThrow(ValidationError);
  });

  it('rejects missing REDIS_URL', () => {
    const { REDIS_URL: _omit, ...rest } = REQUIRED_ENV;
    expect(() => loadWorkerConfig(rest)).toThrow(ValidationError);
  });

  it('rejects missing CLICKHOUSE_URL', () => {
    const { CLICKHOUSE_URL: _omit, ...rest } = REQUIRED_ENV;
    expect(() => loadWorkerConfig(rest)).toThrow(ValidationError);
  });

  it('rejects malformed URL (not just non-empty string)', () => {
    expect(() =>
      loadWorkerConfig({
        ...REQUIRED_ENV,
        POSTGRES_URL: 'not-a-url',
      }),
    ).toThrow(ValidationError);
  });
});

describe('loadWorkerConfig — defaults', () => {
  it('all WORKER_* tunables default to WORKER_DEFAULTS (single source of truth)', () => {
    const config = loadWorkerConfig(REQUIRED_ENV);
    expect(config.WORKER_FLUSH_STATS_INTERVAL_MS).toBe(WORKER_DEFAULTS.flushStatsIntervalMs);
    expect(config.WORKER_FLUSH_STATS_MAX_ITERATIONS).toBe(WORKER_DEFAULTS.flushStatsMaxIterations);
    expect(config.WORKER_FLUSH_STATS_WALL_TIME_BUDGET_MS).toBe(
      WORKER_DEFAULTS.flushStatsWallTimeBudgetMs,
    );
    expect(config.WORKER_POLL_STALE_INTERVAL_MS).toBe(WORKER_DEFAULTS.pollStaleIntervalMs);
    expect(config.WORKER_POLL_STALE_THRESHOLD_MS).toBe(WORKER_DEFAULTS.pollStaleStaleThresholdMs);
    expect(config.WORKER_POLL_STALE_REPOLL_MS).toBe(WORKER_DEFAULTS.pollStaleRePollThresholdMs);
    expect(config.WORKER_POLL_STALE_TIMEOUT_AFTER_MS).toBe(
      WORKER_DEFAULTS.pollStaleAncientThresholdMs,
    );
    expect(config.WORKER_POLL_STALE_LIMIT).toBe(WORKER_DEFAULTS.pollStaleBatchLimit);
    expect(config.WORKER_SHUTDOWN_TIMEOUT_MS).toBe(WORKER_DEFAULTS.shutdownTimeoutMs);
    expect(config.WORKER_SHUTDOWN_DRAIN_TIMEOUT_MS).toBe(WORKER_DEFAULTS.shutdownDrainTimeoutMs);
    // Stage 11 §11.6: worker /metrics port defaults to 9100. Bumped via
    // WORKER_METRICS_PORT override (e.g. when node_exporter collides).
    expect(config.WORKER_METRICS_PORT).toBe(9100);
  });

  it('WORKER_METRICS_PORT honors override', () => {
    const config = loadWorkerConfig({
      ...REQUIRED_ENV,
      WORKER_METRICS_PORT: '9091',
    });
    expect(config.WORKER_METRICS_PORT).toBe(9091);
  });

  it('WORKER_METRICS_PORT rejects values outside the TCP range', () => {
    expect(() => loadWorkerConfig({ ...REQUIRED_ENV, WORKER_METRICS_PORT: '70000' })).toThrow(
      ValidationError,
    );
    expect(() => loadWorkerConfig({ ...REQUIRED_ENV, WORKER_METRICS_PORT: '-1' })).toThrow(
      ValidationError,
    );
  });

  describe('Stage 11 observability env', () => {
    it('PROMETHEUS_METRICS defaults to false', () => {
      const config = loadWorkerConfig(REQUIRED_ENV);
      expect(config.PROMETHEUS_METRICS).toBe(false);
    });

    it('PROMETHEUS_METRICS=1 coerces to true', () => {
      const config = loadWorkerConfig({ ...REQUIRED_ENV, PROMETHEUS_METRICS: '1' });
      expect(config.PROMETHEUS_METRICS).toBe(true);
    });

    it('SENTRY_DSN optional', () => {
      const config = loadWorkerConfig(REQUIRED_ENV);
      expect(config.SENTRY_DSN).toBeUndefined();
    });

    it('SENTRY_ENVIRONMENT accepted from the bounded enum', () => {
      const config = loadWorkerConfig({ ...REQUIRED_ENV, SENTRY_ENVIRONMENT: 'staging' });
      expect(config.SENTRY_ENVIRONMENT).toBe('staging');
    });

    it('GIT_SHA accepted when non-empty', () => {
      const config = loadWorkerConfig({ ...REQUIRED_ENV, GIT_SHA: 'abc1234' });
      expect(config.GIT_SHA).toBe('abc1234');
    });

    // Empty string must coerce to undefined (preprocess), NOT trigger
    // .min(1) rejection. The compose-prod overlay's GIT_SHA env-var
    // substitutes empty string when the operator's shell doesn't set
    // GIT_SHA (manual deploys). Without preprocess, the worker
    // crash-loops at boot. C2.2 regression test (review pass 6 B.B-1).
    it('GIT_SHA empty string coerces to undefined, does not throw', () => {
      const config = loadWorkerConfig({ ...REQUIRED_ENV, GIT_SHA: '' });
      expect(config.GIT_SHA).toBeUndefined();
    });
  });

  it('NODE_ENV defaults to development; LOG_LEVEL defaults to info', () => {
    const config = loadWorkerConfig(REQUIRED_ENV);
    expect(config.NODE_ENV).toBe('development');
    expect(config.LOG_LEVEL).toBe('info');
  });
});

describe('loadWorkerConfig — operator overrides', () => {
  it('coerces string env values to numbers (env is always strings)', () => {
    const config = loadWorkerConfig({
      ...REQUIRED_ENV,
      WORKER_POLL_STALE_INTERVAL_MS: '120000',
      WORKER_POLL_STALE_LIMIT: '25',
    });
    expect(config.WORKER_POLL_STALE_INTERVAL_MS).toBe(120_000);
    expect(config.WORKER_POLL_STALE_LIMIT).toBe(25);
  });

  it.each([
    ['WORKER_FLUSH_STATS_MAX_ITERATIONS', '0'],
    ['WORKER_POLL_STALE_LIMIT', '-1'],
    ['WORKER_SHUTDOWN_TIMEOUT_MS', 'abc'],
  ])('rejects invalid coercions: %s=%s', (key, value) => {
    expect(() =>
      loadWorkerConfig({
        ...REQUIRED_ENV,
        [key]: value,
      }),
    ).toThrow(ValidationError);
  });
});
