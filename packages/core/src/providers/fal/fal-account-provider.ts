import {
  ProviderAuthError,
  ProviderError,
  ProviderUnavailableError,
  TimeoutError,
  ValidationError,
} from '@ai-gateway/shared';
import { Decimal } from 'decimal.js';
import { isRetryableNetworkError, retryFetch } from '../../http/helpers.js';
import { noopMetricsRecorder } from '../../observability/metrics/noop.js';
import type { MetricsRecorder } from '../../observability/metrics/recorder.js';
import { FalBillingEventsResponseSchema } from './fal-account-schemas.js';

/** fal's billing-events platform API caps request_id batches at 50. */
const MAX_REQUEST_IDS = 50;
/** Defensive cap on cursor pages per query (50 × 10k rows is plenty). */
const MAX_PAGES = 50;
const NANO_PER_USD = new Decimal('1000000000');

const DEFAULT_BASE_URL = 'https://api.fal.ai';
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_RETRY_ATTEMPTS = 3;
const DEFAULT_RETRY_BASE_DELAY_MS = 250;
const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;

/** One normalized billing record — fal's exact cost, denominated in USD. */
export interface BillingEvent {
  readonly requestId: string;
  readonly endpointId: string;
  /** ISO timestamp fal recorded the billing event at. */
  readonly billedAt: string;
  readonly outputUnits: number | null;
  readonly unitPrice: number | null;
  readonly percentDiscount: number | null;
  /** Exact fal-billed cost in USD (Decimal string, `nano / 1e9`). */
  readonly costUsd: string;
}

export interface FetchBillingEventsInput {
  /** 1–50 fal request ids to look up. */
  readonly requestIds: readonly string[];
  /**
   * ISO date/datetime window — BOTH required. fal returns nothing for an
   * id-only query (verified empirically); the window must contain the
   * requests' timestamps.
   */
  readonly start: string;
  readonly end: string;
  /**
   * Per-call admin key override. Defaults to the constructor `adminApiKey`.
   * Used by billing-sync to query a project's OWN fal account (its
   * `projects.fal_admin_key`) — billing-events are account-scoped, so each
   * admin key sees only its own account's requests.
   */
  readonly adminApiKey?: string;
  readonly signal?: AbortSignal;
}

export interface FalAccountProviderOptions {
  /** Platform-API base URL. Default `https://api.fal.ai`. */
  readonly baseUrl?: string;
  /** fal Admin API key (separate scope from FAL_API_KEY). */
  readonly adminApiKey: string;
  readonly timeoutMs?: number;
  readonly retryAttempts?: number;
  readonly retryBaseDelayMs?: number;
  readonly retryMaxDelayMs?: number;
  readonly metrics?: MetricsRecorder;
  /** Injectable fetch for tests. Defaults to globalThis.fetch. */
  readonly fetchFn?: typeof fetch;
}

/**
 * Read-only client for fal's account/platform API (`api.fal.ai`),
 * distinct from the queue API (`queue.fal.run`) wrapped by
 * `FalQueueProvider`. Stage 9 C4 found no such API; fal added it since
 * (TODO #40). Used by the billing-sync job to pull fal's exact
 * per-request cost.
 *
 * GET is idempotent → retried on 5xx/network (full-jitter backoff, same
 * harness as the queue provider). Every fal error wraps in an AppError
 * subclass with the cause preserved (CLAUDE.md §5.3). Auth uses the
 * `Key <admin>` header (admin scope, NOT the regular FAL_API_KEY).
 */
export class FalAccountProvider {
  private readonly baseUrl: string;
  private readonly adminApiKey: string;
  private readonly timeoutMs: number;
  private readonly retryAttempts: number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly metrics: MetricsRecorder;
  private readonly fetchFn: typeof fetch;

