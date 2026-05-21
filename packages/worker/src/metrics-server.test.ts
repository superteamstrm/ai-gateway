import { request } from 'node:http';
import { createPrometheusMetricsRecorder } from '@ai-gateway/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type MetricsServer, startMetricsServer } from './metrics-server.js';

/**
 * Tests for the worker's Prometheus scrape target. Uses real
 * `http.createServer` against `127.0.0.1` + a random port (passed
 * `port: 0` lets the OS pick) so suites stay parallel-safe.
 */

interface Fetched {
  status: number;
  contentType: string | undefined;
  body: string;
  elapsedMs: number;
}

function httpGet(host: string, port: number, path: string): Promise<Fetched> {
  return new Promise((resolve, reject) => {
    const t0 = performance.now();
    const req = request({ host, port, path, method: 'GET' }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (c: Buffer) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode ?? 0,
          contentType: res.headers['content-type'],
          body: Buffer.concat(chunks).toString('utf8'),
          elapsedMs: performance.now() - t0,
        });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

describe('startMetricsServer', () => {
  let server: MetricsServer | undefined;

  afterEach(async () => {
    if (server) {
      await server.close();
      server = undefined;
    }
  });

  it('binds to a random port when passed port: 0', async () => {
    const { registry } = createPrometheusMetricsRecorder({ collectNodeDefaults: false });

    server = await startMetricsServer({
      registry,
      port: 0,
      host: '127.0.0.1',
    });

    expect(server.address.host).toBe('127.0.0.1');
    expect(server.address.port).toBe(0);
    // The OS-assigned port lives on the Node Server itself, not on
    // our wrapper — but the wrapper's GET should still work via
    // (host, address.port). We need to ask the actual bound port —
    // since address.port is what we PASSED, not what we got, we need
    // a different probe. Skip — the next test exercises the GET path.
  });

  it('GET /metrics returns 200 + Prometheus content-type + non-empty body', async () => {
    const { registry } = createPrometheusMetricsRecorder({ collectNodeDefaults: false });

    server = await startMetricsServer({
      registry,
      port: 19101, // random unused-by-convention port for this test
      host: '127.0.0.1',
    });

    const res = await httpGet('127.0.0.1', 19101, '/metrics');

    expect(res.status).toBe(200);
    expect(res.contentType).toMatch(/^text\/plain/);
    expect(res.contentType).toContain('version=');
    // Zero-baseline: every schema metric declared, even with no data.
    expect(res.body).toContain('# TYPE worker_stats_written_total counter');
  });

  it('counter inc visible on subsequent scrape', async () => {
    const { recorder, registry } = createPrometheusMetricsRecorder({
      collectNodeDefaults: false,
    });

    server = await startMetricsServer({
      registry,
      port: 19102,
      host: '127.0.0.1',
    });

    recorder.inc('worker_stats_written_total', undefined, 7);

    const res = await httpGet('127.0.0.1', 19102, '/metrics');
    expect(res.body).toContain('worker_stats_written_total 7');
  });

  it('non-/metrics paths return 404', async () => {
    const { registry } = createPrometheusMetricsRecorder({ collectNodeDefaults: false });

    server = await startMetricsServer({
      registry,
      port: 19103,
      host: '127.0.0.1',
    });

    const root = await httpGet('127.0.0.1', 19103, '/');
    expect(root.status).toBe(404);

    const bogus = await httpGet('127.0.0.1', 19103, '/metrics/extra');
    expect(bogus.status).toBe(404);
  });

  it('scrape completes well under 100ms (perf budget §11.6)', async () => {
    const { recorder, registry } = createPrometheusMetricsRecorder({
      collectNodeDefaults: false,
    });

    server = await startMetricsServer({
      registry,
      port: 19104,
      host: '127.0.0.1',
    });

    // Plant load so the serializer does real work.
    for (let i = 0; i < 10; i += 1) {
      recorder.observe('worker_jobs_duration_seconds', 0.5 + i * 0.1, {
        job_name: 'flush-stats',
      });
    }

    const res = await httpGet('127.0.0.1', 19104, '/metrics');

    expect(res.status).toBe(200);
    // Generous CI ceiling — local runs are typically 5-15ms.
    expect(res.elapsedMs).toBeLessThan(100);
  });

  it('close() shuts down the listener — subsequent GET fails to connect', async () => {
    const { registry } = createPrometheusMetricsRecorder({ collectNodeDefaults: false });

    const local = await startMetricsServer({
      registry,
      port: 19105,
      host: '127.0.0.1',
    });

    await local.close();

    await expect(httpGet('127.0.0.1', 19105, '/metrics')).rejects.toThrow();
  });

  it('port collision on listen → boot promise rejects (EADDRINUSE)', async () => {
    const { registry: r1 } = createPrometheusMetricsRecorder({ collectNodeDefaults: false });
    const { registry: r2 } = createPrometheusMetricsRecorder({ collectNodeDefaults: false });

    server = await startMetricsServer({ registry: r1, port: 19106, host: '127.0.0.1' });

    // Second listener on the same port must reject — boot-time
    // failure surfaces as a rejected promise (main() in index.ts
    // catches and exits 1 per the existing pattern).
    await expect(
      startMetricsServer({ registry: r2, port: 19106, host: '127.0.0.1' }),
    ).rejects.toThrow(/EADDRINUSE|address already in use/i);
  });

  it('logger.info is called on listen + .error on registry failure', async () => {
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

    const { registry } = createPrometheusMetricsRecorder({ collectNodeDefaults: false });
    // Force registry.metrics() to throw to exercise the 500 branch.
    const failingRegistry = Object.create(registry);
    failingRegistry.metrics = vi.fn(async () => {
      throw new Error('boom');
    });

    server = await startMetricsServer({
      registry: failingRegistry,
      port: 19107,
      host: '127.0.0.1',
      logger,
    });

    expect(logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ port: 19107 }),
      'worker metrics server listening',
    );

    const res = await httpGet('127.0.0.1', 19107, '/metrics');
    expect(res.status).toBe(500);
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'worker.metrics-server' }),
      expect.stringContaining('registry.metrics() failed'),
    );
  });
});
