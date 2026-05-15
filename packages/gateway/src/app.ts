import type { ApiKeyService, JwtService, MetricsRecorder } from '@ai-gateway/core';
import { noopMetricsRecorder } from '@ai-gateway/core';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import { type ShutdownLifecycle, registerShutdownHooks } from './lifecycle.js';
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
  /**
   * Shutdown lifecycle handles. When provided, `buildApp` registers Fastify
   * `onClose` hooks for db, redis and statsWriter (LIFO execution — see
   * `lifecycle.ts`).
   */
  lifecycle?: ShutdownLifecycle;
  /** Metrics recorder used by the shutdown hooks. Defaults to noop. */
  metrics?: MetricsRecorder;
  /** Sub-timeout for the statsWriter drain hook (ms). Default 5000. */
  shutdownDrainTimeoutMs?: number;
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

  if (options.lifecycle) {
    registerShutdownHooks(app, {
      lifecycle: options.lifecycle,
      metrics: options.metrics ?? noopMetricsRecorder,
      drainTimeoutMs: options.shutdownDrainTimeoutMs,
    });
  }

  return app;
}
