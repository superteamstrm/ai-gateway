import type { MetricsRecorder, StatsService } from '@ai-gateway/core';
import { noopMetricsRecorder } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * `GET /v1/stats/me?period=24h|7d|30d` — per-project sliding-window
 * usage summary. See ARCHITECTURE.md §6.6 for the full contract.
 *
 * ## Auth + rate-limit scope
 *
 * Mounted inside the `/v1` scope alongside `queue/*` and
 * `images/upload`. Same auth-plugin scope, same rate-limit-plugin
 * scope. Therefore:
 *
 *   1. Auth plugin populates `request.authContext` (JWT or API key).
 *   2. Rate-limit plugin's `consume()` lands an entry in the ZSET
 *      for THIS request BEFORE the handler runs.
 *   3. Handler calls `statsService.getStats`, which internally calls
 *      `rateLimitService.readOnlyCheck` — that count INCLUDES the
 *      consume() from step 2.
 *
 * Net effect: `rate_limit.current_rpm` in the response includes the
 * `/v1/stats/me` call itself. Operators see real usage. Pinned by
 * §6.6 decision item 4 and `RateLimitReadOnlyCheckResult` JSDoc.
 *
 * ## Why not a separate scope
 *
 * One Stage 10 alternative would have been to mount `/v1/stats/*`
 * outside the rate-limit scope so dashboard polling doesn't eat
 * into the project's per-minute quota. Rejected for two reasons:
 * (a) a runaway dashboard / wedged client could otherwise hammer
 * the endpoint freely, costing CH cycles regardless of the cache;
 * (b) the off-by-one in `current_rpm` is acceptable — observable
 * usage is a fair counter against the quota. If operator pressure
 * mounts on this point, separate scope is a one-line refactor in
 * `app.ts`.
 *
 * ## Metrics
 *
 * - `gateway_stats_requests_total{period, auth_source}` — counter,
 *   incremented unconditionally per request. Bounded labels: 3
 *   periods × 2 auth sources = 6 series.
 *
 * Cache hit / miss / corruption / error counters live in
 * `StatsService`. The route-layer counter is the entry point
 * volume; the service-layer counters break down WHY (live CH vs.
 * cached).
 *
 * ## Errors
 *
 * - Malformed `period` (not in {24h, 7d, 30d}) → `ValidationError`
 *   → 400 via the error plugin's standard envelope.
 * - StatsService failures (CH 502, rate-limit Redis error, etc.)
 *   propagate as-is to the error plugin.
 */
const QuerySchema = z.object({
  period: z.enum(['24h', '7d', '30d']).default('24h'),
});

export interface StatsMeRouteOptions {
  readonly statsService: Pick<StatsService, 'getStats'>;
  /**
   * Metrics recorder. Defaults to noop. Stage 11 wires Prometheus.
   * The route-side counter is `gateway_stats_requests_total{period,
   * auth_source}` — projectId intentionally absent (cardinality
   * discipline — bounded by 6 series across both labels).
   */
  readonly metrics?: MetricsRecorder;
}

export async function registerStatsMeRoute(
  app: FastifyInstance,
  opts: StatsMeRouteOptions,
): Promise<void> {
  const metrics = opts.metrics ?? noopMetricsRecorder;

  app.get('/stats/me', async (request, _reply) => {
    const parsed = QuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const { period } = parsed.data;
    const { project, source } = request.authContext;

    metrics.inc('gateway_stats_requests_total', { period, auth_source: source });

    return opts.statsService.getStats({
      projectId: project.id,
      period,
      limitRpm: project.rateLimitRpm,
      // request.signal NOT forwarded — Fastify v5 fires it
      // prematurely (see TODO #20). The StatsService applies its own
      // 10s timeout inside StatsRepo.aggregateByPeriod via
      // AbortSignal.timeout.
    });
  });
}
