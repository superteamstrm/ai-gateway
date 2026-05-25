import type { FastifyInstance } from 'fastify';

export async function registerHealthRoutes(app: FastifyInstance): Promise<void> {
  app.get('/health', async () => ({ status: 'ok' }));
  // /health/ready intentionally NOT registered. Stage 12 C3 ships a
  // real DB + Redis + ClickHouse reachability probe — until then,
  // Caddy uses /health (liveness) and the absence of /health/ready
  // is the explicit signal that the readiness probe doesn't exist
  // yet. See ARCHITECTURE.md §14 Этап 12 C3.
}
