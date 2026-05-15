import type { ApiKeyService, JwtService } from '@ai-gateway/core';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { authPlugin } from './plugins/auth.js';
import { errorHandlerPlugin } from './plugins/error.js';
import { registerHealthRoutes } from './routes/health.js';

export interface AuthServices {
  readonly jwtService: Pick<JwtService, 'verify'>;
  readonly apiKeyService: Pick<ApiKeyService, 'verify'>;
}

export interface AppOptions {
  logger?: FastifyServerOptions['logger'];
  bodyLimit?: FastifyServerOptions['bodyLimit'];
  /**
   * When provided, the gateway mounts an auth-protected /v1 scope. Omitted in
   * smoke tests for /health to keep them dependency-free.
   */
  authServices?: AuthServices;
}

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({
    logger: options.logger ?? { level: 'info' },
    bodyLimit: options.bodyLimit ?? 1_048_576,
  });

  await app.register(errorHandlerPlugin);
  await registerHealthRoutes(app);

  if (options.authServices) {
    const services = options.authServices;
    await app.register(
      async (scope) => {
        await scope.register(authPlugin, services);
        // /v1/* routes register here in subsequent stages (queue, images, stats).
      },
      { prefix: '/v1' },
    );
  }

  return app;
}
