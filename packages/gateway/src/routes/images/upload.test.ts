import type {
  ApiKeyService,
  JwtService,
  QueueService,
  StorageProvider,
  StorageUploadInput,
  StorageUploadResult,
} from '@ai-gateway/core';
import {
  type AuthenticatedContext,
  ProviderAuthError,
  ProviderUnavailableError,
  TimeoutError,
  toApiKeyId,
  toProjectId,
} from '@ai-gateway/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * Integration tests for `POST /v1/images/upload`. Same mocking
 * pattern as queue routes — boundary-only, MIME-validator and
 * FalStorageProvider unit tests cover their own logic.
 */

const PROJECT_ID = toProjectId('11111111-1111-1111-1111-111111111111');
const FAKE_FAL_API_KEY = 'env-default-key';

// Real PNG signature — file-type recognizes; validateImageMime
// accepts. Tests that need rejection use other byte patterns.
const VALID_PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

const JWT_CONTEXT: AuthenticatedContext = {
  project: {
    id: PROJECT_ID,
    name: 'jwt-project',
    firebaseAud: 'firebase-aud',
    status: 'active',
    falApiKey: null,
    rateLimitRpm: null,
  },
  source: 'jwt',
  userId: 'firebase-user-1',
};

const API_KEY_CONTEXT: AuthenticatedContext = {
  ...JWT_CONTEXT,
  source: 'api_key',
  userId: undefined,
  apiKeyId: toApiKeyId('22222222-2222-2222-2222-222222222222'),
};

function makeStorageProvider(): StorageProvider & {
  upload: ReturnType<typeof vi.fn>;
} {
  const stub = { upload: vi.fn() };
  return stub as unknown as StorageProvider & typeof stub;
}

function makeMetrics() {
  return { inc: vi.fn(), observe: vi.fn() };
}

type JwtMock = Pick<JwtService, 'verify'>;
type ApiKeyMock = Pick<ApiKeyService, 'verify'>;

interface AppHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  storageProvider: ReturnType<typeof makeStorageProvider>;
  metrics: ReturnType<typeof makeMetrics>;
  jwt: JwtMock & { verify: ReturnType<typeof vi.fn> };
  apiKey: ApiKeyMock & { verify: ReturnType<typeof vi.fn> };
}

async function setup(overrides: { authContext?: AuthenticatedContext } = {}): Promise<AppHandles> {
  const ctx = overrides.authContext ?? JWT_CONTEXT;
  const jwt: JwtMock = { verify: vi.fn(async () => ctx) };
  const apiKey: ApiKeyMock = { verify: vi.fn(async () => ctx) };
  const storageProvider = makeStorageProvider();
  const metrics = makeMetrics();
  const app = await buildApp({
    logger: false,
    authServices: { jwtService: jwt, apiKeyService: apiKey },
    storage: { provider: storageProvider, defaultFalApiKey: FAKE_FAL_API_KEY },
    metrics: metrics as unknown as Parameters<typeof buildApp>[0]['metrics'],
  });
  return {
    app,
    storageProvider,
    metrics,
    jwt: jwt as AppHandles['jwt'],
    apiKey: apiKey as AppHandles['apiKey'],
  };
}

/**
 * Builds a minimal multipart/form-data body for one file part.
 * Hand-rolled (not undici FormData) so the test controls every
 * byte that hits the route — important for the "extra fields are
 * rejected" tests where we want to be sure WE wrote the violation,
 * not the platform.
 */
function multipartBody(
  parts: Array<{
    name: string;
    filename?: string;
    contentType?: string;
    body: Buffer | string;
  }>,
): { contentType: string; body: Buffer } {
  const boundary = `----TestBoundary${Math.random().toString(36).slice(2)}`;
  const sections: Buffer[] = [];
  for (const p of parts) {
    let header = `--${boundary}\r\nContent-Disposition: form-data; name="${p.name}"`;
    if (p.filename !== undefined) header += `; filename="${p.filename}"`;
    header += '\r\n';
    if (p.contentType !== undefined) header += `Content-Type: ${p.contentType}\r\n`;
    header += '\r\n';
    sections.push(Buffer.from(header, 'utf8'));
    sections.push(typeof p.body === 'string' ? Buffer.from(p.body, 'utf8') : p.body);
    sections.push(Buffer.from('\r\n', 'utf8'));
  }
  sections.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body: Buffer.concat(sections),
  };
}

