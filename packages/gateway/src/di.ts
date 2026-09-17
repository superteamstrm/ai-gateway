import {
  ApiKeyService,
  ChatService,
  FalQueueProvider,
  FalStorageProvider,
  GeminiChatProvider,
  JwtService,
  type Logger,
  type MetricsRecorder,
  type MetricsRegistry,
  PikaQueueProvider,
  PricingService,
  type ProviderBinding,
  ProviderRegistry,
  QueueService,
  RateLimitService,
  type SentryHandle,
  StatsBuffer,
  UsageService,
  clickhouseProbe,
  createApiKeysRepo,
  createClickHouseClient,
  createDbClient,
  createPinoMetricsRecorder,
  createPricingRepo,
  createProjectsRepo,
  createPrometheusMetricsRecorder,
  createReadinessProbe,
  createRedisClient,
  createRedisStorageTokenCache,
  createRequestsRepo,
  createSentryPinoStream,
  createUsageRepo,
  initSentry,
  schema,
} from '@ai-gateway/core';
import { systemClock } from '@ai-gateway/shared';
import type { FastifyBaseLogger } from 'fastify';
import { multistream, pino } from 'pino';
import type { AppOptions } from './app.js';
import { defaultLogSerializers } from './app.js';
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
 * ## Stage 11 observability wiring
 *
 * Two env-driven switches:
 *
 *   - `PROMETHEUS_METRICS=1` → swap pino-based recorder for
 *     `createPrometheusMetricsRecorder` + expose the `/metrics`
 *     route (registry passed via `AppOptions.metricsRegistry`).
 *   - `SENTRY_DSN` non-empty → `initSentry` validates the DSN,
 *     attaches `createSentryPinoStream` to the pino logger via
 *     `multistream` so error+/fatal log records are forwarded to
 *     Sentry without changes to business code.
 *
 * Both are independently togglable — running the gateway with
 * Prometheus but without Sentry (or vice versa) is the dev / CI
 * default path. Wiring stays uniform; the env decides activation.
 */
export interface BuiltApp {
  readonly appOptions: AppOptions;
  /**
   * Sentry handle for graceful shutdown. `main()` awaits
   * `built.sentry.close()` (no-op when DSN was empty) to flush
   * pending events before exit.
   */
  readonly sentry: SentryHandle;
  /**
   * Single teardown call for everything di.ts created. `main()` runs
   * this on process exit — independent from Fastify's onClose hooks,
   * which only handle resources we explicitly hand to
   * `options.lifecycle` (right now: db + redis).
   */
  readonly close: () => Promise<void>;
}

