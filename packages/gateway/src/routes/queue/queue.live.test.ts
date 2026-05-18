import {
  ApiKeyService,
  FalQueueProvider,
  JwtService,
  QueueService,
  createApiKeysRepo,
  createDbClient,
  createProjectsRepo,
  createRedisClient,
  createRequestsRepo,
  schema,
} from '@ai-gateway/core';
import { systemClock } from '@ai-gateway/shared';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * End-to-end live test for the gateway's queue routes. Gated by
 * `FAL_LIVE_TEST=1`. Hits the real fal.ai queue API through the full
 * gateway stack: route → auth plugin → QueueService → FalQueueProvider
 * → fal.
 *
 * Closes Stage 5 (S10) — verifies in real traffic what the unit/
 * integration tests covered with mocks.
 *
 * ## Required env
 *
 * - `FAL_LIVE_TEST=1` — opt-in switch. Without it, the whole file
 *   is `describe.skip`'d and the default `pnpm test` run ignores it.
 * - `FAL_API_KEY` — `<KEY_ID>:<SECRET>` from fal dashboard.
 * - `POSTGRES_TEST_URL` — connection string for the test Postgres
 *   instance. The gateway needs auth services that read from real DB.
 * - `REDIS_URL` — the test Redis. ApiKeyService / JwtService cache here.
 * - At least ONE of:
 *     `AGW_LIVE_API_KEY` (default, recommended — faster to mint via
 *       `pnpm create-api-key` and use as Bearer token)
 *     `FIREBASE_JWT_FOR_LIVE_TEST` (additional — exercises the JWT
 *       auth path on top of the API-key path)
 *
 * ## Cost
 *
 * Each run submits one image generation on `fal-ai/flux/schnell` —
 * the cheapest fal-hosted model at the time of this writing (~$0.003
 * per image). Not zero, but small enough that running this on every
 * release is reasonable.
 *
 * ## Setup steps when env is incomplete
 *
 * The test fails loudly with the exact env vars missing. Typical
 * onboarding sequence:
 *
 *   1. docker compose up -d postgres redis  (or use existing infra)
 *   2. pnpm migrate:test
 *   3. pnpm --filter @ai-gateway/scripts exec tsx \
 *        --env-file-if-exists=../.env create-api-key.ts \
 *        --project-id <existing-project-uuid> --label "live-test" --env live
 *   4. Export the printed plaintext: AGW_LIVE_API_KEY="agw_live_..."
 *   5. FAL_LIVE_TEST=1 pnpm test queue.live
 */

const LIVE_ENABLED = process.env.FAL_LIVE_TEST === '1';
const FAL_API_KEY = process.env.FAL_API_KEY ?? '';
const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL ?? '';
const REDIS_URL = process.env.REDIS_URL ?? '';
const AGW_LIVE_API_KEY = process.env.AGW_LIVE_API_KEY ?? '';
const FIREBASE_JWT = process.env.FIREBASE_JWT_FOR_LIVE_TEST ?? '';

const MODEL = 'fal-ai/flux/schnell';
const PROMPT = 'a cat';
const MAX_POLL_WALL_TIME_MS = 60_000;
const POLL_INTERVAL_MS = 2_000;

const writeLine = (s: string): void => {
  process.stdout.write(`[gateway-live] ${s}\n`);
};

/**
 * Throws when FAL_LIVE_TEST=1 is set but the auth credentials and DB
 * URLs aren't. Centralizes the "tell the developer exactly what to
 * set" message so the test failure surfaces actionable guidance,
 * not a generic ENOENT or undefined-property crash.
 */
function assertEnv(): void {
  const missing: string[] = [];
  if (!FAL_API_KEY) missing.push('FAL_API_KEY');
  if (!POSTGRES_TEST_URL) missing.push('POSTGRES_TEST_URL');
  if (!REDIS_URL) missing.push('REDIS_URL');
  if (!AGW_LIVE_API_KEY && !FIREBASE_JWT) {
    missing.push('AGW_LIVE_API_KEY (or FIREBASE_JWT_FOR_LIVE_TEST)');
  }
  if (missing.length === 0) return;
  throw new Error(
    `FAL_LIVE_TEST=1 requires the following env vars; missing: ${missing.join(', ')}.\n` +
      `See packages/gateway/src/routes/queue/queue.live.test.ts JSDoc for setup steps.`,
  );
}

const describeFn = LIVE_ENABLED ? describe : describe.skip;

