/**
 * Stage 12 C3 — readiness probe service tests.
 *
 * Probe-level unit tests focus on the orchestration: parallel
 * execution, per-probe timeout, result aggregation. The integration
 * test (route-level) in packages/gateway/src/routes/health.test.ts
 * verifies the HTTP shape (200/503 + body). End-to-end against real
 * Postgres + Redis + ClickHouse is deferred to C5 first-deploy smoke.
 */

import { describe, expect, it } from 'vitest';
import { createReadinessProbe } from './readiness-probe.js';

describe('createReadinessProbe', () => {
  it('returns ready=true when all three probes resolve', async () => {
    const probe = createReadinessProbe({
      postgres: async () => {},
      redis: async () => {},
      clickhouse: async () => {},
    });

    const result = await probe.check();

    expect(result.ready).toBe(true);
    expect(result.checks).toEqual({
      postgres: 'ok',
      redis: 'ok',
      clickhouse: 'ok',
    });
  });

  it('returns ready=false with postgres=fail when postgres probe rejects', async () => {
    const probe = createReadinessProbe({
      postgres: async () => {
        throw new Error('connection refused');
      },
      redis: async () => {},
      clickhouse: async () => {},
    });

    const result = await probe.check();

    expect(result.ready).toBe(false);
    expect(result.checks.postgres).toBe('fail');
    expect(result.checks.redis).toBe('ok');
    expect(result.checks.clickhouse).toBe('ok');
  });

  it('returns ready=false with redis=fail when redis probe rejects', async () => {
    const probe = createReadinessProbe({
      postgres: async () => {},
      redis: async () => {
        throw new Error('READONLY');
      },
      clickhouse: async () => {},
    });

    const result = await probe.check();

    expect(result.ready).toBe(false);
    expect(result.checks).toEqual({
      postgres: 'ok',
      redis: 'fail',
      clickhouse: 'ok',
    });
  });

  it('returns ready=false with clickhouse=fail when clickhouse probe rejects', async () => {
    const probe = createReadinessProbe({
      postgres: async () => {},
      redis: async () => {},
      clickhouse: async () => {
        throw new Error('http 503');
      },
    });

    const result = await probe.check();

    expect(result.ready).toBe(false);
    expect(result.checks.clickhouse).toBe('fail');
  });

  it('marks a probe as fail when it exceeds the 100ms default timeout (does not hang)', async () => {
    // Slow postgres probe (200ms) — should be cut off at 100ms.
    // `check()` itself should resolve within the timeout window,
    // proving the probe doesn't hang the caller. The 250ms wall-time
    // assertion below catches a regression where timeout doesn't fire.
    const start = Date.now();
    const probe = createReadinessProbe({
      postgres: () => new Promise((resolve) => setTimeout(resolve, 200)),
      redis: async () => {},
      clickhouse: async () => {},
    });

    const result = await probe.check();
    const elapsed = Date.now() - start;

    expect(result.ready).toBe(false);
    expect(result.checks.postgres).toBe('fail');
    expect(elapsed).toBeLessThan(250);
  });

  it('honors custom timeoutMs override (e.g. CI tightening)', async () => {
    const probe = createReadinessProbe({
      postgres: () => new Promise((resolve) => setTimeout(resolve, 50)),
      redis: async () => {},
      clickhouse: async () => {},
      timeoutMs: 10,
    });

    const result = await probe.check();

    expect(result.ready).toBe(false);
    expect(result.checks.postgres).toBe('fail');
  });

  it('aggregates multiple failing probes — all listed as fail', async () => {
    const probe = createReadinessProbe({
      postgres: async () => {
        throw new Error('boom');
      },
      redis: async () => {
        throw new Error('boom');
      },
      clickhouse: async () => {},
    });

    const result = await probe.check();

    expect(result.ready).toBe(false);
    expect(result.checks).toEqual({
      postgres: 'fail',
      redis: 'fail',
      clickhouse: 'ok',
    });
  });

  it('runs probes in PARALLEL (total wall time ≈ slowest probe, not sum)', async () => {
    // Three 50ms probes. Serial would take ~150ms; parallel ~50ms.
    // Assert wall time well under 150ms to prove concurrency.
    const slowOk = () => new Promise<void>((resolve) => setTimeout(resolve, 50));
    const probe = createReadinessProbe({
      postgres: slowOk,
      redis: slowOk,
      clickhouse: slowOk,
    });

    const start = Date.now();
    const result = await probe.check();
    const elapsed = Date.now() - start;

    expect(result.ready).toBe(true);
    expect(elapsed).toBeLessThan(100);
  });
});
