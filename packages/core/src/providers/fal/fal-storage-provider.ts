import {
  type AppError,
  NotFoundError,
  ProviderAuthError,
  ProviderError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import {
  type RetryFetchAttempt,
  assertSameOrigin,
  isRetryableNetworkError,
  retryFetch,
} from '../../http/helpers.js';
import type { Logger } from '../../observability/logger.js';
import { noopMetricsRecorder } from '../../observability/metrics/noop.js';
import type { MetricsRecorder } from '../../observability/metrics/recorder.js';
import type { StorageProvider, StorageUploadInput, StorageUploadResult } from '../types.js';
import {
  FalStorageTokenResponseSchema,
  FalStorageUploadResponseSchema,
} from './fal-storage-schemas.js';
import type { CachedStorageToken, StorageTokenCache } from './storage-token-cache.js';

const DEFAULT_TOKEN_BASE_URL = 'https://rest.alpha.fal.ai';
const DEFAULT_TOKEN_TIMEOUT_MS = 10_000;
const DEFAULT_UPLOAD_TIMEOUT_MS = 60_000; // 20 MB upload, generous wall time
const DEFAULT_TOKEN_RETRY_ATTEMPTS = 3;
const DEFAULT_TOKEN_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_TOKEN_RETRY_MAX_DELAY_MS = 5_000;

export interface FalStorageProviderOptions {
  /**
   * Token-issue endpoint host. Default `https://rest.alpha.fal.ai`.
   * The upload base URL is NOT configured here — it comes back from
   * the token response per-call (§9.1 step 1 returns `base_url`).
   */
  readonly tokenBaseUrl?: string;
  /** Wall-time for the token-issue HTTP call. Default 10s. */
  readonly tokenTimeoutMs?: number;
  /** Wall-time for the upload HTTP call. Default 60s (20 MB body). */
  readonly uploadTimeoutMs?: number;
  /** Max retries on the idempotent token-issue call. Default 3. */
  readonly retryAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly logger?: Logger;
  /**
   * Metrics recorder. Defaults to noop. Stage 11 wires Prometheus.
   * Used for retry observability on the token-issue path; upload
   * metrics (`gateway_upload_*`) live in the route layer because
   * they need to know request-scoped fields the provider doesn't
   * carry (auth_source).
   */
  readonly metrics?: MetricsRecorder;
  /** Injectable fetch implementation for tests. */
  readonly fetchFn?: typeof fetch;
  /**
   * Cache for the token+baseUrl+expiresAt triple. Optional: when
   * omitted, every `upload()` call mints a fresh token. Production
   * passes a `createRedisStorageTokenCache(...)` instance.
   */
  readonly tokenCache?: StorageTokenCache;
}

/**
 * Concrete `StorageProvider` for fal.ai's two-step upload flow.
 *
 * ⚠️ **Authorization scheme differs between the two steps** —
 * this is the easiest mistake to make on this provider:
 *
 *   Step 1 (token issue):  `Authorization: Key <FAL_API_KEY>`
 *   Step 2 (upload):       `Authorization: Bearer <issued-token>`
 *
 * The `Key <KEY_ID>:<SECRET>` scheme used by the queue API is
 * for step 1 ONLY. Step 2 takes the JWT-like token from step 1's
 * response as a real Bearer token. A copy-paste from
 * `FalQueueProvider` that keeps `Key` on step 2 will get 401 from
 * the upload endpoint with no hint what's wrong.
 *
 * Stage 6 C1 lands this scaffolding (constructor + options
 * validation). C2/C3 add the token-cache and upload methods.
 */
export class FalStorageProvider implements StorageProvider {
  protected readonly tokenBaseUrl: string;
  protected readonly tokenOrigin: string;
  protected readonly tokenTimeoutMs: number;
  protected readonly uploadTimeoutMs: number;
  protected readonly retryAttempts: number;
  protected readonly retryBaseDelayMs: number;
  protected readonly retryMaxDelayMs: number;
  protected readonly logger?: Logger;
  protected readonly metrics: MetricsRecorder;
  protected readonly fetchFn: typeof fetch;
  protected readonly tokenCache?: StorageTokenCache;

  constructor(options: FalStorageProviderOptions = {}) {
    const rawTokenBaseUrl = options.tokenBaseUrl ?? DEFAULT_TOKEN_BASE_URL;
    let parsed: URL;
    try {
      parsed = new URL(rawTokenBaseUrl);
    } catch {
      throw new ValidationError(
        `FalStorageProvider: invalid tokenBaseUrl ${JSON.stringify(rawTokenBaseUrl)}`,
      );
    }
    this.tokenBaseUrl = parsed.toString().replace(/\/$/, '');
    this.tokenOrigin = parsed.origin;

    this.tokenTimeoutMs = requirePositiveInteger(
      options.tokenTimeoutMs ?? DEFAULT_TOKEN_TIMEOUT_MS,
      'tokenTimeoutMs',
    );
    this.uploadTimeoutMs = requirePositiveInteger(
      options.uploadTimeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS,
      'uploadTimeoutMs',
    );
    this.retryAttempts = requirePositiveInteger(
      options.retryAttempts ?? DEFAULT_TOKEN_RETRY_ATTEMPTS,
      'retryAttempts',
    );
    this.retryBaseDelayMs = requirePositiveInteger(
      options.retryBaseDelayMs ?? DEFAULT_TOKEN_RETRY_BASE_DELAY_MS,
      'retryBaseDelayMs',
    );
    this.retryMaxDelayMs = requirePositiveInteger(
      options.retryMaxDelayMs ?? DEFAULT_TOKEN_RETRY_MAX_DELAY_MS,
      'retryMaxDelayMs',
    );
    if (this.retryMaxDelayMs < this.retryBaseDelayMs) {
      throw new ValidationError(
        `FalStorageProvider: retryMaxDelayMs (${this.retryMaxDelayMs}) must be >= retryBaseDelayMs (${this.retryBaseDelayMs})`,
      );
    }

    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.tokenCache = options.tokenCache;
  }

  /**
   * Two-step upload per ARCHITECTURE.md §9.1:
   *
   *   1. getOrIssueToken() — cached or fresh token + base_url.
   *   2. POST {base_url}/files/upload with multipart body and
   *      `Authorization: Bearer <token>`.
   *
   * Step 2 is NOT retried — multipart upload is non-idempotent
   * (each retry creates a new blob, doubles storage cost). Step 1
   * is retried internally by getOrIssueToken (idempotent token
   * issue, full-jitter exp backoff).
   *
   * Origin pin: the upload URL is built from the cached `baseUrl`
   * which originated in fal's token response. We don't accept
   * arbitrary URLs here — the provider boundary controls the
   * destination, so caller-supplied URL spoofing is impossible.
   */
  async upload(input: StorageUploadInput): Promise<StorageUploadResult> {
    const cached = await this.getOrIssueToken(input.apiKey, input.signal);

    const url = `${cached.baseUrl.replace(/\/$/, '')}/files/upload`;
    const start = Date.now();
    const filename = input.filename ?? defaultFilenameFor(input.mimeType);

    // Native FormData + Blob from the file bytes. fetch's
    // FormData support generates the multipart envelope and the
    // boundary header automatically — do NOT set Content-Type
    // manually, that would override the boundary and break fal's
    // parser.
    const form = new FormData();
    form.append('file', new Blob([input.file], { type: input.mimeType }), filename);

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          // Step 2: Bearer scheme (NOT Key — see class JSDoc).
          Authorization: `${cached.tokenType} ${cached.token}`,
        },
        body: form,
        signal: this.makeAbortSignal(this.uploadTimeoutMs, input.signal),
      });
    } catch (err) {
      throw this.mapNetworkError(err, 'upload');
    }

    if (!response.ok) {
      throw await this.mapHttpError(response, 'upload');
    }

    const body = await this.readJsonBody(response, 'upload');
    const parsed = FalStorageUploadResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProviderError('fal storage upload response did not match schema', {
        cause: parsed.error,
      });
    }

    // Defensive origin pin: `access_url` MUST share origin with the
    // `baseUrl` fal handed us in the token response. If they diverge,
    // treat as a compromised / misconfigured upstream and refuse to
    // surface the URL to the client — mirror of the same protection
    // applied to statusUrl/responseUrl in FalQueueProvider.
    //
    // Why this matters: the access_url is what the client will
    // include in subsequent queue submits as image_url. If fal's
    // response somehow contained an attacker-controlled host, our
    // queue would later GET an attacker URL on behalf of the user.
    // The Bearer scheme used on upload means a compromised CDN
    // wouldn't necessarily expose our key, but URL forwarding is
    // still a real attack surface for downstream poisoning.
    const expectedOrigin = new URL(cached.baseUrl).origin;
    try {
      assertSameOrigin(parsed.data.access_url, expectedOrigin);
    } catch (err) {
      this.logger?.error(
        {
          provider: 'fal',
          operation: 'upload',
          expectedOrigin,
          receivedAccessUrl: parsed.data.access_url,
          durationMs: Date.now() - start,
          err,
        },
        'fal upload returned access_url from a different origin — refusing to surface',
      );
      throw err;
    }

    this.logger?.debug(
      {
        provider: 'fal',
        operation: 'upload',
        durationMs: Date.now() - start,
        bytes: input.file.byteLength,
        mimeType: input.mimeType,
      },
      'fal upload ok',
    );

    return {
      url: parsed.data.access_url,
      provider: 'fal',
    };
  }

  /**
   * Public for tests + C3 wiring. Returns a cache-hit if available
   * AND unexpired, otherwise mints a fresh token, caches it, and
   * returns it. The whole triple (`token` + `baseUrl` + `expiresAt`)
   * is atomic — callers never see partial state.
   *
   * Retry: token issue is idempotent → full-jitter exp backoff
   * retried per `retryAttempts`. Cache write failures are logged
   * but NOT propagated — a fresh token still works for the current
   * call.
   */
  async getOrIssueToken(apiKey: string, signal?: AbortSignal): Promise<CachedStorageToken> {
    if (this.tokenCache) {
      const cached = await this.tokenCache.get();
      if (cached) return cached;
    }

    const fresh = await this.issueToken(apiKey, signal);

    if (this.tokenCache) {
      // Best-effort cache write. A failure here means the next
      // call will re-issue — no functional impact, only an extra
      // round-trip to rest.alpha.fal.ai.
      try {
        await this.tokenCache.set(fresh);
      } catch (err) {
        this.logger?.warn(
          { event: 'storage_token_cache_write_failed', err },
          'FalStorageProvider: token cache set failed',
        );
      }
    }
    return fresh;
  }

  /**
   * POST /storage/auth/token?storage_type=fal-cdn-v3. Authorization
   * header uses `Key <KEY_ID>:<SECRET>` — same scheme as the queue
   * API. The Bearer scheme switch happens at upload time (C3), not
   * here.
   */
  protected async issueToken(apiKey: string, signal?: AbortSignal): Promise<CachedStorageToken> {
    const url = `${this.tokenBaseUrl}/storage/auth/token?storage_type=fal-cdn-v3`;
    const start = Date.now();

    let response: Response;
    try {
      response = await retryFetch({
        request: () =>
          this.fetchFn(url, {
            method: 'POST',
            headers: {
              Authorization: `Key ${apiKey}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({}),
            signal: this.makeAbortSignal(this.tokenTimeoutMs, signal),
          }),
        shouldRetryResponse: (r) => r.status >= 500 && r.status < 600,
        isRetryableError: isRetryableNetworkError,
        maxAttempts: this.retryAttempts,
        baseDelayMs: this.retryBaseDelayMs,
        maxDelayMs: this.retryMaxDelayMs,
        signal,
        onAttempt: (info) => this.onRetryAttempt(info, 'issueToken'),
      });
    } catch (err) {
      if (isRetryableNetworkError(err)) {
        this.recordExhaustion('issueToken', Date.now() - start, { err });
      }
      throw this.mapNetworkError(err, 'issueToken');
    }

    if (!response.ok) {
      if (response.status >= 500 && response.status < 600) {
        this.recordExhaustion('issueToken', Date.now() - start, {
          finalStatus: response.status,
        });
      }
      throw await this.mapHttpError(response, 'issueToken');
    }

    const body = await this.readJsonBody(response, 'issueToken');
    const parsed = FalStorageTokenResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProviderError('fal storage token response did not match schema', {
        cause: parsed.error,
      });
    }

    this.logger?.debug(
      {
        provider: 'fal',
        operation: 'issueToken',
        durationMs: Date.now() - start,
        baseUrl: parsed.data.base_url,
        expiresAt: parsed.data.expires_at,
      },
      'fal issueToken ok',
    );

    return {
      token: parsed.data.token,
      tokenType: parsed.data.token_type,
      baseUrl: parsed.data.base_url,
      expiresAt: parsed.data.expires_at,
    };
  }

  /**
   * Same observer shape as FalQueueProvider.onRetryAttempt. Emits
   * `provider_retry_attempt_total{provider, operation}` only when
   * the attempt failed AND a retry follows.
   */
  protected onRetryAttempt(info: RetryFetchAttempt, operation: string): void {
    const failed =
      info.err !== undefined || (info.response !== undefined && info.response.status >= 500);
    const willRetry = failed && info.attempt < info.totalAttempts - 1;
    if (!willRetry) return;

    this.metrics.inc('provider_retry_attempt_total', {
      provider: 'fal',
      operation,
    });
    this.logger?.warn(
      {
        provider: 'fal',
        operation,
        attempt: info.attempt,
        totalAttempts: info.totalAttempts,
        err: info.err,
        responseStatus: info.response?.status,
        durationMs: info.durationMs,
      },
      `fal ${operation} attempt failed, will retry`,
    );
  }

  protected recordExhaustion(
    operation: string,
    durationMs: number,
    extra: Record<string, unknown>,
  ): void {
    this.metrics.inc('provider_retry_exhausted_total', {
      provider: 'fal',
      operation,
    });
    this.logger?.error(
      {
        provider: 'fal',
        operation,
        totalAttempts: this.retryAttempts,
        durationMs,
        ...extra,
      },
      `fal ${operation} exhausted retries`,
    );
  }

  protected makeAbortSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (external) {
      return AbortSignal.any([timeoutSignal, external]);
    }
    return timeoutSignal;
  }

  protected mapNetworkError(err: unknown, operation: string): AppError {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      return new TimeoutError(`fal ${operation} timed out`, { cause: err });
    }
    return new ProviderError(`fal ${operation} network error`, { cause: err });
  }

  protected async mapHttpError(response: Response, operation: string): Promise<AppError> {
    const body = await this.readJsonBodyOrNull(response);
    const summary = `${response.status} ${response.statusText}`;
    if (response.status === 401 || response.status === 403) {
      return new ProviderAuthError(`fal ${operation} rejected our API key (${summary})`, {
        cause: body,
      });
    }
    if (response.status === 404) {
      return new NotFoundError(`fal ${operation}: ${summary}`, { cause: body });
    }
    if (response.status >= 500 && response.status < 600) {
      return new ProviderUnavailableError(`fal ${operation} returned ${summary}`, { cause: body });
    }
    return new ProviderError(`fal ${operation} returned unexpected ${summary}`, { cause: body });
  }

  protected async readJsonBody(response: Response, operation: string): Promise<unknown> {
    try {
      return await response.json();
    } catch (err) {
      throw new ProviderError(`fal ${operation} returned non-JSON response`, { cause: err });
    }
  }

  protected async readJsonBodyOrNull(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch {
      return null;
    }
  }
}

/**
 * Sensible filename extension per allowed MIME. fal renames stored
 * blobs to `.bin` anyway (see §9.1 caveat), but a meaningful
 * filename in the multipart envelope is friendlier to log and
 * helps debugging if fal's API ever changes to honor it.
 */
function defaultFilenameFor(mimeType: 'image/jpeg' | 'image/png' | 'image/webp'): string {
  switch (mimeType) {
    case 'image/jpeg':
      return 'upload.jpg';
    case 'image/png':
      return 'upload.png';
    case 'image/webp':
      return 'upload.webp';
  }
}

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ValidationError(
      `FalStorageProvider: ${name} must be a positive integer, got ${String(value)}`,
    );
  }
  return value;
}
