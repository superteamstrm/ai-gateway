import type {
  ApiKeyService,
  ChatService,
  JwtService,
  MetricsRecorder,
  QueueService,
  RateLimitService,
  ReadinessProbe,
  SentryHandle,
  StatsService,
  StorageProvider,
  UsageService,
} from '@ai-gateway/core';
import { noopMetricsRecorder } from '@ai-gateway/core';
import type { MetricsRegistry } from '@ai-gateway/core';
import Fastify, {
  type FastifyBaseLogger,
  type FastifyInstance,
  type FastifyServerOptions,
} from 'fastify';
import { type SerializerFn, stdSerializers } from 'pino';
import { type ShutdownLifecycle, registerShutdownHooks } from './lifecycle.js';
import { adminAuthPlugin } from './plugins/admin-auth.js';
import { authPlugin } from './plugins/auth.js';
import { errorHandlerPlugin } from './plugins/error.js';
import { rateLimitPlugin } from './plugins/rate-limit.js';
import { registerAdminUsageRoute } from './routes/admin/usage.js';
import { registerChatCompletionsRoute } from './routes/chat/completions.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerQueueImagesUploadRoute } from './routes/images/upload.js';
import { registerMetricsRoute } from './routes/metrics.js';
import { registerQueueResultRoute } from './routes/queue/result.js';
import { registerQueueStatusRoute } from './routes/queue/status.js';
import { registerQueueSubmitRoute } from './routes/queue/submit.js';
import { registerStatsMeRoute } from './routes/stats/me.js';

/**
 * Default pino serializers attached to every Fastify logger created by
 * `buildApp`. Just `cause` for now — Fastify wires its own request /
 * response / error serializers and they conflict with pino's
 * `stdSerializers.{req,res,err}` signatures (Fastify expects
 * `FastifyRequest`, pino expects `IncomingMessage`).
 *
 * Why `cause`: when any log call includes `cause: someError`, pino
 * renders the full nested error (message, type, stack) instead of
 * coercing it to `[object Object]`. ARCHITECTURE.md §10.5 requires
 * this — `errorHandlerPlugin` emits `cause: err.cause` on AppError
 * 5xx; without this serializer the field is opaque in logs and
 * useless for Sentry. Note that pino auto-serializes `Error`
 * instances on the `err` key — so we don't need an explicit
 * serializer for that field.
 *
 * Exported for tests that build their own pino/Fastify instances
 * and want the same `cause` serialization path the production app
 * sees.
 */
export const defaultLogSerializers: Record<string, SerializerFn> = {
  cause: stdSerializers.err,
};

export interface AuthServices {
  readonly jwtService: Pick<JwtService, 'verify'>;
  readonly apiKeyService: Pick<ApiKeyService, 'verify'>;
}

export interface AppOptions {
  logger?: FastifyServerOptions['logger'];
  /**
   * Pre-built logger instance (e.g. pino with a Sentry multistream).
   * Fastify 5 takes an instance via `loggerInstance` — distinct from
   * the `logger` config option. `di.ts` passes the gateway's
   * constructed pino here; tests/default use the `logger` config.
   * Mutually exclusive with `logger` (Fastify rejects both).
   */
  loggerInstance?: FastifyBaseLogger;
  bodyLimit?: FastifyServerOptions['bodyLimit'];
  /**
   * When provided, the gateway mounts an auth-protected /v1 scope. Omitted in
   * smoke tests for /health to keep them dependency-free.
   */
  authServices?: AuthServices;
  /**
   * Queue-domain service. When provided, the /v1 scope registers
   * `POST /v1/queue/submit` and (later) the status/result routes.
   * Pass-through so tests can inject a mock without touching DB /
   * provider plumbing.
   */
  queueService?: QueueService;
  /**
   * Chat-domain service (synchronous LLM completions). When provided, the
   * /v1 scope registers `POST /v1/chat/completions` (provider `google` /
   * Gemini). Opt-in: di.ts only builds + passes it when GEMINI_API_KEY is
   * set, so fal-only deploys never mount the route.
   */
  chatService?: Pick<ChatService, 'complete'>;
  /**
   * Rate-limit service. When provided, the rate-limit plugin is
   * registered in the /v1 scope (after auth). When omitted, no
   * rate-limiting is applied — useful for unit tests that focus
   * on a single route's behavior.
   */
  rateLimitService?: RateLimitService;
  /**
   * Storage-domain provider + the default fal API key for upload
   * tokens. When provided, the /v1 scope registers
   * `POST /v1/images/upload` with a scoped multipart parser
   * (20 MB limit, 1 file, no fields).
   */
  storage?: {
    readonly provider: StorageProvider;
    readonly defaultFalApiKey: string;
  };
  /**
   * Stats orchestrator. When provided, the /v1 scope registers
   * `GET /v1/stats/me` (Stage 10). Same auth + rate-limit scope as
   * queue / upload — the rate-limit ZSET entry from this request
   * is reflected back in `response.rate_limit.current_rpm`.
   */
  statsService?: Pick<StatsService, 'getStats'>;
  /**
   * Admin usage export (`GET /v1/admin/usage`). Present only when
   * ADMIN_API_KEY is configured — see the registration block below for
   * why it gets a scope of its own rather than a route in the tenant
   * scope.
   */
  adminUsage?: {
    readonly usageService: Pick<UsageService, 'getUsage'>;
    readonly adminKey: string;
  };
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
  /**
   * Sentry handle. When provided alongside `lifecycle`, a shutdown
   * hook flushes queued error events on SIGTERM (see `lifecycle.ts`).
   */
  sentry?: SentryHandle;
  /**
   * Prometheus registry. When provided, the gateway exposes
   * `GET /metrics` outside the `/v1` scope (same exemption pattern as
   * `/health`). Omitted = no `/metrics` route — the existing test
   * `metrics` field carries the recorder for service emit; the
   * registry is a SEPARATE concern (exposure). C5 wires both
   * env-driven from `loadConfig()`.
   */
  metricsRegistry?: MetricsRegistry;
  /**
   * Stage 12 C3 — readiness probe. When provided, `GET /health/ready`
   * is registered and runs the probe per request (200 if all deps OK,
   * 503 with diagnostic body otherwise). When omitted, /health/ready
   * is NOT registered (Fastify returns 404). Production di.ts wires
   * a real probe against Postgres / Redis / ClickHouse; tests can
   * pass a stub probe that returns canned `ReadinessResult` values.
   */
  readinessProbe?: ReadinessProbe;
}

