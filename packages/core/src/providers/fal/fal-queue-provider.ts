import {
  type AppError,
  NotFoundError,
  ProviderAuthError,
  ProviderContentError,
  ProviderError,
  ProviderRateLimitError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import { Decimal } from 'decimal.js';
import {
  type RetryFetchAttempt,
  assertSameOrigin,
  isRetryableNetworkError,
  retryFetch,
} from '../../http/helpers.js';
import type { Logger } from '../../observability/logger.js';
import { noopMetricsRecorder } from '../../observability/metrics/noop.js';
import type { MetricsRecorder } from '../../observability/metrics/recorder.js';
import type { ProviderStatus } from '../types.js';
import type {
  QueueFetchResultInput,
  QueueFetchResultOutput,
  QueuePollStatusInput,
  QueueProvider,
  QueueStatusResult,
  QueueSubmitInput,
  QueueSubmitResult,
} from '../types.js';
import { type FalStatus, FalStatusResponseSchema, FalSubmitResponseSchema } from './fal-schemas.js';

const FAL_STATUS_MAP: Record<FalStatus, ProviderStatus> = {
  IN_QUEUE: 'queued',
  IN_PROGRESS: 'in_progress',
  COMPLETED: 'completed',
  FAILED: 'failed',
};

const DEFAULT_BASE_URL = 'https://queue.fal.run';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;

export interface FalQueueProviderOptions {
  /** Base URL for the queue API. Default `https://queue.fal.run`. */
  readonly baseUrl?: string;
  /** Per-call HTTP wall-time timeout. Default 30000ms. */
  readonly timeoutMs?: number;
  /** Maximum retry attempts for idempotent ops (pollStatus, fetchResult). */
  readonly retryAttempts?: number;
  /** Backoff base in ms. */
  readonly retryBaseDelayMs?: number;
  /** Backoff cap in ms. */
  readonly retryMaxDelayMs?: number;
  readonly logger?: Logger;
  /**
   * Metrics recorder. Defaults to noopMetricsRecorder. Stage 11 wires a
   * Prometheus-backed recorder in production. Used for retry observability
   * (`provider_retry_attempt_total`, `provider_retry_exhausted_total`).
   */
  readonly metrics?: MetricsRecorder;
  /**
   * Injectable fetch implementation for tests. Defaults to globalThis.fetch.
   * Tests pass a `vi.fn()` that returns mock `Response` objects without
   * mutating global state.
   */
  readonly fetchFn?: typeof fetch;
}

/**
 * Concrete `QueueProvider` for fal.ai's queue API.
 *
 * Stage 4 C3 landed the scaffolding (ctor + helpers).
 * Stage 4 C4 added `submit` — no retry, non-idempotent.
 * Stage 4 C5 added `pollStatus` with full-jitter retry on 5xx/network.
 * Stage 4 C6 added `fetchResult` (same retry semantics as pollStatus,
 * raw pass-through output — no schema validation, see ARCHITECTURE.md
 * §10.3 on "transparent proxy" stance).
 */
export class FalQueueProvider implements QueueProvider {
  protected readonly baseUrl: string;
  protected readonly baseOrigin: string;
  protected readonly timeoutMs: number;
  protected readonly retryAttempts: number;
  protected readonly retryBaseDelayMs: number;
  protected readonly retryMaxDelayMs: number;
  protected readonly logger?: Logger;
  protected readonly metrics: MetricsRecorder;
  protected readonly fetchFn: typeof fetch;

  constructor(options: FalQueueProviderOptions = {}) {
    const rawBaseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    let parsed: URL;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      throw new ValidationError(`FalQueueProvider: invalid baseUrl ${JSON.stringify(rawBaseUrl)}`);
    }
    this.baseUrl = parsed.toString().replace(/\/$/, '');
    this.baseOrigin = parsed.origin;

    this.timeoutMs = requirePositiveInteger(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 'timeoutMs');
    this.retryAttempts = requirePositiveInteger(
      options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS,
      'retryAttempts',
    );
    this.retryBaseDelayMs = requirePositiveInteger(
      options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS,
      'retryBaseDelayMs',
    );
    this.retryMaxDelayMs = requirePositiveInteger(
      options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS,
      'retryMaxDelayMs',
    );
    if (this.retryMaxDelayMs < this.retryBaseDelayMs) {
      throw new ValidationError(
        `FalQueueProvider: retryMaxDelayMs (${this.retryMaxDelayMs}) must be >= retryBaseDelayMs (${this.retryBaseDelayMs})`,
      );
    }

    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  async submit(input: QueueSubmitInput): Promise<QueueSubmitResult> {
    if (input.model.length === 0) {
      throw new ValidationError('FalQueueProvider.submit: model must be non-empty');
    }
    if (input.model.includes('..')) {
      // Path-traversal-like model strings are rejected. fal-style models
      // look like `fal-ai/flux/dev` — no `..` anywhere.
      throw new ValidationError(
        `FalQueueProvider.submit: model must not contain '..', got ${JSON.stringify(input.model)}`,
      );
    }

    // Encode each path segment so a model containing reserved URL
    // chars (?, #, space) can't inject a query/fragment into the
    // submit URL. Slashes are legitimate fal path separators
    // (`fal-ai/flux/dev`), so encode per-segment and rejoin —
    // encoding the whole string would escape the slashes and break
    // the route.
    const encodedModel = input.model.split('/').map(encodeURIComponent).join('/');
    const url = `${this.baseUrl}/${encodedModel}`;
    const start = Date.now();

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Key ${input.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(input.input),
        signal: this.makeAbortSignal(input.signal),
      });
    } catch (err) {
      throw this.mapNetworkError(err, 'submit');
    }

    if (!response.ok) {
      throw await this.mapHttpError(response, 'submit', input.model);
    }

    const body = await this.readJsonBody(response, 'submit');
    const parsed = FalSubmitResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProviderError('fal submit response did not match schema', {
        cause: parsed.error,
      });
    }

    // Defensive: fal-returned URLs must share our baseUrl's origin. If
    // they don't, treat as a compromise / misconfig and refuse to follow.
    try {
      assertSameOrigin(parsed.data.status_url, this.baseOrigin);
      assertSameOrigin(parsed.data.response_url, this.baseOrigin);
    } catch (err) {
      this.logger?.error(
        {
          provider: 'fal',
          operation: 'submit',
          model: input.model,
          expectedOrigin: this.baseOrigin,
          receivedStatusUrl: parsed.data.status_url,
          receivedResponseUrl: parsed.data.response_url,
          durationMs: Date.now() - start,
          err,
        },
        'fal returned URLs from a different origin — refusing to follow',
      );
      throw err;
    }

    this.logger?.debug(
      {
        provider: 'fal',
        operation: 'submit',
        model: input.model,
        durationMs: Date.now() - start,
        requestId: parsed.data.request_id,
      },
      'fal submit ok',
    );

    return {
      requestId: parsed.data.request_id,
      statusUrl: parsed.data.status_url,
      responseUrl: parsed.data.response_url,
    };
  }

  async pollStatus(input: QueuePollStatusInput): Promise<QueueStatusResult> {
    const parsedUrl = assertSameOrigin(input.statusUrl, this.baseOrigin);
    const start = Date.now();

    let response: Response;
    try {
      response = await retryFetch({
        request: () =>
          this.fetchFn(parsedUrl.toString(), {
            method: 'GET',
            headers: { Authorization: `Key ${input.apiKey}` },
            signal: this.makeAbortSignal(input.signal),
          }),
        shouldRetryResponse: (r) => r.status >= 500 && r.status < 600,
        isRetryableError: isRetryableNetworkError,
        maxAttempts: this.retryAttempts,
        baseDelayMs: this.retryBaseDelayMs,
        maxDelayMs: this.retryMaxDelayMs,
        signal: input.signal,
        onAttempt: (info) => this.onRetryAttempt(info, 'pollStatus'),
      });
    } catch (err) {
      // retryFetch threw — either retryable error exhausted, or
      // non-retryable error on a single attempt.
      if (isRetryableNetworkError(err)) {
        this.recordExhaustion('pollStatus', Date.now() - start, { err });
      }
      throw this.mapNetworkError(err, 'pollStatus');
    }

    if (!response.ok) {
      if (response.status >= 500 && response.status < 600) {
        this.recordExhaustion('pollStatus', Date.now() - start, {
          finalStatus: response.status,
        });
      }
      throw await this.mapHttpError(response, 'pollStatus');
    }

    const body = await this.readJsonBody(response, 'pollStatus');
    const parsed = FalStatusResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProviderError('fal pollStatus response did not match schema', {
        cause: parsed.error,
      });
    }

    this.logger?.debug(
      {
        provider: 'fal',
        operation: 'pollStatus',
        durationMs: Date.now() - start,
        status: parsed.data.status,
      },
      'fal pollStatus ok',
    );

    const inferenceTime = parsed.data.metrics?.inference_time;
    return {
      status: FAL_STATUS_MAP[parsed.data.status],
      metrics: {
        // Decimal.toFixed() normalizes scientific notation and preserves
        // full precision for downstream PricingService cost math
        // (UsageMetrics.seconds: string for `unit: 'second'` models).
        inferenceTimeSec:
          inferenceTime !== undefined ? new Decimal(inferenceTime).toFixed() : undefined,
      },
    };
  }

  async fetchResult(input: QueueFetchResultInput): Promise<QueueFetchResultOutput> {
    const parsedUrl = assertSameOrigin(input.responseUrl, this.baseOrigin);
    const start = Date.now();

    let response: Response;
    try {
      response = await retryFetch({
        request: () =>
          this.fetchFn(parsedUrl.toString(), {
            method: 'GET',
            headers: { Authorization: `Key ${input.apiKey}` },
            signal: this.makeAbortSignal(input.signal),
          }),
        shouldRetryResponse: (r) => r.status >= 500 && r.status < 600,
        isRetryableError: isRetryableNetworkError,
        maxAttempts: this.retryAttempts,
        baseDelayMs: this.retryBaseDelayMs,
        maxDelayMs: this.retryMaxDelayMs,
        signal: input.signal,
        onAttempt: (info) => this.onRetryAttempt(info, 'fetchResult'),
      });
    } catch (err) {
      if (isRetryableNetworkError(err)) {
        this.recordExhaustion('fetchResult', Date.now() - start, { err });
      }
      throw this.mapNetworkError(err, 'fetchResult');
    }

    if (!response.ok) {
      if (response.status >= 500 && response.status < 600) {
        this.recordExhaustion('fetchResult', Date.now() - start, {
          finalStatus: response.status,
        });
      }
      throw await this.mapHttpError(response, 'fetchResult');
    }

    // Raw pass-through: caller (Stage 5 routes) forwards the body to the
    // gateway client unchanged. We don't validate the shape — different
    // models return different output schemas, and the gateway is a
    // transparent proxy per ARCHITECTURE.md.
    const output = await this.readJsonBody(response, 'fetchResult');

    this.logger?.debug(
      {
        provider: 'fal',
        operation: 'fetchResult',
        durationMs: Date.now() - start,
      },
      'fal fetchResult ok',
    );

    return { output };
  }

  /**
   * Shared retry-attempt observer for pollStatus and fetchResult. Emits
   * the `provider_retry_attempt_total` metric and a warn log only when the
   * attempt failed AND there's at least one more attempt to try. Success
   * attempts are silent (we don't want one info log per request — see
   * MetricsRecorder cardinality discipline JSDoc).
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

  /**
   * Shared retry-exhausted reporter. Emits `provider_retry_exhausted_total`
   * and an error log. Called after retryFetch returns the last retryable
   * response (5xx that we couldn't recover from) OR after a retryable
   * error caused the whole loop to fail.
   */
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

  /**
   * Combines our per-call timeout signal with the caller-supplied signal
   * (request scope, shutdown) via AbortSignal.any (Node 20+). Either
   * firing aborts the fetch.
   */
  protected makeAbortSignal(external?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    if (external) {
      return AbortSignal.any([timeoutSignal, external]);
    }
    return timeoutSignal;
  }

  /**
   * Maps a thrown fetch error (or any non-Response throw) onto an
   * AppError subclass. AbortError/TimeoutError → TimeoutError;
   * everything else → ProviderError with the original error in `cause`.
   */
  protected mapNetworkError(err: unknown, operation: string): AppError {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      return new TimeoutError(`fal ${operation} timed out after ${this.timeoutMs}ms`, {
        cause: err,
      });
    }
    return new ProviderError(`fal ${operation} network error`, { cause: err });
  }

  /**
   * Maps a non-OK HTTP response onto an AppError subclass. See
   * ARCHITECTURE.md §10.3 for the full mapping table.
   */
  protected async mapHttpError(
    response: Response,
    operation: string,
    model?: string,
  ): Promise<AppError> {
    const body = await this.readJsonBodyOrNull(response);
    const detail = extractDetail(body);
    const errorType = extractErrorType(response, body);
    const summary =
      detail !== null
        ? `${response.status}: ${detail}`
        : `${response.status} ${response.statusText}`;
    // Carry fal's machine-readable error_type on every mapped error so it
    // reaches analytics (request_events.error_code) + metric labels.
    const opts = { cause: body, providerErrorType: errorType };

    if (response.status === 401 || response.status === 403) {
      return new ProviderAuthError(`fal ${operation} rejected our API key (${summary})`, opts);
    }
    if (response.status === 404) {
      return new NotFoundError(`fal ${operation}: ${summary}`, opts);
    }
    if (response.status === 429) {
      return new ProviderRateLimitError(`fal ${operation} rate-limited us (${summary})`, opts);
    }
    if (response.status === 422) {
      // Distinguish "job ran but produced no usable output / content blocked"
      // (input was valid + accepted) from a real input-validation error.
      // The former is NOT the client's fault to fix → 422 ProviderContentError,
      // not 400 ValidationError.
      if (errorType !== undefined && CONTENT_FAILURE_ERROR_TYPES.has(errorType)) {
        return new ProviderContentError(
          `fal ${operation} produced no usable output: ${summary}`,
          opts,
        );
      }
      const modelSuffix = model ? ` for ${model}` : '';
      return new ValidationError(
        `fal ${operation} validation failed${modelSuffix}: ${summary}`,
        opts,
      );
    }
    if (response.status >= 500 && response.status < 600) {
      return new ProviderUnavailableError(`fal ${operation} returned ${summary}`, opts);
    }
    return new ProviderError(`fal ${operation} returned unexpected ${summary}`, opts);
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

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ValidationError(
      `FalQueueProvider: ${name} must be a positive integer, got ${String(value)}`,
    );
  }
  return value;
}

