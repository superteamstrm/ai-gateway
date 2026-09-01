import {
  type AppError,
  NotFoundError,
  ProviderAccountError,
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
import type {
  ProviderCharge,
  ProviderStatus,
  QueueFetchResultInput,
  QueueFetchResultOutput,
  QueuePollStatusInput,
  QueueProvider,
  QueueStatusResult,
  QueueSubmitInput,
  QueueSubmitResult,
} from '../types.js';
import { isKnownPikaRoute } from './pika-routes.js';
import {
  type PikaJobEnvelope,
  PikaJobEnvelopeSchema,
  type PikaJobStatus,
  PikaPlainErrorSchema,
} from './pika-schemas.js';

const PIKA_STATUS_MAP: Record<PikaJobStatus, ProviderStatus> = {
  queued: 'queued',
  // Pika says `running` where fal says `IN_PROGRESS`. The gateway's
  // `ProviderStatus` vocabulary is fal-shaped for historical reasons;
  // normalising here keeps `requests.status` provider-agnostic.
  running: 'in_progress',
  completed: 'completed',
  failed: 'failed',
};

const DEFAULT_BASE_URL = 'https://api.dev.pika.art';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;

/**
 * Request-body keys a client is NOT allowed to set. `webhook_url` is
 * present on all 117 Pika request schemas and would let a caller point
 * Pika's signed callback at an arbitrary host using OUR org's webhook
 * secret. Rejected loudly rather than stripped — a silent strip returns
 * 200 while the client believes a callback is registered, which is
 * exactly the тихий фолбэк CLAUDE.md §5.2 forbids.
 */
const FORBIDDEN_INPUT_KEYS: readonly string[] = ['webhook_url'];

/**
 * Pika failure codes meaning "the job ran (or was admitted) but produced
 * nothing usable" rather than "your request was malformed". Mapped to
 * `ProviderContentError` (422) for parity with fal's
 * `content_policy_violation` / `no_media_generated`.
 */
const CONTENT_FAILURE_CODES: ReadonlySet<string> = new Set(['content_moderation']);

/**
 * Hard cap on provider-supplied error detail we pass through. Pika's
 * pre-creation validation messages are short and structural; anything
 * materially longer means the shape changed, and the excess is dropped
 * rather than forwarded to a client and a log. See `mapPlainHttpError`.
 */
const MAX_PROVIDER_DETAIL_CHARS = 200;

/**
 * Pika failure codes meaning "our account cannot pay for this" — a
 * gateway-operator problem, not a client one.
 */
const ACCOUNT_FAILURE_CODES: ReadonlySet<string> = new Set([
  'insufficient_balance',
  'membership_required',
  'cycle_limit_exceeded',
  'admission_suspended',
]);

export interface PikaQueueProviderOptions {
  /** Base URL for the media API. Default `https://api.dev.pika.art`. */
  readonly baseUrl?: string;
  /** Per-call HTTP wall-time timeout. Default 30000ms. */
  readonly timeoutMs?: number;
  /** Maximum retry attempts for idempotent ops (pollStatus, fetchResult). */
  readonly retryAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly logger?: Logger;
  readonly metrics?: MetricsRecorder;
  /** Injectable fetch for tests. Defaults to globalThis.fetch. */
  readonly fetchFn?: typeof fetch;
}

/**
 * Concrete `QueueProvider` for Pika's media API (api.dev.pika.art).
 *
 * Three things make this materially different from `FalQueueProvider`,
 * and each is load-bearing — see docs/pika-api-notes.md:
 *
 * ### 1. The model IS the path
 *
 * fal takes an opaque model id appended to a base URL. Pika exposes 117
 * distinct endpoints shaped `POST /v1/media/{vendor}/{model}/{function}`,
 * so a client-supplied `model` builds our outbound URL. It is therefore
 * checked against the generated allowlist (`pika-routes.ts`) before any
 * URL is constructed. A format-only regex would not do: the job-read
 * route `/v1/media/jobs/{id}/content` is itself three segments under
 * `/v1/media`.
 *
 * ### 2. Errors dispatch on BODY SHAPE, not HTTP status
 *
 * A durable FAILED job comes back as the normal job envelope under HTTP
 * 200, 403, 429 or 503; a pre-creation error comes back as
 * `{"message": ...}` under 400/409/422/500. The same 403 therefore means
 * two different things depending on the body. Branching on
 * `response.status` first — which is what fal's mapper does — would
 * misclassify half of these.
 *
 * ### 3. We construct the poll URLs
 *
 * Pika's submit response carries only `id`; there is no `status_url` or
 * `response_url` anywhere in its schema. ARCHITECTURE.md §6.2's "never
 * reconstruct URLs ourselves" rule is fal-specific (fal canonicalises
 * `app_id`, so reconstruction there is genuinely unsafe). For Pika
 * construction is the only option, and the `assertSameOrigin` check on
 * the stored URL still earns its keep as a guard against a corrupted or
 * tampered `requests` row.
 *
 * Submit is NOT retried (CLAUDE.md §10.4) — a retried submit is a second
 * paid job. Pika supports an `Idempotency-Key`, but the header is not
 * declared anywhere in its OpenAPI document (only described in prose),
 * so it is deliberately NOT used until verified against the live API.
 */
export class PikaQueueProvider implements QueueProvider {
  protected readonly baseUrl: string;
  protected readonly baseOrigin: string;
  protected readonly timeoutMs: number;
  protected readonly retryAttempts: number;
  protected readonly retryBaseDelayMs: number;
  protected readonly retryMaxDelayMs: number;
  protected readonly logger?: Logger;
  protected readonly metrics: MetricsRecorder;
  protected readonly fetchFn: typeof fetch;

  constructor(options: PikaQueueProviderOptions = {}) {
    const rawBaseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    let parsed: URL;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      throw new ValidationError(`PikaQueueProvider: invalid baseUrl ${JSON.stringify(rawBaseUrl)}`);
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
        `PikaQueueProvider: retryMaxDelayMs (${this.retryMaxDelayMs}) must be >= retryBaseDelayMs (${this.retryBaseDelayMs})`,
      );
    }

    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  async submit(input: QueueSubmitInput): Promise<QueueSubmitResult> {
    const apiId = this.assertForwardableModel(input.model);
    this.assertNoForbiddenKeys(input.input);

    const url = `${this.baseUrl}/v1/media/${apiId}`;
    const start = Date.now();

    let response: Response;
    try {
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          'X-API-Key': input.apiKey,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(input.input),
        signal: this.makeAbortSignal(input.signal),
      });
    } catch (err) {
      throw this.mapNetworkError(err, 'submit');
    }

    // Body-shape-first: a job envelope is a DURABLE job whatever the
    // status code says, and a failed envelope must be reported with its
    // own `error.code`, not as a generic HTTP failure.
    const body = await this.readJsonBodyOrNull(response);
    const envelope = PikaJobEnvelopeSchema.safeParse(body);

    if (!envelope.success) {
      if (response.ok) {
        throw new ProviderError('pika submit response did not match the job envelope schema', {
          cause: envelope.error,
        });
      }
      throw this.mapPlainHttpError(response, body, 'submit', input.model);
    }

    if (envelope.data.status === 'failed') {
      throw this.mapJobFailure(envelope.data, 'submit');
    }

    const { statusUrl, responseUrl } = this.jobUrls(envelope.data.id);

    this.logger?.debug(
      {
        provider: 'pika',
        operation: 'submit',
        model: input.model,
        durationMs: Date.now() - start,
        requestId: envelope.data.id,
        status: envelope.data.status,
      },
      'pika submit ok',
    );

    return {
      requestId: envelope.data.id,
      statusUrl,
      responseUrl,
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
            headers: { 'X-API-Key': input.apiKey, Accept: 'application/json' },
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
      const body = await this.readJsonBodyOrNull(response);
      throw this.mapPlainHttpError(response, body, 'pollStatus');
    }

    const body = await this.readJsonBody(response, 'pollStatus');
    const parsed = PikaJobEnvelopeSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProviderError('pika pollStatus response did not match schema', {
        cause: parsed.error,
      });
    }

    const status = PIKA_STATUS_MAP[parsed.data.status];
    const charge = toProviderCharge(parsed.data);

    this.logger?.debug(
      {
        provider: 'pika',
        operation: 'pollStatus',
        durationMs: Date.now() - start,
        status: parsed.data.status,
        billingState: charge?.state,
      },
      'pika pollStatus ok',
    );

    return {
      status,
      metrics: {
        // `runtime_s` is dispatch-to-terminal wall time — the same
        // quantity fal calls `inference_time`. Decimal.toFixed()
        // normalises scientific notation for the pricing path.
        inferenceTimeSec:
          parsed.data.runtime_s !== undefined && parsed.data.runtime_s !== null
            ? new Decimal(parsed.data.runtime_s).toFixed()
            : undefined,
      },
      // Only surface a failure reason on an actually-failed job — a
      // stale `error` on a completed job would poison analytics.
      ...(status === 'failed' && parsed.data.error
        ? { failure: { code: parsed.data.error.code, message: parsed.data.error.message } }
        : {}),
      ...(charge ? { charge } : {}),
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
            headers: { 'X-API-Key': input.apiKey, Accept: 'application/json' },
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
      const body = await this.readJsonBodyOrNull(response);
      // A content-moderated job is COMPLETED-and-billed at Pika but has
      // no usable output. Surface it as ProviderContentError so the
      // gateway's existing empty-result accounting (which exists to make
      // paid-for-nothing spend visible) fires for pika too.
      const envelope = PikaJobEnvelopeSchema.safeParse(body);
      if (envelope.success && envelope.data.error) {
        throw this.mapJobFailure(envelope.data, 'fetchResult');
      }
      throw this.mapPlainHttpError(response, body, 'fetchResult');
    }

    // Raw pass-through — the gateway is a transparent proxy and every
    // media type returns a different output shape.
    const output = await this.readJsonBody(response, 'fetchResult');

    this.logger?.debug(
      { provider: 'pika', operation: 'fetchResult', durationMs: Date.now() - start },
      'pika fetchResult ok',
    );

    return { output };
  }

  /**
   * Validates a client-supplied model against the generated allowlist and
   * returns it as a safe path fragment.
   *
   * Order matters: the allowlist check happens BEFORE any string is
   * spliced into a URL, so a hostile `model` never reaches URL
   * construction at all. Because every allowlisted id is already known to
   * match `vendor/model/function` with URL-safe segments, no further
   * encoding is required — but we still encode per segment so a future
   * catalog entry with a reserved character cannot inject a query or
   * fragment.
   */
  protected assertForwardableModel(model: string): string {
    if (model.length === 0) {
      throw new ValidationError('PikaQueueProvider.submit: model must be non-empty');
    }
    if (!isKnownPikaRoute(model)) {
      throw new ValidationError(
        `PikaQueueProvider.submit: unknown pika model ${JSON.stringify(model)}. Expected a vendor/model/function id from the Pika catalog; run \`pnpm sync:pika-routes\` if the catalog has changed.`,
      );
    }
    return model.split('/').map(encodeURIComponent).join('/');
  }

  /**
   * Rejects request bodies carrying keys the gateway owns. See
   * FORBIDDEN_INPUT_KEYS — the client must not be able to redirect Pika's
   * signed webhook using our org secret.
   */
  protected assertNoForbiddenKeys(body: Record<string, unknown>): void {
    for (const key of FORBIDDEN_INPUT_KEYS) {
      if (Object.hasOwn(body, key)) {
        throw new ValidationError(
          `PikaQueueProvider.submit: input.${key} is not accepted — the gateway owns this field`,
        );
      }
    }
  }

  /** Builds the poll + result URLs Pika does not return. */
  protected jobUrls(jobId: string): { statusUrl: string; responseUrl: string } {
    const encoded = encodeURIComponent(jobId);
    const statusUrl = `${this.baseUrl}/v1/media/jobs/${encoded}`;
    return { statusUrl, responseUrl: `${statusUrl}/content` };
  }

  /**
   * Maps a durable FAILED job envelope onto an AppError using Pika's
   * stable `error.code`.
   *
   * `error.message` is deliberately NOT interpolated into the thrown
   * message: Pika documents it as provider-influenced diagnostic text,
   * which can echo the prompt, and AppError messages reach logs and
   * Sentry (CLAUDE.md §6.3). The code alone is what dashboards branch on;
   * the full envelope rides in `cause` for local debugging.
   */
  protected mapJobFailure(envelope: PikaJobEnvelope, operation: string): AppError {
    const code = envelope.error?.code ?? 'unknown';
    const opts = { cause: envelope, providerErrorType: code };
    const summary = `pika ${operation} job ${envelope.id} failed (${code})`;

    if (CONTENT_FAILURE_CODES.has(code)) {
      return new ProviderContentError(`${summary}: no usable output`, opts);
    }
    if (ACCOUNT_FAILURE_CODES.has(code)) {
      return new ProviderAccountError(`${summary}: gateway account cannot pay`, opts);
    }
    if (code === 'rate_limited') {
      return new ProviderRateLimitError(`${summary}: upstream throttled us`, opts);
    }
    if (code === 'invalid_input') {
      return new ValidationError(`${summary}: request rejected by the model`, opts);
    }
    if (code === 'provider_timeout' || code === 'timed_out') {
      return new TimeoutError(summary, opts);
    }
    if (code === 'provider_unavailable') {
      return new ProviderUnavailableError(summary, opts);
    }
    // provider_error, internal, and any code Pika adds later.
    return new ProviderError(summary, opts);
  }

  /**
   * Maps a NON-envelope error response (`{"message": ...}`) by HTTP
   * status. Only reached when the body is not a job envelope — a durable
   * job always goes through `mapJobFailure` regardless of status code.
   *
   * ## Why Pika's `message` IS forwarded here (unlike `error.message`)
   *
   * These are PRE-creation errors produced by Pika's own request
   * validation, not by a model. Verified against the live API on
   * 2026-09-01 across every failure mode we could produce — they carry a
   * field name and a constraint, never the submitted value:
   *
   *   {"message": "duration: Input should be less than or equal to 20"}
   *   {"message": "prompt: Field required"}
   *   {"message": "nope: Extra inputs are not permitted"}
   *   {"message": "prompt: String should have at most 4000 characters"}
   *
   * Note the last one especially: an over-long PROMPT is reported by
   * length, not by content. Withholding this detail would leave a client
   * of a 117-endpoint strict-schema API unable to tell a missing field
   * from a bad enum from a typo'd key, which is a real ergonomics cost.
   *
   * `MAX_PROVIDER_DETAIL_CHARS` is defence in depth, not decoration: this
   * string reaches BOTH the client and our logs (the error plugin logs
   * `error.message` at warn for 4xx), so if Pika ever starts echoing
   * values, the cap bounds the exposure instead of streaming a prompt
   * into log storage. `error.message` on a durable FAILED job is still
   * never forwarded — that one IS model-generated (see mapJobFailure).
   */
  protected mapPlainHttpError(
    response: Response,
    body: unknown,
    operation: string,
    model?: string,
  ): AppError {
    const plain = PikaPlainErrorSchema.safeParse(body);
    const opts = { cause: body };
    const status = response.status;
    const base = `pika ${operation} returned ${status}`;

    if (status === 400) {
      const detail = plain.success ? `: ${truncateDetail(plain.data.message)}` : '';
      return new ValidationError(`${base}${detail}`, opts);
    }
    if (status === 401 || status === 403) {
      return new ProviderAuthError(`${base}: rejected our API key`, opts);
    }
    if (status === 404) {
      // Not documented by Pika, but a mistyped route or an expired job id
      // must not read as "the provider is broken" — a client typo should
      // land on 404 here exactly as it does for fal.
      const suffix = model ? ` for ${model}` : '';
      return new NotFoundError(`${base}: no such job or route${suffix}`, opts);
    }
    if (status === 409) {
      const detail = plain.success ? `: ${truncateDetail(plain.data.message)}` : '';
      return new ValidationError(`${base}${detail}`, opts);
    }
    if (status === 422) {
      const suffix = model ? ` for ${model}` : '';
      const detail = plain.success ? `: ${truncateDetail(plain.data.message)}` : '';
      return new ValidationError(`${base}: request validation failed${suffix}${detail}`, opts);
    }
    if (status === 429) {
      return new ProviderRateLimitError(`${base}: rate-limited`, opts);
    }
    if (status >= 500 && status < 600) {
      return new ProviderUnavailableError(base, opts);
    }
    return new ProviderError(`${base} (unexpected)`, opts);
  }

  protected onRetryAttempt(info: RetryFetchAttempt, operation: string): void {
    const failed =
      info.err !== undefined || (info.response !== undefined && info.response.status >= 500);
    const willRetry = failed && info.attempt < info.totalAttempts - 1;
    if (!willRetry) return;

    this.metrics.inc('provider_retry_attempt_total', { provider: 'pika', operation });
    this.logger?.warn(
      {
        provider: 'pika',
        operation,
        attempt: info.attempt,
        totalAttempts: info.totalAttempts,
        err: info.err,
        responseStatus: info.response?.status,
        durationMs: info.durationMs,
      },
      `pika ${operation} attempt failed, will retry`,
    );
  }

  protected recordExhaustion(
    operation: string,
    durationMs: number,
    extra: Record<string, unknown>,
  ): void {
    this.metrics.inc('provider_retry_exhausted_total', { provider: 'pika', operation });
    this.logger?.error(
      {
        provider: 'pika',
        operation,
        totalAttempts: this.retryAttempts,
        durationMs,
        ...extra,
      },
      `pika ${operation} exhausted retries`,
    );
  }

  protected makeAbortSignal(external?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    return external ? AbortSignal.any([timeoutSignal, external]) : timeoutSignal;
  }

  protected mapNetworkError(err: unknown, operation: string): AppError {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      return new TimeoutError(`pika ${operation} timed out after ${this.timeoutMs}ms`, {
        cause: err,
      });
    }
    return new ProviderError(`pika ${operation} network error`, { cause: err });
  }

  protected async readJsonBody(response: Response, operation: string): Promise<unknown> {
    try {
      return await response.json();
    } catch (err) {
      throw new ProviderError(`pika ${operation} returned non-JSON response`, { cause: err });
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
 * Normalises the envelope's `billing` block into the provider-agnostic
 * `ProviderCharge`. Returns undefined when Pika reported no billing block
 * at all (submit responses, non-terminal polls) — which is NOT the same
 * as a zero charge.
 */
function toProviderCharge(envelope: PikaJobEnvelope): ProviderCharge | undefined {
  const billing = envelope.billing;
  if (!billing) return undefined;
  if (billing.state === 'settled') {
    return { state: 'settled', microUsd: billing.charge_micro_usd };
  }
  return { state: billing.state };
}

/** Bounds provider-supplied detail before it reaches a client or a log. */
function truncateDetail(message: string): string {
  const collapsed = message.replace(/\s+/g, ' ').trim();
  return collapsed.length <= MAX_PROVIDER_DETAIL_CHARS
    ? collapsed
    : `${collapsed.slice(0, MAX_PROVIDER_DETAIL_CHARS)}…`;
}

function requirePositiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new ValidationError(
      `PikaQueueProvider: ${name} must be a positive integer, got ${String(value)}`,
    );
  }
  return value;
}