describeFn('Queue routes (live, FAL_LIVE_TEST=1)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let db: ReturnType<typeof createDbClient>;
  let redis: ReturnType<typeof createRedisClient>;

  beforeAll(async () => {
    assertEnv();
    // Compose the full real stack — same wiring as di.ts but pointed
    // at the test DB. We don't reuse di.ts directly because the test
    // wants explicit handles on `db` and `redis` for teardown.
    db = createDbClient({ connectionString: POSTGRES_TEST_URL, schema });
    redis = createRedisClient({ url: REDIS_URL });

    const projectsRepo = createProjectsRepo(db);
    const apiKeysRepo = createApiKeysRepo(db);
    const requestsRepo = createRequestsRepo(db);

    const jwtService = new JwtService({ redis, projectsRepo });
    const apiKeyService = new ApiKeyService({ apiKeysRepo, redis });
    const provider = new FalQueueProvider();
    const queueService = new QueueService({
      provider,
      requestsRepo,
      defaultFalApiKey: FAL_API_KEY,
      clock: systemClock,
    });

    app = await buildApp({
      logger: false,
      authServices: { jwtService, apiKeyService },
      queueService,
    });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await redis?.quit();
    await db?.close();
  });

  /**
   * Runs the submit → poll → result lifecycle against the live
   * gateway for a single auth token. Asserts:
   *   1. Submit returns 202 with snake_case DTO.
   *   2. Status reaches a terminal state within MAX_POLL_WALL_TIME_MS.
   *   3. Result endpoint behavior matches the terminal status —
   *      `completed` returns raw fal output; anything else surfaces
   *      a typed error.
   * Returns the timing breakdown for the summary line.
   */
  async function runLifecycle(
    label: string,
    authorization: string,
  ): Promise<{ submitMs: number; pollMs: number; pollCount: number; fetchMs: number }> {
    // Submit
    const submitStart = Date.now();
    const submitRes = await app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization },
      payload: { provider: 'fal', model: MODEL, input: { prompt: PROMPT } },
    });
    const submitMs = Date.now() - submitStart;
    expect(submitRes.statusCode, `[${label}] submit body: ${submitRes.payload}`).toBe(202);
    const submitBody = submitRes.json();
    expect(submitBody.status).toBe('queued');
    expect(submitBody.request_id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    const requestId = submitBody.request_id;
    writeLine(`[${label}] submit ok: request_id=${requestId} (${submitMs}ms)`);

    // Poll loop
    const pollStart = Date.now();
    let terminal: 'completed' | 'failed' | 'timeout' | null = null;
    let pollCount = 0;
    while (Date.now() - pollStart < MAX_POLL_WALL_TIME_MS) {
      pollCount++;
      const statusRes = await app.inject({
        method: 'GET',
        url: `/v1/queue/status/${requestId}`,
        headers: { authorization },
      });
      expect(statusRes.statusCode).toBe(200);
      const statusBody = statusRes.json();
      writeLine(`[${label}] poll #${pollCount}: status=${statusBody.status}`);
      if (
        statusBody.status === 'completed' ||
        statusBody.status === 'failed' ||
        statusBody.status === 'timeout'
      ) {
        terminal = statusBody.status;
        break;
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    const pollMs = Date.now() - pollStart;
    expect(terminal, `did not reach terminal in ${MAX_POLL_WALL_TIME_MS}ms`).not.toBeNull();

    // Result
    const fetchStart = Date.now();
    const resultRes = await app.inject({
      method: 'GET',
      url: `/v1/queue/result/${requestId}`,
      headers: { authorization },
    });
    const fetchMs = Date.now() - fetchStart;
    if (terminal === 'completed') {
      expect(resultRes.statusCode).toBe(200);
      const output = resultRes.json();
      // flux/schnell returns `images` array. We don't enforce shape
      // strictly (different models, different shapes — gateway is
      // transparent), but `images` is the canonical fal image-gen
      // field and its presence pins the happy path.
      expect(output).toHaveProperty('images');
      expect(Array.isArray(output.images)).toBe(true);
      writeLine(`[${label}] result.images[0].url=${output.images[0]?.url} (${fetchMs}ms)`);
    } else {
      // failed → 422 REQUEST_FAILED; timeout → 422 REQUEST_TIMED_OUT.
      expect(resultRes.statusCode).toBe(422);
      writeLine(`[${label}] result terminal=${terminal}, body code=${resultRes.json().error.code}`);
    }

    return { submitMs, pollMs, pollCount, fetchMs };
  }

  it.skipIf(!AGW_LIVE_API_KEY)(
    'API-key path: submit → poll → result through the real gateway',
    async () => {
      const timing = await runLifecycle('api_key', `Bearer ${AGW_LIVE_API_KEY}`);
      writeLine(
        `[api_key] TIMING: submit=${timing.submitMs}ms poll=${timing.pollMs}ms (${timing.pollCount} polls) fetch=${timing.fetchMs}ms`,
      );
    },
    120_000,
  );

  it.skipIf(!FIREBASE_JWT)(
    'JWT path: submit → poll → result through the real gateway',
    async () => {
      const timing = await runLifecycle('jwt', `Bearer ${FIREBASE_JWT}`);
      writeLine(
        `[jwt] TIMING: submit=${timing.submitMs}ms poll=${timing.pollMs}ms (${timing.pollCount} polls) fetch=${timing.fetchMs}ms`,
      );
    },
    120_000,
  );
});
