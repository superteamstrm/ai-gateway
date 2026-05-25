import type { MetricsRecorder, RateLimitService } from '@ai-gateway/core';
import { noopMetricsRecorder } from '@ai-gateway/core';
import { RateLimitError } from '@ai-gateway/shared';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

export interface RateLimitPluginOptions {
  readonly rateLimitService: RateLimitService;
  /**
   * Metrics recorder. Defaults to noop. Stage 11 wires Prometheus.
   * The counter `gateway_rate_limit_blocked_total{auth_source}` is
   * the only metric emitted from this layer — service emits the
   * structured log on its side (see ARCHITECTURE.md §7.4
   * observability split).
   */
  readonly metrics?: MetricsRecorder;
}

const rateLimitPluginImpl: FastifyPluginAsync<RateLimitPluginOptions> = async (app, opts) => {
  const service = opts.rateLimitService;
  const metrics = opts.metrics ?? noopMetricsRecorder;

  app.addHook('onRequest', async (request) => {
    // Runs AFTER the auth plugin's onRequest (declared via
    // `dependencies: ['auth']` on the fp wrapper below), so
    // `request.authContext` is always populated here.
    //
    // Runs BEFORE any body parsing — Fastify's body parser is a
    // preValidation/preHandler concern, not onRequest. This means
    // a malformed JSON POST still counts against the quota; the
    // C4 regression test pins this so a future refactor that
    // moves rate-limit to preValidation (after body parse) fails
    // loudly.
    const { project, source } = request.authContext;
    const decision = await service.consume({
      projectId: project.id,
      limitRpm: project.rateLimitRpm,
      authSource: source,
    });
    if (decision.allowed) return;

    // Plugin-side observability: bounded-label counter only.
    // projectId is intentionally absent from the metric (cardinality
    // discipline — would explode time-series count with one series
    // per tenant). Project context lives in the service log.
    metrics.inc('gateway_rate_limit_blocked_total', {
      auth_source: source,
    });

    throw new RateLimitError('Rate limit exceeded', {
      retryAfterSec: decision.retryAfterSec,
    });
  });
};

/**
 * Per-project sliding-window rate limiter, applied across the
 * whole /v1/* surface. Throws `RateLimitError` (Stage 7 A — now
 * carries `retryAfterSec`) on block; the error plugin handles
 * 429 + `Retry-After` header + standard envelope.
 *
 * ### Hook order
 *
 * Declared `dependencies: ['auth']` on the fastify-plugin
 * wrapper, so Fastify enforces auth → rate-limit registration
 * order at app boot. Both run as `onRequest` hooks; auth's
 * fires first (populating `request.authContext`), rate-limit's
 * second (reading it).
 *
 * ### What's covered
 *
 * Every /v1/* route — submit, status, result, upload, future
 * stats. Protection against both submission-DDoS and polling-DDoS.
 * Health endpoint (/health), `/metrics`, and the future
 * `/health/ready` (Stage 12 C3) are outside the /v1 scope where
 * this plugin lives, so they stay public and un-rate-limited.
 */
export const rateLimitPlugin = fp(rateLimitPluginImpl, {
  name: 'rate-limit',
  dependencies: ['auth'],
});