  constructor(options: FalAccountProviderOptions) {
    if (options.adminApiKey.length === 0) {
      throw new ValidationError('FalAccountProvider: adminApiKey must be non-empty');
    }
    const rawBaseUrl = options.baseUrl ?? DEFAULT_BASE_URL;
    let parsed: URL;
    try {
      parsed = new URL(rawBaseUrl);
    } catch {
      throw new ValidationError(
        `FalAccountProvider: invalid baseUrl ${JSON.stringify(rawBaseUrl)}`,
      );
    }
    this.baseUrl = parsed.toString().replace(/\/$/, '');
    this.adminApiKey = options.adminApiKey;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.retryAttempts = options.retryAttempts ?? DEFAULT_RETRY_ATTEMPTS;
    this.retryBaseDelayMs = options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.retryMaxDelayMs = options.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  /**
   * Fetches all billing events for the given request ids within the
   * window, following cursor pagination. Returns normalized events with
   * cost already converted nano-USD → USD. fal may return fewer events
   * than ids (requests not yet billed); callers retry those next tick.
   */
  async fetchBillingEvents(input: FetchBillingEventsInput): Promise<BillingEvent[]> {
    if (input.requestIds.length === 0 || input.requestIds.length > MAX_REQUEST_IDS) {
      throw new ValidationError(
        `FalAccountProvider.fetchBillingEvents: requestIds must be 1..${MAX_REQUEST_IDS}, got ${input.requestIds.length}`,
      );
    }

    const adminApiKey = input.adminApiKey ?? this.adminApiKey;
    const events: BillingEvent[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = this.buildUrl(input, cursor);
      const body = await this.getJson(url, adminApiKey, input.signal);
      const parsed = FalBillingEventsResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw new ProviderError('fal billing-events response did not match schema', {
          cause: parsed.error,
        });
      }
      for (const e of parsed.data.billing_events) {
        events.push({
          requestId: e.request_id,
          endpointId: e.endpoint_id,
          billedAt: e.timestamp,
          outputUnits: e.output_units ?? null,
          unitPrice: e.unit_price ?? null,
          percentDiscount: e.percent_discount ?? null,
          costUsd: new Decimal(e.cost_estimate_nano_usd).div(NANO_PER_USD).toFixed(),
        });
      }
      if (!parsed.data.has_more || !parsed.data.next_cursor) break;
      cursor = parsed.data.next_cursor;
    }
    return events;
  }

  private buildUrl(input: FetchBillingEventsInput, cursor: string | null): string {
    const url = new URL(`${this.baseUrl}/v1/models/billing-events`);
    for (const id of input.requestIds) url.searchParams.append('request_id', id);
    url.searchParams.set('start', input.start);
    url.searchParams.set('end', input.end);
    if (cursor !== null) url.searchParams.set('cursor', cursor);
    return url.toString();
  }

  private async getJson(url: string, adminApiKey: string, signal?: AbortSignal): Promise<unknown> {
    let response: Response;
    try {
      response = await retryFetch({
        request: () =>
          this.fetchFn(url, {
            method: 'GET',
            headers: { Authorization: `Key ${adminApiKey}` },
            signal: AbortSignal.timeout(this.timeoutMs),
          }),
        shouldRetryResponse: (r) => r.status >= 500 && r.status < 600,
        isRetryableError: isRetryableNetworkError,
        maxAttempts: this.retryAttempts,
        baseDelayMs: this.retryBaseDelayMs,
        maxDelayMs: this.retryMaxDelayMs,
        signal,
        onAttempt: () =>
          this.metrics.inc('provider_retry_attempt_total', {
            provider: 'fal',
            operation: 'billingEvents',
          }),
      });
    } catch (err) {
      if (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError')) {
        throw new TimeoutError('fal billing-events request timed out', { cause: err });
      }
      throw new ProviderUnavailableError('fal billing-events request failed', { cause: err });
    }

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new ProviderAuthError('fal billing-events rejected the admin API key', {
          cause: { status: response.status },
        });
      }
      throw new ProviderUnavailableError(`fal billing-events returned ${response.status}`, {
        cause: { status: response.status },
      });
    }

    try {
      return await response.json();
    } catch (err) {
      throw new ProviderError('fal billing-events returned non-JSON body', { cause: err });
    }
  }
}