const defaultLoggerOptions: FastifyServerOptions['logger'] = {
  level: 'info',
  serializers: defaultLogSerializers,
};

export async function buildApp(options: AppOptions = {}): Promise<FastifyInstance> {
  // Fastify 5 separates logger CONFIG (`logger`) from a pre-built
  // instance (`loggerInstance`) and rejects both at once. The gateway's
  // di passes a constructed pino instance (Sentry multistream); tests +
  // the default use a config object.
  const app: FastifyInstance = Fastify({
    ...(options.loggerInstance
      ? { loggerInstance: options.loggerInstance }
      : { logger: options.logger ?? defaultLoggerOptions }),
    bodyLimit: options.bodyLimit ?? 1_048_576,
  });

  await app.register(errorHandlerPlugin);
  await registerHealthRoutes(app, { readinessProbe: options.readinessProbe });

  // `/metrics` mounts OUTSIDE the `/v1` scope so the auth + rate-limit
  // plugins below do NOT apply (same exemption as `/health`). Stage 12
  // private-network deployment shape keeps it from the public internet.
  if (options.metricsRegistry) {
    await registerMetricsRoute(app, { registry: options.metricsRegistry });
  }

  if (options.authServices) {
    const authServices = options.authServices;
    const queueService = options.queueService;
    const chatService = options.chatService;
    const storage = options.storage;
    const rateLimitService = options.rateLimitService;
    const statsService = options.statsService;
    await app.register(
      async (scope) => {
        await scope.register(authPlugin, authServices);
        if (rateLimitService) {
          // Order matters: rate-limit AFTER auth (needs
          // authContext.project), BEFORE any route (body parsing
          // happens at the route layer, so the rate limit fires
          // even for malformed bodies — DDoS protection).
          await scope.register(rateLimitPlugin, {
            rateLimitService,
            metrics: options.metrics ?? noopMetricsRecorder,
          });
        }
        if (queueService) {
          await registerQueueSubmitRoute(scope, { queueService });
          await registerQueueStatusRoute(scope, { queueService });
          await registerQueueResultRoute(scope, { queueService });
        }
        if (chatService) {
          await registerChatCompletionsRoute(scope, { chatService });
        }
        if (storage) {
          // Multipart parser is registered INSIDE the upload route
          // module — scoped to a child Fastify context so the 20 MB
          // body limit and parser only apply to /v1/images/upload,
          // not to the queue routes that take small JSON bodies.
          await scope.register(
            async (uploadScope) => {
              await registerQueueImagesUploadRoute(uploadScope, {
                storageProvider: storage.provider,
                defaultFalApiKey: storage.defaultFalApiKey,
                metrics: options.metrics ?? noopMetricsRecorder,
              });
            },
            { prefix: '' },
          );
        }
        if (statsService) {
          await registerStatsMeRoute(scope, {
            statsService,
            metrics: options.metrics ?? noopMetricsRecorder,
          });
        }
      },
      { prefix: '/v1' },
    );
  }

  // Admin usage export — a SIBLING scope, deliberately not a route inside
  // the tenant scope above. It carries neither `authPlugin` nor
  // `rateLimitPlugin`: the tenant hook establishes "a request may only
  // ever touch authContext.project", and this endpoint reads across
  // projects by design. Registering it here means that hook is not
  // bypassed — it is never installed, so `request.authContext` does not
  // exist on this path at all. Opt-in on ADMIN_API_KEY, the same shape
  // as chat on GEMINI_API_KEY and pika on PIKA_API_KEY.
  if (options.adminUsage) {
    const adminUsage = options.adminUsage;
    await app.register(
      async (scope) => {
        await scope.register(adminAuthPlugin, { adminKey: adminUsage.adminKey });
        await registerAdminUsageRoute(scope, { usageService: adminUsage.usageService });
      },
      { prefix: '/v1' },
    );
  }

  if (options.lifecycle) {
    registerShutdownHooks(app, {
      lifecycle: options.lifecycle,
      metrics: options.metrics ?? noopMetricsRecorder,
      drainTimeoutMs: options.shutdownDrainTimeoutMs,
      sentry: options.sentry,
    });
  }

  return app;
}
