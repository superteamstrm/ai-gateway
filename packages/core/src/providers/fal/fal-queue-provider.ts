import {
  type AppError,
  NotFoundError,
  ProviderAuthError,
  ProviderError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import type { Logger } from '../../observability/logger.js';
import type {
  QueueFetchResultInput,
  QueueFetchResultOutput,
  QueuePollStatusInput,
  QueueProvider,
  QueueStatusResult,
  QueueSubmitInput,
  QueueSubmitResult,
} from '../types.js';
import { FalSubmitResponseSchema } from './fal-schemas.js';
import { assertSameOrigin } from './helpers.js';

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
 * Stage 4 C4 (this file) lands `submit` — no retry, non-idempotent.
 * C5/C6 will land pollStatus/fetchResult with retry semantics.
 */
export class FalQueueProvider implements QueueProvider {
  protected readonly baseUrl: string;
  protected readonly baseOrigin: string;
  protected readonly timeoutMs: number;
  protected readonly retryAttempts: number;
  protected readonly retryBaseDelayMs: number;
  protected readonly retryMaxDelayMs: number;
  protected readonly logger?: Logger;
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

    const url = `${this.baseUrl}/${input.model}`;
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

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async pollStatus(_input: QueuePollStatusInput): Promise<QueueStatusResult> {
    throw new ProviderError('FalQueueProvider.pollStatus not yet implemented (Stage 4 C5)');
  }

  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  async fetchResult(_input: QueueFetchResultInput): Promise<QueueFetchResultOutput> {
    throw new ProviderError('FalQueueProvider.fetchResult not yet implemented (Stage 4 C6)');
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
    const summary =
      detail !== null
        ? `${response.status}: ${detail}`
        : `${response.status} ${response.statusText}`;

    if (response.status === 401 || response.status === 403) {
      return new ProviderAuthError(`fal ${operation} rejected our API key (${summary})`, {
        cause: body,
      });
    }
    if (response.status === 404) {
      return new NotFoundError(`fal ${operation}: ${summary}`, { cause: body });
    }
    if (response.status === 422) {
      const modelSuffix = model ? ` for ${model}` : '';
      return new ValidationError(`fal ${operation} validation failed${modelSuffix}: ${summary}`, {
        cause: body,
      });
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
