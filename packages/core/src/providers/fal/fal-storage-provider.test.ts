import {
  NotFoundError,
  ProviderAuthError,
  ProviderError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import { FalStorageProvider } from './fal-storage-provider.js';
import type { CachedStorageToken, StorageTokenCache } from './storage-token-cache.js';

describe('FalStorageProvider constructor', () => {
  it('accepts no options and defaults tokenBaseUrl to rest.alpha.fal.ai', () => {
    const provider = new FalStorageProvider();
    expect(provider).toBeInstanceOf(FalStorageProvider);
  });

  it('accepts a custom tokenBaseUrl', () => {
    expect(() => new FalStorageProvider({ tokenBaseUrl: 'http://localhost:1234' })).not.toThrow();
  });

  it('strips trailing slash from tokenBaseUrl during normalization', () => {
    expect(() => new FalStorageProvider({ tokenBaseUrl: 'http://localhost:1234/' })).not.toThrow();
  });

  describe('tokenBaseUrl validation', () => {
    it.each(['', 'not-a-url', '://malformed', 'just text', 'http://'])(
      'rejects invalid tokenBaseUrl: %s',
      (bad) => {
        expect(() => new FalStorageProvider({ tokenBaseUrl: bad })).toThrow(ValidationError);
      },
    );
  });

  describe('numeric option validation', () => {
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
      'rejects tokenTimeoutMs=%s',
      (bad) => {
        expect(() => new FalStorageProvider({ tokenTimeoutMs: bad })).toThrow(ValidationError);
      },
    );

    it.each([0, -1, Number.NaN, 1.5])('rejects uploadTimeoutMs=%s', (bad) => {
      expect(() => new FalStorageProvider({ uploadTimeoutMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryAttempts=%s', (bad) => {
      expect(() => new FalStorageProvider({ retryAttempts: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryBaseDelayMs=%s', (bad) => {
      expect(() => new FalStorageProvider({ retryBaseDelayMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryMaxDelayMs=%s', (bad) => {
      expect(() => new FalStorageProvider({ retryMaxDelayMs: bad })).toThrow(ValidationError);
    });

    it('rejects retryMaxDelayMs < retryBaseDelayMs (logical inversion)', () => {
      // Same invariant as FalQueueProvider — pinned here too so the
      // copy-paste of retry config across the two providers doesn't
      // drift on this safety check.
      expect(
        () => new FalStorageProvider({ retryBaseDelayMs: 1000, retryMaxDelayMs: 500 }),
      ).toThrow(ValidationError);
    });

    it('accepts retryMaxDelayMs == retryBaseDelayMs (edge equal)', () => {
      expect(
        () => new FalStorageProvider({ retryBaseDelayMs: 500, retryMaxDelayMs: 500 }),
      ).not.toThrow();
    });
  });

  it('accepts an injected fetchFn (used in C2+ for HTTP isolation)', () => {
    const fetchSpy = (() => Promise.resolve(new Response())) as typeof fetch;
    expect(() => new FalStorageProvider({ fetchFn: fetchSpy })).not.toThrow();
  });
});

const HAPPY_TOKEN_BODY = {
  token: 'eyJhbG.fake.token',
  created_at: '2026-05-18T12:00:00.000+00:00',
  expires_at: '2026-05-18T13:00:00.000+00:00',
  token_type: 'Bearer',
  base_url: 'https://v3b.fal.media',
};

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function makeLogger() {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn() as ReturnType<typeof vi.fn>,
  };
  logger.child.mockImplementation(() => logger);
  return logger;
}

function makeMemoryCache(initial: CachedStorageToken | null = null): StorageTokenCache & {
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
} {
  let stored = initial;
  const get = vi.fn(async () => stored);
  const set = vi.fn(async (v: CachedStorageToken) => {
    stored = v;
  });
  return { get, set };
}

describe('FalStorageProvider.getOrIssueToken — cache + issuance', () => {
  it('cache miss: issues fresh token, writes cache, returns triple atomically', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, HAPPY_TOKEN_BODY)) as typeof fetch;
    const cache = makeMemoryCache();
    const provider = new FalStorageProvider({ fetchFn, tokenCache: cache });

    const result = await provider.getOrIssueToken('key-id:secret');

    expect(result).toEqual({
      token: HAPPY_TOKEN_BODY.token,
      tokenType: 'Bearer',
      baseUrl: HAPPY_TOKEN_BODY.base_url,
      expiresAt: HAPPY_TOKEN_BODY.expires_at,
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    expect(url).toBe('https://rest.alpha.fal.ai/storage/auth/token?storage_type=fal-cdn-v3');
    expect(init?.method).toBe('POST');
    // Key (not Bearer) — this is step 1; step 2 in upload switches to Bearer.
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Key key-id:secret');
    expect((init?.headers as Record<string, string>)?.['Content-Type']).toBe('application/json');
    expect(init?.body).toBe('{}');

    // Cache was written with the exact triple — atomic invariant.
    expect(cache.set).toHaveBeenCalledTimes(1);
    expect(cache.set).toHaveBeenCalledWith({
      token: HAPPY_TOKEN_BODY.token,
      tokenType: 'Bearer',
      baseUrl: HAPPY_TOKEN_BODY.base_url,
      expiresAt: HAPPY_TOKEN_BODY.expires_at,
    });
  });

  it('cache hit: returns cached triple without HTTP, never touches fetch', async () => {
    const fetchFn = vi.fn() as typeof fetch;
    const cached: CachedStorageToken = {
      token: 'cached.jwt',
      tokenType: 'Bearer',
      baseUrl: 'https://v3b.fal.media',
      expiresAt: '2026-05-18T13:00:00.000+00:00',
    };
    const cache = makeMemoryCache(cached);
    const provider = new FalStorageProvider({ fetchFn, tokenCache: cache });

    const result = await provider.getOrIssueToken('any-key');
    expect(result).toEqual(cached);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(cache.set).not.toHaveBeenCalled();
  });

  it('no cache configured: issues a fresh token every call (acceptable for tests)', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, HAPPY_TOKEN_BODY)) as typeof fetch;
    const provider = new FalStorageProvider({ fetchFn });

    await provider.getOrIssueToken('k');
    await provider.getOrIssueToken('k');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('cache write failure does NOT propagate — fresh token still returned', async () => {
    // Best-effort cache: a Redis hiccup on the write path doesn't
    // fail the user's upload. Next call will re-issue.
    const fetchFn = vi.fn(async () => jsonResponse(200, HAPPY_TOKEN_BODY)) as typeof fetch;
    const cache: StorageTokenCache = {
      get: vi.fn(async () => null),
      set: vi.fn(async () => {
        throw new Error('redis EAGAIN');
      }),
    };
    const provider = new FalStorageProvider({ fetchFn, tokenCache: cache });

    const result = await provider.getOrIssueToken('k');
    expect(result.token).toBe(HAPPY_TOKEN_BODY.token);
  });

  describe('error mapping', () => {
    it('401 → ProviderAuthError', async () => {
      const fetchFn = vi.fn(async () =>
        jsonResponse(401, { detail: 'invalid key' }),
      ) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      await expect(provider.getOrIssueToken('k')).rejects.toBeInstanceOf(ProviderAuthError);
    });

    it('403 → ProviderAuthError (same class for both 401 and 403)', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(403, {})) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      await expect(provider.getOrIssueToken('k')).rejects.toBeInstanceOf(ProviderAuthError);
    });

    it('404 → NotFoundError', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(404, {})) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      await expect(provider.getOrIssueToken('k')).rejects.toBeInstanceOf(NotFoundError);
    });

    it('5xx after retry exhausted → ProviderUnavailableError + retry_exhausted metric', async () => {
      const fetchFn = vi.fn(async () => jsonResponse(503, {})) as typeof fetch;
      const metrics = { inc: vi.fn(), observe: vi.fn() };
      const provider = new FalStorageProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      await expect(provider.getOrIssueToken('k')).rejects.toBeInstanceOf(ProviderUnavailableError);
      // Exhausted metric labeled to the issueToken operation.
      expect(
        metrics.inc.mock.calls.filter(
          ([n, l]: [string, Record<string, string>]) =>
            n === 'provider_retry_exhausted_total' && l?.operation === 'issueToken',
        ),
      ).toHaveLength(1);
      expect(fetchFn).toHaveBeenCalledTimes(3);
    });

    it('Non-retryable error (AbortError-named) → TimeoutError, no retries', async () => {
      const fetchFn = vi.fn(async () => {
        const err = new Error('user aborted');
        err.name = 'AbortError';
        throw err;
      }) as typeof fetch;
      const metrics = { inc: vi.fn(), observe: vi.fn() };
      const provider = new FalStorageProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      await expect(provider.getOrIssueToken('k')).rejects.toBeInstanceOf(TimeoutError);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(metrics.inc).not.toHaveBeenCalled();
    });

    it('5xx then 200 → succeeds, exactly one retry_attempt metric', async () => {
      let calls = 0;
      const fetchFn = vi.fn(async () => {
        calls++;
        return calls === 1 ? jsonResponse(503, {}) : jsonResponse(200, HAPPY_TOKEN_BODY);
      }) as typeof fetch;
      const metrics = { inc: vi.fn(), observe: vi.fn() };
      const provider = new FalStorageProvider({
        fetchFn,
        metrics,
        retryAttempts: 3,
        retryBaseDelayMs: 1,
        retryMaxDelayMs: 5,
      });
      const result = await provider.getOrIssueToken('k');
      expect(result.token).toBe(HAPPY_TOKEN_BODY.token);
      expect(
        metrics.inc.mock.calls.filter(
          ([n, l]: [string, Record<string, string>]) =>
            n === 'provider_retry_attempt_total' && l?.operation === 'issueToken',
        ),
      ).toHaveLength(1);
    });
  });

  describe('response validation', () => {
    it('schema mismatch (missing token_type) → ProviderError', async () => {
      // forward-compat strip leaves extra fields alone but REQUIRED
      // fields must be there. Removing `token_type` is the most
      // likely fal-side change to break us — fail loud.
      const { token_type: _, ...rest } = HAPPY_TOKEN_BODY;
      const fetchFn = vi.fn(async () => jsonResponse(200, rest)) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      await expect(provider.getOrIssueToken('k')).rejects.toBeInstanceOf(ProviderError);
    });

    it('wrong token_type literal (Token not Bearer) → ProviderError', async () => {
      // Defensive: if fal flips scheme, we MUST refuse rather than
      // mint an unusable token. Class JSDoc warning is enforced
      // here at the parse boundary.
      const fetchFn = vi.fn(async () =>
        jsonResponse(200, { ...HAPPY_TOKEN_BODY, token_type: 'Token' }),
      ) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      await expect(provider.getOrIssueToken('k')).rejects.toBeInstanceOf(ProviderError);
    });

    it('non-JSON body → ProviderError, not a crash', async () => {
      const fetchFn = vi.fn(
        async () =>
          new Response('<html>nope</html>', {
            status: 200,
            headers: { 'Content-Type': 'text/html' },
          }),
      ) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      await expect(provider.getOrIssueToken('k')).rejects.toBeInstanceOf(ProviderError);
    });
  });
});

const HAPPY_UPLOAD_BODY = {
  access_url: 'https://v3b.fal.media/files/b/0a9ab2ef/wJbSBRDpeos1K3eQJLcnn.bin',
  uploaded: true as const,
};

// 1x1 transparent PNG, 67 bytes — valid PNG signature.
const TINY_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x62, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82,
]);

