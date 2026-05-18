import {
  ApiKeyService,
  FalStorageProvider,
  JwtService,
  createApiKeysRepo,
  createDbClient,
  createProjectsRepo,
  createRedisClient,
  createRedisStorageTokenCache,
  schema,
} from '@ai-gateway/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * Live end-to-end test for `POST /v1/images/upload`. Gated by
 * `FAL_LIVE_TEST=1`. Posts a 1×1 PNG through the full gateway
 * stack (auth → multipart → MIME validator → FalStorageProvider
 * → real fal storage API) and verifies the returned `access_url`
 * is actually fetchable.
 *
 * Closes Stage 6 (C10). The unit tests covered every behavior
 * with mocks; this test verifies the wire shapes agree against
 * production fal.
 *
 * ## Required env (same as queue.live.test.ts)
 *
 * - `FAL_LIVE_TEST=1` — opt-in switch. `describe.skip` otherwise.
 * - `FAL_API_KEY` — `<KEY_ID>:<SECRET>` from fal dashboard.
 * - `POSTGRES_TEST_URL` — test Postgres (gateway uses auth services
 *   that read from real DB).
 * - `REDIS_URL` — test Redis. Token cache + ApiKeyService cache.
 * - At least ONE of:
 *     `AGW_LIVE_API_KEY` (recommended)
 *     `FIREBASE_JWT_FOR_LIVE_TEST` (additional, exercises JWT path)
 *
 * ## Cost
 *
 * Uploads one 67-byte PNG. fal storage is free for small blobs in
 * the v3-cdn-v3 tier; observed `x-fal-billable-units: 0` in
 * pre-D1 verification. No real money moves.
 */

const LIVE_ENABLED = process.env.FAL_LIVE_TEST === '1';
const FAL_API_KEY = process.env.FAL_API_KEY ?? '';
const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL ?? '';
const REDIS_URL = process.env.REDIS_URL ?? '';
const AGW_LIVE_API_KEY = process.env.AGW_LIVE_API_KEY ?? '';
const FIREBASE_JWT = process.env.FIREBASE_JWT_FOR_LIVE_TEST ?? '';

const writeLine = (s: string): void => {
  process.stdout.write(`[upload-live] ${s}\n`);
};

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
    `FAL_LIVE_TEST=1 requires the following env vars; missing: ${missing.join(', ')}.\nSee packages/gateway/src/routes/images/upload.live.test.ts JSDoc for setup steps.`,
  );
}

// 1×1 transparent PNG — 67 bytes, valid PNG signature.
const TINY_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

function multipartBody(
  parts: Array<{ name: string; filename: string; contentType: string; body: Buffer }>,
): {
  contentType: string;
  body: Buffer;
} {
  const boundary = `----TestBoundary${Math.random().toString(36).slice(2)}`;
  const sections: Buffer[] = [];
  for (const p of parts) {
    sections.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"; filename="${p.filename}"\r\nContent-Type: ${p.contentType}\r\n\r\n`,
        'utf8',
      ),
    );
    sections.push(p.body);
    sections.push(Buffer.from('\r\n', 'utf8'));
  }
  sections.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(sections),
  };
}

const describeFn = LIVE_ENABLED ? describe : describe.skip;

describeFn('POST /v1/images/upload (live, FAL_LIVE_TEST=1)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;
  let db: ReturnType<typeof createDbClient>;
  let redis: ReturnType<typeof createRedisClient>;

  beforeAll(async () => {
    assertEnv();
    db = createDbClient({ connectionString: POSTGRES_TEST_URL, schema });
    redis = createRedisClient({ url: REDIS_URL });

    const projectsRepo = createProjectsRepo(db);
    const apiKeysRepo = createApiKeysRepo(db);
    const jwtService = new JwtService({ redis, projectsRepo });
    const apiKeyService = new ApiKeyService({ apiKeysRepo, redis });
    const storageProvider = new FalStorageProvider({
      tokenCache: createRedisStorageTokenCache({ redis }),
    });

    app = await buildApp({
      logger: false,
      authServices: { jwtService, apiKeyService },
      storage: { provider: storageProvider, defaultFalApiKey: FAL_API_KEY },
    });
  }, 30_000);

  afterAll(async () => {
    await app?.close();
    await redis?.quit();
    await db?.close();
  });

  async function runLifecycle(label: string, authorization: string): Promise<void> {
    const mp = multipartBody([
      { name: 'file', filename: 'tiny.png', contentType: 'image/png', body: TINY_PNG },
    ]);

    const start = Date.now();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization, 'content-type': mp.contentType },
      payload: mp.body,
    });
    const elapsed = Date.now() - start;
    writeLine(`[${label}] upload returned ${res.statusCode} in ${elapsed}ms`);
    expect(res.statusCode, `[${label}] body: ${res.payload}`).toBe(200);

    const body = res.json();
    expect(body.provider).toBe('fal');
    expect(body.url).toMatch(/^https:\/\/v3b?\.fal\.media\/files\//);
    writeLine(`[${label}] access_url: ${body.url}`);

    // Round-trip: fetch the URL and verify the bytes match what we
    // uploaded. With raw-bytes upload (Content-Type: image/png in
    // the request), fal preserves the file byte-for-byte. The
    // first iteration of this test used multipart/form-data and
    // got 238 bytes back from a 67-byte upload — that's what
    // caused us to find and fix the upload format. Byte-identity
    // is now a contract worth pinning.
    const fetchStart = Date.now();
    const fetched = await fetch(body.url);
    const fetchElapsed = Date.now() - fetchStart;
    expect(fetched.status).toBe(200);
    const bytes = new Uint8Array(await fetched.arrayBuffer());
    const contentType = fetched.headers.get('content-type') ?? '';
    writeLine(
      `[${label}] CDN fetch: ${fetched.status} ${bytes.byteLength} bytes ` +
        `Content-Type=${contentType} in ${fetchElapsed}ms`,
    );
    expect(bytes.byteLength).toBe(TINY_PNG.byteLength);
    expect(Buffer.from(bytes)).toEqual(TINY_PNG);
    // Content-Type preserved — the CDN response Content-Type
    // must match what we sent on upload. Pinned because the
    // wrong-upload-format bug surfaced as `Content-Type:
    // multipart/form-data` on the CDN response.
    expect(contentType).toMatch(/^image\//);
  }

  it.skipIf(!AGW_LIVE_API_KEY)(
    'API-key path: tiny PNG upload → access_url → CDN serves the same bytes',
    async () => {
      await runLifecycle('api_key', `Bearer ${AGW_LIVE_API_KEY}`);
    },
    120_000,
  );

  it.skipIf(!FIREBASE_JWT)(
    'JWT path: tiny PNG upload → access_url → CDN serves the same bytes',
    async () => {
      await runLifecycle('jwt', `Bearer ${FIREBASE_JWT}`);
    },
    120_000,
  );
});
