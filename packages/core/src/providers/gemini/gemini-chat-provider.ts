import {
  type AppError,
  NotFoundError,
  ProviderAuthError,
  ProviderError,
  ProviderRateLimitError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import type { Logger } from '../../observability/logger.js';
import { noopMetricsRecorder } from '../../observability/metrics/noop.js';
import type { MetricsRecorder } from '../../observability/metrics/recorder.js';
import type { ChatCompleteInput, ChatCompleteResult, ChatProvider } from '../types.js';
import { GeminiResponseSchema } from './gemini-chat-schemas.js';

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';
// LLM completions run far longer than fal's queue-ack. Default 120s; the
// caller's request-scope signal can still cut it shorter.
const DEFAULT_TIMEOUT_MS = 120_000;

export interface GeminiChatProviderOptions {
  /** Base URL for the Gemini API. Default `https://generativelanguage.googleapis.com`. */
  readonly baseUrl?: string;
  /** Per-call HTTP wall-time timeout. Default 120000ms. */
  readonly timeoutMs?: number;
  readonly logger?: Logger;
  /** Defaults to noopMetricsRecorder; Stage 11 wires Prometheus in prod. */
  readonly metrics?: MetricsRecorder;
  /** Injectable fetch for tests. Defaults to globalThis.fetch. */
  readonly fetchFn?: typeof fetch;
}

/**
 * Concrete `ChatProvider` for Google Gemini's `generateContent` API
 * (non-streaming). Synchronous request/response: one POST, one JSON body
 * back. NO retries — a chat completion is non-idempotent and a retry is a
 * double charge (CLAUDE.md §10.4).
 *
 * Transparent proxy: `input` is forwarded verbatim as the request body; the
 * full response body is returned to the client unchanged. Only
 * `usageMetadata` is parsed out, to compute the two-rate token cost.
 */
export class GeminiChatProvider implements ChatProvider {
  protected readonly baseUrl: string;
  protected readonly timeoutMs: number;
  protected readonly logger?: Logger;
  protected readonly metrics: MetricsRecorder;
  protected readonly fetchFn: typeof fetch;

  constructor(options: GeminiChatProviderOptions = {}) {
    const rawBaseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    let parsed: URL;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      throw new ValidationError(
        `GeminiChatProvider: invalid baseUrl ${JSON.stringify(rawBaseUrl)}`,
      );
    }
    this.baseUrl = parsed.toString().replace(/\/$/, '');

    const timeout = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isSafeInteger(timeout) || timeout < 1) {
      throw new ValidationError(
        `GeminiChatProvider: timeoutMs must be a positive integer, got ${String(timeout)}`,
      );
    }
    this.timeoutMs = timeout;
    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  async complete(input: ChatCompleteInput): Promise<ChatCompleteResult> {
    if (input.model.length === 0) {
      throw new ValidationError('GeminiChatProvider.complete: model must be non-empty');
    }
    if (input.model.includes('..')) {
      throw new ValidationError(
        `GeminiChatProvider.complete: model must not contain '..', got ${JSON.stringify(input.model)}`,
      );
    }

    // Model goes into the URL path. Encode per-segment so a model with
    // reserved URL chars can't inject a query/fragment; the `:generateContent`
    // method suffix is appended after encoding.
    const encodedModel = input.model.split('/').map(encodeURIComponent).join('/');
    const url = `${this.baseUrl}/v1beta/models/${encodedModel}:generateContent`;
    const start = Date.now();

    let response: Response;
    try {
      // NO retryFetch — non-idempotent POST (double-charge risk).
      response = await this.fetchFn(url, {
        method: 'POST',
        headers: {
          // Gemini uses x-goog-api-key, NOT Authorization: Bearer.
          'x-goog-api-key': input.apiKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(input.input),
        signal: this.makeAbortSignal(input.signal),
      });
    } catch (err) {
      throw this.mapNetworkError(err);
    }

    if (!response.ok) {
      throw await this.mapHttpError(response);
    }

    const body = await this.readJsonBody(response);
    const parsed = GeminiResponseSchema.safeParse(body);
    if (!parsed.success) {
      throw new ProviderError('gemini complete response did not match schema', {
        cause: parsed.error,
      });
    }

    const usage = parsed.data.usageMetadata;
    const inputTokens = usage?.promptTokenCount ?? 0;
    // Thinking tokens bill at the output rate → fold into output.
    const outputTokens = (usage?.candidatesTokenCount ?? 0) + (usage?.thoughtsTokenCount ?? 0);

    if (usage === undefined) {
      // Successful generation but no usage block → cost will compute as 0.
      // Surface it (rare) instead of silently under-reporting spend.
      this.logger?.warn(
        { provider: 'gemini', model: input.model, durationMs: Date.now() - start },
        'gemini complete: response had no usageMetadata — token cost recorded as 0',
      );
    }

    this.logger?.debug(
      {
        provider: 'gemini',
        model: input.model,
        durationMs: Date.now() - start,
        inputTokens,
        outputTokens,
      },
      'gemini complete ok',
    );

    // Raw pass-through body — the client gets Gemini's response unchanged.
    return { output: body, usage: { inputTokens, outputTokens } };
  }

  protected makeAbortSignal(external?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    return external ? AbortSignal.any([timeoutSignal, external]) : timeoutSignal;
  }

  protected mapNetworkError(err: unknown): AppError {
    if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
      return new TimeoutError(`gemini complete timed out after ${this.timeoutMs}ms`, {
        cause: err,
      });
    }
    return new ProviderError('gemini complete network error', { cause: err });
  }

  /**
   * Maps a non-OK HTTP response onto an AppError subclass. Gemini error
   * bodies look like `{ error: { code, message, status } }`.
   */
  protected async mapHttpError(response: Response): Promise<AppError> {
    const body = await this.readJsonBodyOrNull(response);
    const detail = extractGeminiErrorMessage(body);
    const summary =
      detail !== null
        ? `${response.status}: ${detail}`
        : `${response.status} ${response.statusText}`;
    // Carry Gemini's machine-readable status (RESOURCE_EXHAUSTED = quota / no
    // balance, PERMISSION_DENIED = billing/key, INVALID_ARGUMENT, …) so it
    // reaches analytics (request_events.error_code) + the chat-failure metric
    // label — mirrors how the fal path carries fal's error_type.
    const opts = { cause: body, providerErrorType: extractGeminiErrorStatus(body) };

    if (response.status === 401 || response.status === 403) {
      return new ProviderAuthError(`gemini complete rejected our API key (${summary})`, opts);
    }
    if (response.status === 404) {
      // Unknown model / endpoint — surfaces as 404 so the client fixes the model id.
      return new NotFoundError(`gemini complete: ${summary}`, opts);
    }
    if (response.status === 429) {
      return new ProviderRateLimitError(`gemini complete rate-limited us (${summary})`, opts);
    }
    if (response.status === 400) {
      return new ValidationError(`gemini complete rejected the request: ${summary}`, opts);
    }
    if (response.status >= 500 && response.status < 600) {
      return new ProviderUnavailableError(`gemini complete returned ${summary}`, opts);
    }
    return new ProviderError(`gemini complete returned unexpected ${summary}`, opts);
  }

  protected async readJsonBody(response: Response): Promise<unknown> {
    try {
      return await response.json();
    } catch (err) {
      throw new ProviderError('gemini complete returned non-JSON response', { cause: err });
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

/** Pulls `error.message` out of a Gemini error body, if present. */
function extractGeminiErrorMessage(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) return null;
  if ('error' in body) {
    const error = (body as { error: unknown }).error;
    if (typeof error === 'object' && error !== null && 'message' in error) {
      const message = (error as { message: unknown }).message;
      if (typeof message === 'string') return message;
    }
  }
  return null;
}

/**
 * Pulls Gemini's machine-readable `error.status` (e.g. `RESOURCE_EXHAUSTED`,
 * `PERMISSION_DENIED`, `INVALID_ARGUMENT`, `UNAUTHENTICATED`) out of the error
 * body — the canonical Google API status enum. Used as `providerErrorType`
 * so alerts/analytics can name the cause. `undefined` when absent.
 */
function extractGeminiErrorStatus(body: unknown): string | undefined {
  if (typeof body !== 'object' || body === null) return undefined;
  if ('error' in body) {
    const error = (body as { error: unknown }).error;
    if (typeof error === 'object' && error !== null && 'status' in error) {
      const status = (error as { status: unknown }).status;
      if (typeof status === 'string' && status.length > 0) return status;
    }
  }
  return undefined;
}
