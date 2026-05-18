import { ValidationError } from '@ai-gateway/shared';
import type { Logger } from '../../observability/logger.js';
import { noopMetricsRecorder } from '../../observability/metrics/noop.js';
import type { MetricsRecorder } from '../../observability/metrics/recorder.js';
import type { StorageProvider, StorageUploadInput, StorageUploadResult } from '../types.js';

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
  }

  async upload(_input: StorageUploadInput): Promise<StorageUploadResult> {
    throw new ValidationError('FalStorageProvider.upload not yet implemented (Stage 6 C3)');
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