const ALLOWED_RESPONSE_KEYS = ['url', 'provider'] as const;

describe('POST /v1/images/upload — happy paths', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('JWT path: returns 200 + { url, provider } from storage provider', async () => {
    handles = await setup();
    const uploadResult: StorageUploadResult = {
      url: 'https://v3b.fal.media/files/b/abc/x.bin',
      provider: 'fal',
    };
    handles.storageProvider.upload.mockResolvedValue(uploadResult);

    const mp = multipartBody([
      { name: 'file', filename: 'cat.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ url: uploadResult.url, provider: 'fal' });

    // Provider was called with the env-default key + the file bytes
    // round-tripped + the magic-bytes-detected MIME.
    expect(handles.storageProvider.upload).toHaveBeenCalledTimes(1);
    const args = handles.storageProvider.upload.mock.calls[0]?.[0] as StorageUploadInput;
    expect(args.apiKey).toBe(FAKE_FAL_API_KEY);
    expect(args.mimeType).toBe('image/png');
    expect(args.file.byteLength).toBe(VALID_PNG_BYTES.byteLength);
    expect(Buffer.from(args.file)).toEqual(VALID_PNG_BYTES);
  });

  it('API-key path: same DTO; JWT service not consulted', async () => {
    handles = await setup({ authContext: API_KEY_CONTEXT });
    handles.storageProvider.upload.mockResolvedValue({
      url: 'https://v3b.fal.media/files/b/abc/y.bin',
      provider: 'fal',
    });
    const mp = multipartBody([
      { name: 'file', filename: 'pic.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: {
        authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345',
        'content-type': mp.contentType,
      },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(200);
    expect(handles.apiKey.verify).toHaveBeenCalledTimes(1);
    expect(handles.jwt.verify).not.toHaveBeenCalled();
  });

  it('client-supplied Content-Type on the part is IGNORED — MIME detected from bytes', async () => {
    // Defense pin: attacker sends `Content-Type: image/png` over
    // bytes that are NOT a png. Validator MUST reject based on
    // magic bytes alone. Here we send a valid PNG with Content-Type
    // text/plain — validator detects png from bytes and accepts.
    // (The malicious-claim case is covered in the rejection block
    // below — text bytes with Content-Type image/png.)
    handles = await setup();
    handles.storageProvider.upload.mockResolvedValue({
      url: 'https://v3b.fal.media/files/b/abc/z.bin',
      provider: 'fal',
    });
    const mp = multipartBody([
      {
        name: 'file',
        filename: 'mislabeled.txt',
        contentType: 'text/plain',
        body: VALID_PNG_BYTES,
      },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(200);
    expect(handles.storageProvider.upload.mock.calls[0]?.[0].mimeType).toBe('image/png');
  });
});

describe('POST /v1/images/upload — auth errors', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('401 AUTH_FAILED when Authorization header is missing', async () => {
    handles = await setup();
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(401);
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });
});

describe('POST /v1/images/upload — multipart rejection (strict limits)', () => {
  let handles: AppHandles;

  beforeEach(async () => {
    handles = await setup();
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it('400 VALIDATION when client sends 2 files (regression for files: 1 limit)', async () => {
    const mp = multipartBody([
      { name: 'file', filename: 'one.png', contentType: 'image/png', body: VALID_PNG_BYTES },
      { name: 'file', filename: 'two.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });

  it('400 VALIDATION when client sends an extra non-file field (fields: 0 regression)', async () => {
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
      { name: 'debug', body: 'true' },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });

  it('400 when no `file` part is present', async () => {
    const mp = multipartBody([{ name: 'other', body: 'whatever' }]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });

  it('400 when body is not multipart at all', async () => {
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': 'application/json' },
      payload: JSON.stringify({ foo: 'bar' }),
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /v1/images/upload — additional rejection regression tests', () => {
  let handles: AppHandles;

  beforeEach(async () => {
    handles = await setup();
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it('text field WITHOUT a file part → 400 VALIDATION', async () => {
    // Pin: a client that mistakenly POSTs only a `name=foo` field
    // (forgetting the file) MUST get a 400, not a 500 or a
    // silent success. The fields:0 limit fires before we even
    // hit the "no file part" branch.
    const mp = multipartBody([{ name: 'name', body: 'foo' }]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });

  it('claimed MIME image/png on text bytes → 400 VALIDATION (mime_not_allowed)', async () => {
    // The canonical attacker scenario: Content-Type header says
    // image/png, but the bytes are plain text "hello world". The
    // route MUST detect this from magic bytes (file-type returns
    // undefined → detected='unknown') and reject. This is the
    // failure mode that justifies the entire validator existing.
    const mp = multipartBody([
      {
        name: 'file',
        filename: 'fake.png',
        contentType: 'image/png',
        body: Buffer.from('hello world, very much not a png at all'),
      },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });

  it('empty (0-byte) file part → 400 VALIDATION', async () => {
    // A 0-byte body fails the 12-byte minimum in validateImageMime
    // (too_small branch). Distinct from "no file part" because the
    // multipart envelope IS present and well-formed — just empty.
    const mp = multipartBody([
      { name: 'file', filename: 'empty.png', contentType: 'image/png', body: Buffer.alloc(0) },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });
});

describe('POST /v1/queue/submit — multipart scope isolation regression', () => {
  // The multipart parser is registered inside an inner scope under
  // /v1, so it must NOT bleed into the queue routes. A client that
  // POSTs multipart/form-data to /v1/queue/submit should get a
  // generic JSON-body validation failure, NOT a multipart-parser
  // error. Pinned so a careless future refactor (e.g. moving the
  // multipart plugin to the global scope or the /v1 parent scope)
  // breaks this test loudly.
  it('queue submit with multipart Content-Type → 400 without multipart-error cause', async () => {
    // Build an app that has BOTH queueService AND storage so the
    // queue/submit and images/upload routes are both mounted.
    // Then POST a multipart body to /v1/queue/submit and assert
    // the multipart parser DID NOT fire — error message must be
    // a JSON-body or Zod error, not a multipart limit error.
    const jwt: JwtMock = { verify: vi.fn(async () => JWT_CONTEXT) };
    const apiKey: ApiKeyMock = { verify: vi.fn(async () => JWT_CONTEXT) };
    const storageProvider = makeStorageProvider();
    const queueService = {
      submit: vi.fn(),
      getStatus: vi.fn(),
      getResult: vi.fn(),
    } as unknown as QueueService;

    const { buildApp: build } = await import('../../app.js');
    const app = await build({
      logger: false,
      authServices: { jwtService: jwt, apiKeyService: apiKey },
      queueService,
      storage: { provider: storageProvider, defaultFalApiKey: FAKE_FAL_API_KEY },
    });

    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/queue/submit',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });

    // 4xx (not 500). Either Fastify rejects the multipart body
    // upfront as un-parseable JSON or the body is parsed as
    // something and Zod rejects. Pin "4xx, NOT 500" and check
    // the message says nothing about multipart parsing.
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(res.statusCode).toBeLessThan(500);
    const body = res.json();
    // Critical: the multipart parser MUST NOT have fired on this
    // route. If it had, the error message would mention multipart
    // limits / file parsing. Generic JSON / Zod messages don't.
    expect(typeof body.error.message).toBe('string');
    expect(body.error.message.toLowerCase()).not.toContain('multipart');
    expect(body.error.message.toLowerCase()).not.toContain('file part');
    // Queue service should NOT have been called — the body never
    // parsed cleanly through Zod.
    expect(
      (queueService as unknown as { submit: ReturnType<typeof vi.fn> }).submit,
    ).not.toHaveBeenCalled();

    await app.close();
  });
});

describe('POST /v1/images/upload — MIME rejection', () => {
  let handles: AppHandles;

  beforeEach(async () => {
    handles = await setup();
  });

  afterEach(async () => {
    await handles.app.close();
  });

  it('400 VALIDATION when bytes are a disguised .exe (Content-Type image/png ignored)', async () => {
    // The attack vector: malicious client labels their payload as
    // image/png but the bytes are an MZ-header executable. file-type
    // detects the real type and the route rejects.
    const exeBytes = Buffer.from([
      0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00,
      0x00, 0xb8, 0x00, 0x00, 0x00,
    ]);
    const mp = multipartBody([
      { name: 'file', filename: 'cat.png', contentType: 'image/png', body: exeBytes },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });

  it('400 VALIDATION when bytes are GIF (allowed-list filter regression)', async () => {
    const gifBytes = Buffer.from([
      0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00,
    ]);
    const mp = multipartBody([
      { name: 'file', filename: 'anim.gif', contentType: 'image/gif', body: gifBytes },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
    expect(handles.storageProvider.upload).not.toHaveBeenCalled();
  });

  it('400 VALIDATION for too-small file', async () => {
    const mp = multipartBody([
      {
        name: 'file',
        filename: 'tiny.png',
        contentType: 'image/png',
        body: Buffer.from([0x89, 0x50]), // 2 bytes — under the 12-byte minimum
      },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(400);
  });
});

describe('POST /v1/images/upload — storage-provider errors propagate', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('500 PROVIDER_AUTH_FAILED when fal rejects our storage key', async () => {
    handles = await setup();
    handles.storageProvider.upload.mockRejectedValue(
      new ProviderAuthError('fal rejected our key on storage'),
    );
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('PROVIDER_AUTH_FAILED');
  });

  it('502 PROVIDER_UNAVAILABLE when fal storage 5xx', async () => {
    handles = await setup();
    handles.storageProvider.upload.mockRejectedValue(
      new ProviderUnavailableError('fal storage upload returned 503'),
    );
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(502);
    expect(res.json().error.code).toBe('PROVIDER_UNAVAILABLE');
  });

  it('504 TIMEOUT when fal upload exceeds wall-time budget', async () => {
    handles = await setup();
    handles.storageProvider.upload.mockRejectedValue(new TimeoutError('upload timed out'));
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(res.statusCode).toBe(504);
  });
});

describe('POST /v1/images/upload — metrics (S8)', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('success: emits gateway_upload_total{status: success} + bytes + duration histograms with bounded labels', async () => {
    handles = await setup();
    handles.storageProvider.upload.mockResolvedValue({
      url: 'https://v3b.fal.media/files/b/abc/x.bin',
      provider: 'fal',
    });
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });

    // Counter: exact label match. cardinality discipline pinned.
    const incCalls = handles.metrics.inc.mock.calls.filter(
      ([n]: [string]) => n === 'gateway_upload_total',
    );
    expect(incCalls).toHaveLength(1);
    expect(incCalls[0]?.[1]).toEqual({
      provider: 'fal',
      status: 'success',
      auth_source: 'jwt',
    });

    // Histograms: provider only (no auth_source — same discipline
    // as Stage 5 gateway_request_duration_seconds).
    const observeCalls = handles.metrics.observe.mock.calls;
    const bytesCall = observeCalls.find(([n]: [string]) => n === 'gateway_upload_bytes');
    expect(bytesCall?.[1]).toBe(VALID_PNG_BYTES.byteLength);
    expect(bytesCall?.[2]).toEqual({ provider: 'fal' });

    const durationCall = observeCalls.find(
      ([n]: [string]) => n === 'gateway_upload_duration_seconds',
    );
    expect(durationCall).toBeDefined();
    expect(durationCall?.[1]).toBeGreaterThanOrEqual(0);
    expect(durationCall?.[2]).toEqual({ provider: 'fal' });
  });

  it('rejected (MIME validation): emits status=rejected, NO histograms', async () => {
    // Histograms only emit on success — a rejection didn't reach
    // the provider, so bytes/duration aren't meaningful upload
    // measurements (would skew p95 with sub-millisecond datapoints).
    handles = await setup();
    const mp = multipartBody([
      {
        name: 'file',
        filename: 'fake.png',
        contentType: 'image/png',
        body: Buffer.from('hello world, not a png'),
      },
    ]);
    await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });

    expect(handles.metrics.inc).toHaveBeenCalledWith('gateway_upload_total', {
      provider: 'fal',
      status: 'rejected',
      auth_source: 'jwt',
    });
    expect(handles.metrics.observe).not.toHaveBeenCalled();
  });

  it('rejected (extra fields): emits status=rejected', async () => {
    handles = await setup();
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
      { name: 'debug', body: 'true' },
    ]);
    await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(handles.metrics.inc).toHaveBeenCalledWith('gateway_upload_total', {
      provider: 'fal',
      status: 'rejected',
      auth_source: 'jwt',
    });
  });

  it('fail (provider error): emits status=fail, no histograms', async () => {
    handles = await setup();
    handles.storageProvider.upload.mockRejectedValue(
      new ProviderUnavailableError('fal storage 503'),
    );
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    expect(handles.metrics.inc).toHaveBeenCalledWith('gateway_upload_total', {
      provider: 'fal',
      status: 'fail',
      auth_source: 'jwt',
    });
    expect(handles.metrics.observe).not.toHaveBeenCalled();
  });

  it('auth_source=api_key flows through when caller arrives via API key', async () => {
    handles = await setup({ authContext: API_KEY_CONTEXT });
    handles.storageProvider.upload.mockResolvedValue({
      url: 'https://v3b.fal.media/files/b/abc/y.bin',
      provider: 'fal',
    });
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: {
        authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345',
        'content-type': mp.contentType,
      },
      payload: mp.body,
    });
    expect(handles.metrics.inc).toHaveBeenCalledWith('gateway_upload_total', {
      provider: 'fal',
      status: 'success',
      auth_source: 'api_key',
    });
  });
});

describe('POST /v1/images/upload — response info-leak guard', () => {
  let handles: AppHandles;

  afterEach(async () => {
    await handles.app.close();
  });

  it('happy-path body has EXACTLY { url, provider } — no extras', async () => {
    handles = await setup();
    handles.storageProvider.upload.mockResolvedValue({
      url: 'https://v3b.fal.media/files/b/abc/x.bin',
      provider: 'fal',
    });
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual([...ALLOWED_RESPONSE_KEYS].sort());
  });

  it('hostile result with extra fields → none leak (route does NOT spread provider result)', async () => {
    // Regression for "...result" spread mistake — if the route ever
    // changes to `reply.send(result)` instead of explicit field
    // selection, the storage provider's internal fields (apiKey
    // echo, token, etc) would leak. This test pins the explicit
    // selection.
    handles = await setup();
    // biome-ignore lint/suspicious/noExplicitAny: hostile mock shape
    const hostile: any = {
      url: 'https://v3b.fal.media/files/b/abc/x.bin',
      provider: 'fal',
      tokenLeak: 'eyJ-bad',
      apiKey: 'should-never-leak',
    };
    handles.storageProvider.upload.mockResolvedValue(hostile);
    const mp = multipartBody([
      { name: 'file', filename: 'x.png', contentType: 'image/png', body: VALID_PNG_BYTES },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    const serialized = JSON.stringify(res.json());
    for (const needle of ['tokenLeak', 'apiKey', 'eyJ-bad', 'should-never-leak']) {
      expect(serialized, `must not contain ${JSON.stringify(needle)}`).not.toContain(needle);
    }
  });

  it('rejection bodies follow the standard {error: {code, message}} envelope', async () => {
    handles = await setup();
    const mp = multipartBody([
      {
        name: 'file',
        filename: 'tiny.png',
        contentType: 'image/png',
        body: Buffer.from([0xff, 0xff]),
      },
    ]);
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/images/upload',
      headers: { authorization: 'Bearer eyJ-fake-jwt', 'content-type': mp.contentType },
      payload: mp.body,
    });
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['error']);
    expect(Object.keys(body.error).sort()).toEqual(['code', 'message']);
    expect(body.error.code).toBe('VALIDATION');
  });
});
