import { ProviderError, ValidationError } from '@ai-gateway/shared';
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
 * Stage 4 scaffolding (this file at C3): ctor + helpers wired, methods
 * are stubs that throw `ProviderError`. C4/C5/C6 land the real HTTP work:
 *
 * - C4: `submit` (POST, no retry — non-idempotent)
 * - C5: `pollStatus` (GET, retries on 5xx + transient network)
 * - C6: `fetchResult` (GET, same retry semantics as pollStatus)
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
    // Normalize: strip trailing slash so we can append `/{model}` cleanly.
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

  async submit(_input: QueueSubmitInput): Promise<QueueSubmitResult> {
    throw new ProviderError('FalQueueProvider.submit not yet implemented (Stage 4 C4)');
  }

  async pollStatus(_input: QueuePollStatusInput): Promise<QueueStatusResult> {
    throw new ProviderError('FalQueueProvider.pollStatus not yet implemented (Stage 4 C5)');
  }

  async fetchResult(_input: QueueFetchResultInput): Promise<QueueFetchResultOutput> {
    throw new ProviderError('FalQueueProvider.fetchResult not yet implemented (Stage 4 C6)');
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