export function buildAppFromConfig(config: Config): BuiltApp {
  // ---- 1) Sentry first -----------------------------------------------
  // Validating SENTRY_DSN before anything else means a malformed env
  // surfaces at boot, not the first error-level log line. initSentry
  // returns a noop handle when DSN is empty — wiring below stays
  // unconditional.
  const sentry = initSentry({
    dsn: config.SENTRY_DSN,
    environment: config.SENTRY_ENVIRONMENT ?? mapNodeEnv(config.NODE_ENV),
    service: 'gateway',
    release: config.GIT_SHA,
  });

  // ---- 2) Pino logger with optional Sentry multistream --------------
  const logger = buildGatewayLogger({
    level: config.LOG_LEVEL,
    sentryEnabled: sentry.enabled,
  });

  // ---- 3) Metrics recorder ------------------------------------------
  // PROMETHEUS_METRICS=1 → Prometheus bundle. Otherwise the existing
  // pino-debug recorder (Stage 3 default). Same MetricsRecorder
  // interface either way; services see one shape.
  let metricsRegistry: MetricsRegistry | undefined;
  const metrics: MetricsRecorder = config.PROMETHEUS_METRICS
    ? (() => {
        const bundle = createPrometheusMetricsRecorder({ logger });
        metricsRegistry = bundle.registry;
        return bundle.recorder;
      })()
    : createPinoMetricsRecorder(logger);

  // ---- 4) Infrastructure clients ------------------------------------
  const db = createDbClient({ connectionString: config.POSTGRES_URL, schema });
  const redis = createRedisClient({ url: config.REDIS_URL });
  // Long-lived ClickHouse client. Used today by the readiness probe
  // (Stage 12 C3); future stats route wiring will share this same
  // connection. Closed alongside db + redis during shutdown.
  const clickhouse = createClickHouseClient({ url: config.CLICKHOUSE_URL });

  // Readiness probe — one canned query against each dep.
  // `pool.query('SELECT 1')`: cheapest Postgres roundtrip; runs
  //   against the gateway role (same role we use for business reads),
  //   so it surfaces auth + connectivity issues both.
  // `redis.ping()`: standard ioredis health probe — throws on failure.
  // `clickhouseProbe`: wraps the @clickhouse/client `Client#ping()`
  //   which returns `{success, error}` (discriminated union) instead
  //   of throwing. The helper unwraps the union and throws on
  //   `success: false`. C3.1 fix for review pass 7 B-1 — the previous
  //   inline `await client.ping()` silently passed regardless of CH
  //   health because the await resolved either way.
  // Per-probe 100ms timeout owned by createReadinessProbe.
  const readinessProbe = createReadinessProbe({
    postgres: async () => {
      await db.pool.query('SELECT 1');
    },
    redis: async () => {
      await redis.ping();
    },
    clickhouse: clickhouseProbe(clickhouse.client),
  });

  const projectsRepo = createProjectsRepo(db);
  const apiKeysRepo = createApiKeysRepo(db);
  const requestsRepo = createRequestsRepo(db);

  const jwtService = new JwtService({ redis, projectsRepo });
  const apiKeyService = new ApiKeyService({ apiKeysRepo, redis });

  // Providers get metrics so `provider_retry_*` lands in Prometheus.
  const provider = new FalQueueProvider({ logger, metrics });

  // Provider registry — fal is always bound; pika is opt-in via
  // PIKA_API_KEY, exactly like chat is opt-in via GEMINI_API_KEY. A
  // `provider: 'pika'` submit against a deployment without the key gets a
  // 400 naming the enabled providers, NOT a 5xx: the client asked for
  // something this deployment does not serve, and that must not page the
  // on-call about a healthy provider.
  const providerBindings = new Map<string, ProviderBinding>([
    [
      'fal',
      {
        provider,
        defaultApiKey: config.FAL_API_KEY,
        // Per-project fal accounts are load-bearing (billing is
        // account-scoped). Pika has no equivalent yet — see
        // ProviderRegistry's JSDoc for why widening ProjectSummary is
        // deliberately deferred.
        resolveProjectKey: (project) => project.falApiKey,
      },
    ],
  ]);
  if (config.PIKA_API_KEY) {
    providerBindings.set('pika', {
      provider: new PikaQueueProvider({
        baseUrl: config.PIKA_BASE_URL,
        logger,
        metrics,
      }),
      defaultApiKey: config.PIKA_API_KEY,
    });
  }
  const providers = new ProviderRegistry(providerBindings);
  logger.info(
    { enabledProviders: providers.enabled(), pikaBaseUrl: config.PIKA_BASE_URL },
    'queue provider registry built',
  );

  // Per-request analytics: PricingService computes cost from the
  // provider's inference time + the pricing table; StatsBuffer pushes
  // the RequestEvent to Redis `stats:buffer`, which the worker's
  // flush-stats job drains into ClickHouse `request_events` (the source
  // for /v1/stats/me, billing reconcile, and the per-project dashboard).
  const pricingService = new PricingService({
    pricingRepo: createPricingRepo(db),
    redis,
    metrics,
    logger,
  });
  const statsBuffer = new StatsBuffer({ redis, metrics });

  const queueService = new QueueService({
    providers,
    requestsRepo,
    clock: systemClock,
    metrics,
    pricingService,
    statsBuffer,
  });

  // Chat (synchronous LLM) — opt-in via GEMINI_API_KEY. Built only when the
  // key is present; otherwise the chat route is never mounted (fal-only
  // deploys unaffected), mirroring the worker's FAL_ADMIN_API_KEY gate.
  // Reuses the SAME pricingService + statsBuffer as the queue path, so chat
  // cost/usage lands in the same ClickHouse request_events + Grafana.
  // Admin usage export — opt-in on ADMIN_API_KEY, same shape as chat on
  // GEMINI_API_KEY. Reuses the gateway's existing ClickHouse client
  // (built above for the readiness probe) rather than opening a second
  // connection pool.
  const adminUsage = config.ADMIN_API_KEY
    ? {
        usageService: new UsageService({
          usageRepo: createUsageRepo({ clickhouse: clickhouse.client }),
          projectsRepo,
          logger,
        }),
        adminKey: config.ADMIN_API_KEY,
      }
    : undefined;
  logger.info(
    { adminUsageEnabled: adminUsage !== undefined },
    adminUsage !== undefined
      ? 'admin usage export enabled (GET /v1/admin/usage, header X-Admin-Key)'
      : 'admin usage export NOT mounted — ADMIN_API_KEY is unset',
  );

  const chatService = config.GEMINI_API_KEY
    ? new ChatService({
        provider: new GeminiChatProvider({ logger, metrics }),
        defaultApiKey: config.GEMINI_API_KEY,
        clock: systemClock,
        pricingService,
        statsBuffer,
        metrics,
        logger,
      })
    : undefined;
  logger.info(
    { chatEnabled: chatService !== undefined },
    chatService !== undefined
      ? 'chat endpoint enabled (provider: google/gemini)'
      : 'chat endpoint NOT mounted — GEMINI_API_KEY is unset',
  );

  const storageProvider = new FalStorageProvider({
    tokenCache: createRedisStorageTokenCache({ redis }),
    metrics,
  });

  const rateLimitService = new RateLimitService({ redis });

  return {
    appOptions: {
      // `buildGatewayLogger` always returns a constructed pino instance,
      // so it goes to Fastify's `loggerInstance` (not the `logger`
      // config option) per Fastify 5's split. The runtime value IS a
      // real pino instance (a FastifyBaseLogger); the project's narrow
      // `Logger` type just omits `silent`/`level`, so we re-launder it
      // the same way `buildGatewayLogger` constructs it.
      loggerInstance: logger as unknown as FastifyBaseLogger,
      authServices: { jwtService, apiKeyService },
      queueService,
      chatService,
      // Present only when ADMIN_API_KEY is set; app.ts mounts the admin
      // scope on its own and skips it entirely when absent.
      ...(adminUsage ? { adminUsage } : {}),
      rateLimitService,
      storage: { provider: storageProvider, defaultFalApiKey: config.FAL_API_KEY },
      lifecycle: { db, redis, clickhouse },
      metrics,
      metricsRegistry,
      readinessProbe,
      // Flush queued Sentry events on steady-state SIGTERM via an
      // onClose hook (lifecycle.ts). `built.close` below only runs on
      // startup failure, so without this a normal deploy never
      // flushed Sentry.
      sentry,
    },
    sentry,
    close: async () => {
      // Sentry first so pending error captures aren't dropped, then
      // infrastructure. Symmetric with the lifecycle hooks (redis
      // quit, then db).
      //
      // ## Why Sentry shutdown lives in two places
      //
      // GATEWAY (here, in `built.close`): runs ONLY on startup failure
      // — `main()` invokes it from the `app.listen` catch block. The
      // happy-path shutdown (SIGTERM during steady-state) is driven by
      // Fastify's `app.close()` → onClose hook chain wired in
      // `registerShutdownHooks` (lifecycle.ts), which now ALSO flushes
      // Sentry (an onClose hook awaiting `sentry.close(2000)`, ordered
      // right after the stats drain). This `built.close` path stays as
      // the startup-failure flush (before `app` is listening, no
      // onClose chain runs yet).
      //
      // WORKER (in `gracefulShutdown` in `index.ts`): the worker has
      // no Fastify lifecycle, so its main() wires shutdown directly
      // via `installSignalHandlers`. `sentry.close()` sits as step 3
      // there — after scheduler.stop + stats drain (so in-flight
      // job-failure captures get queued first), before the metrics
      // listener tears down (so Sentry's outbound HTTP can drain on
      // the same network).
      await sentry.close(2000);
      await Promise.allSettled([redis.quit(), db.close(), clickhouse.close()]);
    },
  };
}

