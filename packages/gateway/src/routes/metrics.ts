import type { MetricsRegistry } from '@ai-gateway/core';
import type { FastifyInstance } from 'fastify';

export interface MetricsRouteOptions {
  /**
   * Pre-built Prometheus registry from
   * `createPrometheusMetricsRecorder({ registry })`. The route layer
   * is a thin scrape adapter — all schema and metric instances live in
   * the recorder. The type is re-exported from `@ai-gateway/core` so
   * this layer doesn't import prom-client directly.
   */
  readonly registry: MetricsRegistry;
}

/**
 * `GET /metrics` — Prometheus scrape target for the gateway process.
 *
 * ## Scope and auth posture
 *
 * Registered OUTSIDE the `/v1` scope alongside `/health` (and the
 * future `/health/ready` once Stage 12 C3 ships the real probe).
 * Same exemption rationale:
 *
 *   - Auth plugin would require an Authorization header — Prometheus
 *     scrapers don't carry JWTs.
 *   - Rate-limit plugin would block recurring scrapes (typically
 *     every 15 s) and the response body itself is not request-scoped
 *     data anyway.
 *
 * Stage 12 deployment topology keeps the endpoint inside the private
 * network boundary (no public exposure). If a future Stage exposes
 * the gateway over the open internet, this route MUST move behind
 * an internal-only listener or basic-auth — the body reveals
 * operational metadata that doesn't belong to the public.
 *
 * ## Performance budget
 *
 * Per §11.6 — the scrape must complete in **< 100 ms** wall-clock to
 * respect Prometheus's operator-pattern convention. At ~200 series
 * (§11.7), `registry.metrics()` serializes in ~5–15 ms; the C15 live
 * e2e includes a regression test that pulls the endpoint and asserts
 * the response time.
 *
 * ## Content-Type
 *
 * `text/plain; version=0.0.4; charset=utf-8` — Prometheus exposition
 * format. The exact value comes from `registry.contentType`, which is
 * the prom-client constant. Always go through the registry value, not
 * a hand-rolled string — newer Prometheus versions may bump the format
 * version, and prom-client tracks that for us.
 *
 * ## Failure mode
 *
 * `registry.metrics()` can in principle throw on a malformed
 * collector. We let the error propagate to Fastify's default 500
 * handler — Prometheus's scrape retry covers transient failure,
 * and a persistent failure should page the on-call (a `/metrics`
 * outage means we're blind, not that traffic is broken).
 */
export async function registerMetricsRoute(
  app: FastifyInstance,
  opts: MetricsRouteOptions,
): Promise<void> {
  app.get('/metrics', async (_request, reply) => {
    const body = await opts.registry.metrics();
    reply.header('content-type', opts.registry.contentType);
    return body;
  });
}
