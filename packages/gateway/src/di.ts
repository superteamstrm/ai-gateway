import {
  ApiKeyService,
  FalQueueProvider,
  FalStorageProvider,
  JwtService,
  QueueService,
  RateLimitService,
  createApiKeysRepo,
  createDbClient,
  createProjectsRepo,
  createRedisClient,
  createRedisStorageTokenCache,
  createRequestsRepo,
  schema,
} from '@ai-gateway/core';
import { systemClock } from '@ai-gateway/shared';
import type { AppOptions } from './app.js';
import type { Config } from './config.js';

/**
 * Composition root for the gateway process. Builds every long-lived
 * service from `config` and infrastructure clients (Postgres + Redis),
 * then hands the assembly to `buildApp` as `AppOptions`.
 *
 * **Tests bypass this file** — they construct `buildApp` directly with
 * mocked services (no DB, no Redis, no fal). That's the point of
 * `AppOptions`: di.ts owns wiring for the real process, tests own
 * wiring for the test setup. The two paths share `buildApp` and never
 * race for the same options.
 *
 * Scope today (Stage 5 S6): auth + queue. Stage 8's worker entry
 * point will assemble its own services from the same primitives;
 * Stage 11's metrics/Prom exporter slots into `metrics` here when
 * it lands.
 */
export interface BuiltApp {
  readonly appOptions: AppOptions;
  /**
   * Single teardown call for everything di.ts created. `main()` runs
   * this on process exit — independent from Fastify's onClose hooks,
   * which only handle resources we explicitly hand to
   * `options.lifecycle` (right now: db + redis).
   */
  readonly close: () => Promise<void>;
}

export function buildAppFromConfig(config: Config): BuiltApp {
  const db = createDbClient({ connectionString: config.POSTGRES_URL, schema });
  const redis = createRedisClient({ url: config.REDIS_URL });

  const projectsRepo = createProjectsRepo(db);
  const apiKeysRepo = createApiKeysRepo(db);
  const requestsRepo = createRequestsRepo(db);

  const jwtService = new JwtService({ redis, projectsRepo });
  const apiKeyService = new ApiKeyService({ apiKeysRepo, redis });

  // FalQueueProvider is per-process; per-call apiKey is resolved in
  // QueueService (`project.falApiKey ?? config.FAL_API_KEY`).
  const provider = new FalQueueProvider();

  const queueService = new QueueService({
    provider,
    requestsRepo,
    defaultFalApiKey: config.FAL_API_KEY,
    clock: systemClock,
  });

  // Storage: one provider per process, one Redis-backed token cache
  // pointed at the same Redis as auth caches. Token TTL math
  // (safety margin + 24h cap) lives inside the cache factory.
  const storageProvider = new FalStorageProvider({
    tokenCache: createRedisStorageTokenCache({ redis }),
  });

  // Rate limit: one service per process, sharing the same Redis
  // as auth caches. defaultRpm = 60 per ARCHITECTURE.md §7.4;
  // Stage 12 can pipe env override here without changing service
  // code.
  const rateLimitService = new RateLimitService({ redis });

  return {
    appOptions: {
      logger: { level: config.LOG_LEVEL },
      authServices: { jwtService, apiKeyService },
      queueService,
      rateLimitService,
      storage: { provider: storageProvider, defaultFalApiKey: config.FAL_API_KEY },
      lifecycle: { db, redis },
    },
    close: async () => {
      // Symmetric with the lifecycle hooks (redis quit first, then
      // db) — covers the case where main() needs to clean up before
      // Fastify itself has been started (e.g. startup error).
      await Promise.allSettled([redis.quit(), db.close()]);
    },
  };
}
