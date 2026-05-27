import type { ReadinessProbe, ReadinessResult } from '@ai-gateway/core';
import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../app.js';

describe('health routes', () => {
  describe('GET /health (liveness)', () => {
    let app: FastifyInstance;

    beforeEach(async () => {
      app = await buildApp({ logger: false });
    });

    afterEach(async () => {
      await app.close();
    });

    it('returns 200 with { status: "ok" }', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ status: 'ok' });
    });

    it('responds with application/json content-type', async () => {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.headers['content-type']).toMatch(/application\/json/);
    });

    it('supports HEAD (Fastify auto-derives from GET)', async () => {
      const res = await app.inject({ method: 'HEAD', url: '/health' });
      expect(res.statusCode).toBe(200);
    });
  });

  describe('GET /health/ready (readiness)', () => {
    let app: FastifyInstance;

    afterEach(async () => {
      if (app !== undefined) await app.close();
    });

    it('returns 404 when no readiness probe is wired (build-time signal)', async () => {
      // Mirrors the Stage 12 D1.1 stub-removal behavior. Production
      // di.ts ALWAYS wires a probe; tests opting out of readiness
      // (most unit tests that only need /health liveness) get 404 —
      // the explicit signal that "readiness check unavailable for
      // this build" rather than a misleading 200 from a no-op stub.
      app = await buildApp({ logger: false });

      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(res.statusCode).toBe(404);
    });

    it('returns 200 + { status: "ready", checks } when all probes pass', async () => {
      app = await buildApp({
        logger: false,
        readinessProbe: stubProbe({
          ready: true,
          checks: { postgres: 'ok', redis: 'ok', clickhouse: 'ok' },
        }),
      });

      const res = await app.inject({ method: 'GET', url: '/health/ready' });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({
        status: 'ready',
        checks: { postgres: 'ok', redis: 'ok', clickhouse: 'ok' },
      });
    });

    it('returns 503 + listing postgres=fail when only postgres is down', async () => {
      app = await buildApp({
        logger: false,
        readinessProbe: stubProbe({
          ready: false,
          checks: { postgres: 'fail', redis: 'ok', clickhouse: 'ok' },
        }),
      });

      const res = await app.inject({ method: 'GET', url: '/health/ready' });

      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({
        status: 'unready',
        checks: { postgres: 'fail', redis: 'ok', clickhouse: 'ok' },
      });
    });

    it('returns 503 + listing redis=fail when only redis is down', async () => {
      app = await buildApp({
        logger: false,
        readinessProbe: stubProbe({
          ready: false,
          checks: { postgres: 'ok', redis: 'fail', clickhouse: 'ok' },
        }),
      });

      const res = await app.inject({ method: 'GET', url: '/health/ready' });

      expect(res.statusCode).toBe(503);
      expect(res.json().checks.redis).toBe('fail');
    });

    it('returns 503 + listing clickhouse=fail when only clickhouse is down', async () => {
      app = await buildApp({
        logger: false,
        readinessProbe: stubProbe({
          ready: false,
          checks: { postgres: 'ok', redis: 'ok', clickhouse: 'fail' },
        }),
      });

      const res = await app.inject({ method: 'GET', url: '/health/ready' });

      expect(res.statusCode).toBe(503);
      expect(res.json().checks.clickhouse).toBe('fail');
    });

    it('returns 503 with multiple deps listed as fail when several are down', async () => {
      app = await buildApp({
        logger: false,
        readinessProbe: stubProbe({
          ready: false,
          checks: { postgres: 'fail', redis: 'fail', clickhouse: 'ok' },
        }),
      });

      const res = await app.inject({ method: 'GET', url: '/health/ready' });

      expect(res.statusCode).toBe(503);
      expect(res.json().checks).toEqual({
        postgres: 'fail',
        redis: 'fail',
        clickhouse: 'ok',
      });
    });

    it('returns 503 (not hang) when the probe takes longer than wall time would tolerate', async () => {
      // The probe service itself owns the per-probe 100ms timeout
      // (covered by readiness-probe.test.ts in core). Route layer
      // just needs to confirm it doesn't add its own hang vector.
      // Here: probe resolves with a "fail" result after ~50ms;
      // route should return 503 promptly.
      const slowProbe: ReadinessProbe = {
        check: () =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  ready: false,
                  checks: { postgres: 'fail', redis: 'ok', clickhouse: 'ok' },
                }),
              50,
            ),
          ),
      };
      app = await buildApp({ logger: false, readinessProbe: slowProbe });

      const start = Date.now();
      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      const elapsed = Date.now() - start;

      expect(res.statusCode).toBe(503);
      expect(elapsed).toBeLessThan(150);
    });

    it('GET /health/unknown returns 404', async () => {
      app = await buildApp({ logger: false });
      const res = await app.inject({ method: 'GET', url: '/health/unknown' });
      expect(res.statusCode).toBe(404);
    });
  });
});

function stubProbe(result: ReadinessResult): ReadinessProbe {
  return { check: async () => result };
}