/**
 * Builds the gateway logger. With Sentry disabled we hand Fastify a
 * level + serializer config and let it construct its own pino. With
 * Sentry enabled we MUST construct pino externally so we can wire
 * the Sentry stream alongside stdout via `multistream` — Fastify
 * accepts a fully-constructed pino instance for this case.
 */
function buildGatewayLogger(opts: {
  level: string;
  sentryEnabled: boolean;
}): Logger {
  if (!opts.sentryEnabled) {
    // Fastify-managed pino: simpler, no manual multistream.
    return pino({
      level: opts.level,
      serializers: defaultLogSerializers,
    }) as unknown as Logger;
  }
  const sentryStream = createSentryPinoStream();
  return pino(
    {
      level: opts.level,
      serializers: defaultLogSerializers,
    },
    multistream([
      // stdout for normal logs (every level pino emits).
      { level: 'trace', stream: process.stdout },
      // Sentry transport ONLY sees error+/fatal lines — the stream
      // itself also filters by level, but the pino-side `level:
      // 'error'` lets pino skip the JSON.stringify for sub-error
      // lines that would never reach Sentry anyway.
      { level: 'error', stream: sentryStream },
    ]),
  ) as unknown as Logger;
}

/**
 * Maps `NODE_ENV` to a Sentry environment tag when
 * `SENTRY_ENVIRONMENT` isn't set explicitly.
 *
 * **Identity-only TODAY** — every NODE_ENV value also appears in the
 * SentryEnvironment enum. The function exists as a single deliberate
 * place for future divergence: when Stage 12 deployment topology
 * introduces additional environments (e.g. `staging-eu` vs
 * `staging-us`, or `canary`), `NODE_ENV` will still be coarse
 * (`production`) but the Sentry tag will refine via this mapper. No
 * call site needs to change — only the body grows a switch.
 *
 * Kept in BOTH `gateway/src/di.ts` and `worker/src/di.ts` as a
 * private helper rather than extracted to core: the mapping rules
 * may legitimately differ per service (e.g. worker on canary still
 * pages Sentry, gateway doesn't). Cross-service grep covers the
 * "stays in sync if rules ARE identical" invariant.
 */
function mapNodeEnv(
  nodeEnv: 'development' | 'production' | 'test',
): 'development' | 'staging' | 'production' | 'test' {
  return nodeEnv;
}
