import { type Server, createServer } from 'node:http';
import type { Logger, MetricsRegistry } from '@ai-gateway/core';

export interface MetricsServerOptions {
  readonly registry: MetricsRegistry;
  /**
   * TCP port to bind. The worker process has no other HTTP listener,
   * so any port that doesn't collide with the host's docker-compose
   * map works. See `WORKER_METRICS_PORT` env (default 9100) — note
   * the 9100 collision risk with `node_exporter` if added to the
   * same host later (§11.6 D1 decision footer). 9091 (pushgateway)
   * is a safer alternative if that scenario materializes.
   */
  readonly port: number;
  /**
   * Listen host. Default `'0.0.0.0'` so docker-compose port mapping
   * works; tests pass `'127.0.0.1'` to avoid binding the wider
   * interface.
   */
  readonly host?: string;
  readonly logger?: Logger;
}

export interface MetricsServer {
  /** Address the server is bound to. Useful for tests. */
  readonly address: { host: string; port: number };
  /** Graceful shutdown — waits for in-flight requests to drain. */
  close(): Promise<void>;
}

/**
 * Worker-side Prometheus scrape target.
 *
 * The worker process has no business HTTP routes (it ticks the
 * scheduler and idles). Prometheus's PULL model still requires
 * a network-reachable endpoint, so we boot a minimal
 * `http.createServer` on a configurable port. `GET /metrics`
 * returns the Prometheus exposition text; everything else is 404.
 *
 * ## Auth / network posture
 *
 * Same as the gateway's `/metrics` (§11.6) — no auth. Stage 12
 * deployment topology keeps the worker process behind the same
 * private network boundary as the gateway. The endpoint reveals
 * operational metadata only (no PII, no secrets).
 *
 * ## Lifecycle
 *
 * The worker's `main()` boot sequence creates this server BEFORE
 * scheduling jobs so the very first Prometheus scrape after
 * deploy sees the metric inventory at zero baseline.
 *
 * Shutdown is LIFO with the rest of the worker's cleanup
 * (`gracefulShutdown` in `index.ts`): server.close() runs after
 * scheduler.stop() so a final scrape during shutdown still
 * succeeds — the listener stays up while the last tick drains.
 *
 * ## Failure modes
 *
 * - Port collision on boot → the underlying `server.listen` emits
 *   `EADDRINUSE`. We surface that via the `once('error')` listener
 *   so the boot promise rejects — main() catches it as a startup
 *   failure (logged + exit 1) per the existing pattern.
 * - `registry.metrics()` failure → respond 500 with a short error
 *   body. Prometheus's scrape retry covers transient failure; a
 *   persistent failure trips the `up{job=...} == 0` alert
 *   downstream.
 */
export async function startMetricsServer(opts: MetricsServerOptions): Promise<MetricsServer> {
  const host = opts.host ?? '0.0.0.0';
  const { registry, port, logger } = opts;

  const server: Server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/metrics') {
      registry
        .metrics()
        .then((body) => {
          res.writeHead(200, { 'content-type': registry.contentType });
          res.end(body);
        })
        .catch((err: unknown) => {
          logger?.error(
            { err, source: 'worker.metrics-server' },
            'worker metrics: registry.metrics() failed',
          );
          res.writeHead(500, { 'content-type': 'text/plain' });
          res.end('internal error');
        });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error): void => {
      // Only the boot-time error is interesting; later errors are
      // emitted on the server instance after listen() succeeded.
      reject(err);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      resolve();
    });
  });

  logger?.info({ port, host }, 'worker metrics server listening');

  return {
    address: { host, port },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          if (err !== undefined) reject(err);
          else resolve();
        });
      }),
  };
}
