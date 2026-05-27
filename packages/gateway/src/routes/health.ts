import type { ReadinessProbe } from '@ai-gateway/core';
import type { FastifyInstance } from 'fastify';

export interface RegisterHealthRoutesOptions {
  /**
   * Stage 12 C3. When provided, `GET /health/ready` is registered
   * and runs the probe per request. When omitted (e.g. unit tests
   * that only care about /health liveness), /health/ready is NOT
   * registered — Fastify returns 404, matching the pre-C3 stub-
   * removal state and signaling "readiness check unavailable" to
   * any caller wired against the wrong build.
   */
  readonly readinessProbe?: ReadinessProbe;
}

export async function registerHealthRoutes(
  app: FastifyInstance,
  options: RegisterHealthRoutesOptions = {},
): Promise<void> {
  app.get('/health', async () => ({ status: 'ok' }));

  const probe = options.readinessProbe;
  if (probe === undefined) return;

  app.get('/health/ready', async (_request, reply) => {
    const result = await probe.check();
    // 200 when every probe is `ok`; 503 if any dep is unhealthy.
    // Body lists every probe's outcome so operators see exactly
    // which dep is down without a separate diagnostic call.
    // Caddy + Compose healthchecks key off the status code only;
    // the body is for humans reading `curl` output.
    reply.code(result.ready ? 200 : 503).send({
      status: result.ready ? 'ready' : 'unready',
      checks: result.checks,
    });
  });
}