function extractDetail(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  if ('detail' in body) {
    const detail = (body as { detail: unknown }).detail;
    if (typeof detail === 'string') return detail;
    if (Array.isArray(detail)) return JSON.stringify(detail);
  }
  if ('status' in body) {
    const status = (body as { status: unknown }).status;
    if (typeof status === 'string') return status;
  }
  return null;
}

/**
 * fal `error_type` values meaning "the job ran but produced no usable
 * output" — NOT an input-validation error. These map to
 * `ProviderContentError` (422), not `ValidationError` (400). See
 * docs/fal-api-notes.md (error taxonomy).
 */
const CONTENT_FAILURE_ERROR_TYPES = new Set(['content_policy_violation', 'no_media_generated']);

/**
 * fal's machine-readable error type, across the documented shapes:
 *   - request-level (infra): `X-Fal-Error-Type` header + `{ error_type }` body
 *   - model-level (Pydantic 422): `{ detail: [{ type, ... }] }`
 *   - api.fal.ai: `{ error: { type } }`
 * Returns undefined when none is present.
 */
function extractErrorType(response: Response, body: unknown): string | undefined {
  const header = response.headers.get('x-fal-error-type');
  if (header) return header;
  if (typeof body !== 'object' || body === null) return undefined;
  const b = body as Record<string, unknown>;
  if (typeof b.error_type === 'string') return b.error_type;
  if (Array.isArray(b.detail) && b.detail.length > 0) {
    const first = b.detail[0] as { type?: unknown } | null;
    if (first !== null && typeof first === 'object' && typeof first.type === 'string') {
      return first.type;
    }
  }
  if (typeof b.error === 'object' && b.error !== null) {
    const e = b.error as { type?: unknown };
    if (typeof e.type === 'string') return e.type;
  }
  return undefined;
}
