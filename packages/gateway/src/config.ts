import { ValidationError } from '@ai-gateway/shared';
import { z } from 'zod';

/**
 * Gateway process configuration, parsed from env on startup.
 *
 * Zod with `.safeParse` runs once in `main()`. If anything is missing
 * or malformed we throw `ValidationError` synchronously — the process
 * never gets past `app.listen`. CLAUDE.md §11 forbids on-the-fly
 * fallbacks.
 *
 * Adding a new env var: add a field here, add a documented line in
 * `.env.example`, and (if it's required for runtime) make the Zod
 * field non-optional with `.min(1)` so a stray empty assignment in
 * a deployment manifest can't bypass the check.
 */
const ConfigSchema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default('0.0.0.0'),

  /**
   * Default fal.ai API key. Mandatory: the process exits if missing
   * or empty (ARCHITECTURE.md §16 question 2; §6.2). Per-project
   * override `projects.fal_api_key` is optional and resolved at the
   * route layer as `project.fal_api_key ?? config.FAL_API_KEY`.
   *
   * Format: `<KEY_ID>:<SECRET>` exactly as fal provides; we pass it
   * verbatim after the `Key ` Authorization prefix.
   */
  FAL_API_KEY: z.string().min(1, 'FAL_API_KEY is required'),

  /**
   * Google Gemini API key for the LLM chat endpoint
   * (`POST /v1/chat/completions`, provider `google`). OPTIONAL: chat is
   * opt-in. When set, di.ts builds the GeminiChatProvider + ChatService and
   * registers the route; when unset/empty, the chat route is NOT mounted
   * (404) and fal-only deploys are unaffected — mirrors how the worker gates
   * billing-sync on FAL_ADMIN_API_KEY.
   *
   * Empty-string → undefined preprocess (same as GIT_SHA) so a Compose
   * `${GEMINI_API_KEY:-}` substitution producing '' can't crash boot.
   * Sent to Gemini verbatim in the `x-goog-api-key` header.
   */
  GEMINI_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),

  /**
   * Pika API key for the second queue provider (`provider: 'pika'` on
   * `POST /v1/queue/submit`). OPTIONAL and opt-in, exactly like
   * GEMINI_API_KEY: when set, di.ts builds a PikaQueueProvider and adds a
   * `pika` binding to the provider registry; when unset, `provider:
   * 'pika'` is rejected with a 400 naming the enabled providers, and
   * fal-only deploys are byte-for-byte unaffected.
   *
   * Sent verbatim in the `X-API-Key` header. Empty-string → undefined
   * preprocess so a Compose `${PIKA_API_KEY:-}` substitution producing ''
   * cannot crash boot.
   *
   * NOTE: unsetting this is the ONLY kill switch for Pika traffic, and it
   * requires an env edit plus a container restart. There is no per-project
   * enable and no spend cap — see docs/pika-api-notes.md.
   */
  PIKA_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),

  /**
   * Credential for the cross-project admin usage export
   * (`GET /v1/admin/usage`, header `X-Admin-Key`). OPTIONAL and opt-in:
   * unset → the route is NOT mounted at all (404), which is the safe
   * default for an endpoint that reads every tenant's usage and spend.
   *
   * This is the only credential in the system that is not scoped to one
   * project, so treat it accordingly:
   * - Generate it with real entropy, e.g. `openssl rand -base64 36`.
   * - Rotation and revocation are an env edit plus a gateway restart —
   *   there is no `revoked_at` for it. If per-key revocation, expiry or
   *   multiple admin holders are ever needed, this belongs in a table
   *   rather than an env var (TODO #54).
   * - Every accepted admin read is logged as `event: 'admin_read'` — the
   *   only forensic trail this credential has.
   *
   * Empty-string → undefined preprocess so a Compose `${ADMIN_API_KEY:-}`
   * substitution producing '' cannot boot a gateway whose admin key is
   * the empty string.
   */
  ADMIN_API_KEY: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(32).optional()),

  /**
   * Pika API base URL. Defaults to the only host its OpenAPI document
   * declares. Configurable because that host is named `dev` and a
   * production host, if one exists, must be switchable without a code
   * change — see docs/pika-api-notes.md (open question).
   *
   * Empty-string → undefined preprocess, same as PIKA_API_KEY / GEMINI_API_KEY
   * / GIT_SHA. Without it a declared-but-blank `PIKA_BASE_URL=` would be a
   * MALFORMED URL rather than "unset" (`.default()` fires only on undefined),
   * turning a harmless empty assignment into a boot crash-loop.
   */
  PIKA_BASE_URL: z.preprocess(
    (v) => (v === '' ? undefined : v),
    z.string().url('PIKA_BASE_URL must be a valid URL').default('https://api.dev.pika.art'),
  ),

  /**
   * Connection string for the operational Postgres database. Required
   * because every authenticated request hits it (projects / api_keys
   * lookups, requests writes). docker-compose default in
   * `.env.example`.
   */
  POSTGRES_URL: z.string().url('POSTGRES_URL must be a valid URL'),

  /**
   * Connection string for the Redis cache. Required for the auth
   * caches (jwt, api_key) and Stage 3+ stats buffer.
   */
  REDIS_URL: z.string().url('REDIS_URL must be a valid URL'),

  /**
   * Connection string for ClickHouse. Required since Stage 12 C3
   * for the readiness probe (`GET /health/ready`). Pre-C3 the
   * gateway didn't need a CH client directly — stats read paths
   * lived in `core/repositories/stats-repo` constructed in tests
   * with an injected client. C3 adds a long-lived gateway-owned CH
   * client used by the probe AND available for future stats route
   * wiring.
   */
  CLICKHOUSE_URL: z.string().url('CLICKHOUSE_URL must be a valid URL'),

  /**
   * Stage 11 observability switches.
   *
   * `PROMETHEUS_METRICS=1` swaps `createPinoMetricsRecorder` for
   * `createPrometheusMetricsRecorder` AND exposes the `/metrics`
   * scrape endpoint. Default off so unit tests and local-dev
   * stay dependency-free.
   *
   * `SENTRY_DSN` empty → no Sentry init, no transport. Non-empty
   * → fail-fast `ValidationError` on malformed URL (§11.3
   * decision 2). Optional `SENTRY_ENVIRONMENT` overrides the
   * default `NODE_ENV` mapping. Optional `GIT_SHA` is propagated
   * to Sentry's `release` field for deploy-correlation.
   */
  PROMETHEUS_METRICS: z
    .enum(['0', '1', 'true', 'false'])
    .default('0')
    .transform((v) => v === '1' || v === 'true'),
  SENTRY_DSN: z.string().optional(),
  SENTRY_ENVIRONMENT: z.enum(['development', 'staging', 'production', 'test']).optional(),
  // Preprocess empty-string → undefined BEFORE Zod sees the value.
  // Compose's `${GIT_SHA:-}` substitution produces an empty string
  // when the operator's shell doesn't set GIT_SHA (manual deploys —
  // CI deploys always have `github.sha`). Without the preprocess,
  // `.min(1).optional()` rejects empty string (optional() only
  // catches undefined) → ValidationError at boot → container crash
  // loop. C2.2 fix for review pass 6 B.B-1.
  GIT_SHA: z.preprocess((v) => (v === '' ? undefined : v), z.string().min(1).optional()),
});

export type Config = z.infer<typeof ConfigSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = ConfigSchema.safeParse(env);
  if (!parsed.success) {
    throw new ValidationError(
      `Invalid environment configuration:\n${JSON.stringify(parsed.error.format(), null, 2)}`,
    );
  }
  return parsed.data;
}
