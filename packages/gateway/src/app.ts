import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { registerHealthRoutes } from './routes/health.js';

export type AppOptions = Pick<FastifyServerOptions, 'logger' | 'bodyLimit'>;

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? { level: 'info' },
    bodyLimit: options.bodyLimit ?? 1_048_576,
  });

  await registerHealthRoutes(app);

  return app;
}