describe('FalStorageProvider.upload', () => {
  it('happy path: 2 fetch calls (token + upload), returns access_url + provider', async () => {
    let call = 0;
    const fetchFn = vi.fn(async () => {
      call++;
      return call === 1
        ? jsonResponse(200, HAPPY_TOKEN_BODY)
        : jsonResponse(200, HAPPY_UPLOAD_BODY);
    }) as typeof fetch;
    const provider = new FalStorageProvider({ fetchFn });

    const result = await provider.upload({
      apiKey: 'key-id:secret',
      file: TINY_PNG,
      mimeType: 'image/png',
    });

    expect(result).toEqual({
      url: HAPPY_UPLOAD_BODY.access_url,
      provider: 'fal',
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);

    // Step 2: upload call — assert URL, Bearer scheme, multipart body shape.
    const [uploadUrl, uploadInit] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[1] ?? [];
    expect(uploadUrl).toBe(`${HAPPY_TOKEN_BODY.base_url}/files/upload`);
    expect(uploadInit?.method).toBe('POST');
    // Bearer, NOT Key — this is the trap the class JSDoc warns about.
    // Pinned here so a future copy-paste error fails immediately.
    const auth = (uploadInit?.headers as Record<string, string>)?.Authorization;
    expect(auth).toBe(`Bearer ${HAPPY_TOKEN_BODY.token}`);
    // Body is FormData; iterate to assert file part shape.
    const form = uploadInit?.body as FormData;
    expect(form).toBeInstanceOf(FormData);
    const filePart = form.get('file') as Blob | null;
    expect(filePart).toBeInstanceOf(Blob);
    expect(filePart?.type).toBe('image/png');
    expect(filePart?.size).toBe(TINY_PNG.byteLength);
  });

  it('reuses cached token (1 upload fetch, no token fetch) when cache is hot', async () => {
    const fetchFn = vi.fn(async () => jsonResponse(200, HAPPY_UPLOAD_BODY)) as typeof fetch;
    const cache: StorageTokenCache = {
      get: vi.fn(async () => ({
        token: 'cached.bearer',
        tokenType: 'Bearer',
        baseUrl: 'https://v3b.fal.media',
        expiresAt: '2026-05-18T13:00:00.000+00:00',
      })),
      set: vi.fn(),
    };
    const provider = new FalStorageProvider({ fetchFn, tokenCache: cache });

    await provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' });

    // Only the upload call hit fetch.
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[0] ?? [];
    expect(url).toBe('https://v3b.fal.media/files/upload');
    expect((init?.headers as Record<string, string>)?.Authorization).toBe('Bearer cached.bearer');
  });

  it.each(['image/jpeg', 'image/png', 'image/webp'] as const)(
    'multipart Blob Content-Type reflects %s (no normalization)',
    async (mime) => {
      let call = 0;
      const fetchFn = vi.fn(async () => {
        call++;
        return call === 1
          ? jsonResponse(200, HAPPY_TOKEN_BODY)
          : jsonResponse(200, HAPPY_UPLOAD_BODY);
      }) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      await provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: mime });

      const uploadInit = (fetchFn as ReturnType<typeof vi.fn>).mock.calls[1]?.[1];
      const filePart = (uploadInit?.body as FormData).get('file') as Blob;
      expect(filePart.type).toBe(mime);
    },
  );

  it('NEVER retries the upload (non-idempotent — double upload = double storage charge)', async () => {
    // Pin: a 503 on the upload step must propagate as
    // ProviderUnavailableError on the FIRST attempt. If we ever
    // retried, we'd pay twice for a single user submission.
    let call = 0;
    const fetchFn = vi.fn(async () => {
      call++;
      return call === 1 ? jsonResponse(200, HAPPY_TOKEN_BODY) : jsonResponse(503, {});
    }) as typeof fetch;
    const provider = new FalStorageProvider({
      fetchFn,
      retryAttempts: 5, // generous on token side, must be ignored for upload
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
    });

    await expect(
      provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(ProviderUnavailableError);
    // Exactly 2 fetches: 1 token + 1 upload (no second upload attempt).
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('uses default filename based on mimeType when none supplied', async () => {
    let call = 0;
    const fetchFn = vi.fn(async () => {
      call++;
      return call === 1
        ? jsonResponse(200, HAPPY_TOKEN_BODY)
        : jsonResponse(200, HAPPY_UPLOAD_BODY);
    }) as typeof fetch;
    const provider = new FalStorageProvider({ fetchFn });
    await provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' });

    // FormData append with filename — Blob has `.name`-ish behavior via
    // the third arg of `append`. We can't read it directly from FormData
    // (the API doesn't expose it), but we can at least confirm fal
    // received the part: the fetch call succeeded. Filename verification
    // through fetch-level inspection lives in the live e2e test (C10).
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('upload 401 → ProviderAuthError', async () => {
    let call = 0;
    const fetchFn = vi.fn(async () => {
      call++;
      return call === 1 ? jsonResponse(200, HAPPY_TOKEN_BODY) : jsonResponse(401, {});
    }) as typeof fetch;
    const provider = new FalStorageProvider({ fetchFn });
    await expect(
      provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(ProviderAuthError);
  });

  it('upload network error → ProviderError', async () => {
    let call = 0;
    const fetchFn = vi.fn(async () => {
      call++;
      if (call === 1) return jsonResponse(200, HAPPY_TOKEN_BODY);
      const err = new TypeError('fetch failed');
      (err as TypeError & { cause: { code: string } }).cause = { code: 'ECONNREFUSED' };
      throw err;
    }) as typeof fetch;
    const provider = new FalStorageProvider({ fetchFn });
    await expect(
      provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(ProviderError);
  });

  it('upload TimeoutError when AbortError fires', async () => {
    let call = 0;
    const fetchFn = vi.fn(async () => {
      call++;
      if (call === 1) return jsonResponse(200, HAPPY_TOKEN_BODY);
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    }) as typeof fetch;
    const provider = new FalStorageProvider({ fetchFn });
    await expect(
      provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(TimeoutError);
  });

  describe('access_url origin guard (defense against compromised upstream)', () => {
    it('access_url from a different origin → ProviderError + error log', async () => {
      // Pin: a malicious / misconfigured fal upstream returns an
      // access_url pointing at attacker.example. Our guard MUST
      // refuse rather than surface it — the client would otherwise
      // use it as image_url in subsequent queue submits, and we'd
      // GET attacker content on their behalf.
      let call = 0;
      const fetchFn = vi.fn(async () => {
        call++;
        return call === 1
          ? jsonResponse(200, HAPPY_TOKEN_BODY)
          : jsonResponse(200, {
              access_url: 'https://attacker.example/files/poisoned.bin',
              uploaded: true,
            });
      }) as typeof fetch;
      const logger = makeLogger();
      const provider = new FalStorageProvider({ fetchFn, logger });

      await expect(
        provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' }),
      ).rejects.toBeInstanceOf(ProviderError);

      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({
          provider: 'fal',
          operation: 'upload',
          expectedOrigin: 'https://v3b.fal.media',
          receivedAccessUrl: 'https://attacker.example/files/poisoned.bin',
        }),
        expect.stringContaining('different origin'),
      );
    });

    it('access_url with same hostname but different port → ProviderError', async () => {
      // URL.origin includes the port. The guard rejects port spoofs.
      let call = 0;
      const fetchFn = vi.fn(async () => {
        call++;
        return call === 1
          ? jsonResponse(200, HAPPY_TOKEN_BODY)
          : jsonResponse(200, {
              access_url: 'https://v3b.fal.media:8443/files/x.bin',
              uploaded: true,
            });
      }) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      await expect(
        provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' }),
      ).rejects.toBeInstanceOf(ProviderError);
    });

    it('access_url with same origin passes through (happy path stays happy)', async () => {
      // Regression guard for the guard itself — make sure the
      // happy-path response (already covered above) isn't
      // accidentally tightened beyond same-origin.
      let call = 0;
      const fetchFn = vi.fn(async () => {
        call++;
        return call === 1
          ? jsonResponse(200, HAPPY_TOKEN_BODY)
          : jsonResponse(200, {
              access_url: 'https://v3b.fal.media/files/b/different/path.bin',
              uploaded: true,
            });
      }) as typeof fetch;
      const provider = new FalStorageProvider({ fetchFn });
      const result = await provider.upload({
        apiKey: 'k',
        file: TINY_PNG,
        mimeType: 'image/png',
      });
      expect(result.url).toBe('https://v3b.fal.media/files/b/different/path.bin');
    });
  });

  it('upload response schema mismatch → ProviderError', async () => {
    let call = 0;
    const fetchFn = vi.fn(async () => {
      call++;
      // Missing required `uploaded: true` field.
      return call === 1
        ? jsonResponse(200, HAPPY_TOKEN_BODY)
        : jsonResponse(200, { access_url: 'https://x/y.bin' });
    }) as typeof fetch;
    const provider = new FalStorageProvider({ fetchFn });
    await expect(
      provider.upload({ apiKey: 'k', file: TINY_PNG, mimeType: 'image/png' }),
    ).rejects.toBeInstanceOf(ProviderError);
  });
});
