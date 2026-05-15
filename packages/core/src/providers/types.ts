/**
 * Provider abstraction for AI queue services (fal.ai today, Replicate
 * post-MVP). See ARCHITECTURE.md §10.3.
 *
 * Three operations, one provider:
 * - `submit` enqueues a job. NOT idempotent — no retries.
 * - `pollStatus` returns the current lifecycle stage.
 * - `fetchResult` returns the raw provider output (caller pre-checks
 *   status === 'completed' to avoid surprises).
 *
 * Per-call `apiKey`: one provider instance serves every project. The
 * route layer selects either `project.falApiKey` or the env default
 * before invoking the provider — no per-project provider instantiation.
 */

export type ProviderStatus = 'queued' | 'in_progress' | 'completed' | 'failed';

export interface QueueSubmitInput {
  /** Provider API key. Caller resolves project override vs env default. */
  readonly apiKey: string;
  /**
   * Provider-specific model identifier, e.g. `fal-ai/flux/dev`. Provider
   * may canonicalize this when returning URLs (see fal-api-notes.md).
   */
  readonly model: string;
  /**
   * Pass-through payload for the model. Gateway is a transparent proxy —
   * we don't inspect or validate `input` (CLAUDE.md §1 + ARCHITECTURE.md
   * Goals). Provider just JSON-stringifies and sends.
   */
  readonly input: Record<string, unknown>;
  /** External AbortSignal for shutdown / request cancellation. */
  readonly signal?: AbortSignal;
}

export interface QueueSubmitResult {
  /** External request id (provider's UUID — fal returns UUIDv7). */
  readonly requestId: string;
  /** URL returned by the provider for status polling. Opaque to callers. */
  readonly statusUrl: string;
  /** URL returned by the provider for result fetching. Opaque to callers. */
  readonly responseUrl: string;
}

export interface QueuePollStatusInput {
  readonly apiKey: string;
  /**
   * URL the provider gave us at submit time. Must be passed verbatim —
   * provider canonicalization makes reconstruction unreliable. Validated
   * against `baseUrl` origin inside the provider for spoof resistance.
   */
  readonly statusUrl: string;
  readonly signal?: AbortSignal;
}

export interface QueueStatusResult {
  readonly status: ProviderStatus;
  /** Optional metrics surfaced by the provider — used for cost math. */
  readonly metrics: {
    /** Inference wall-time in seconds, fractional. Maps to `unit: 'second'` pricing. */
    readonly inferenceTimeSec?: string;
  };
}

export interface QueueFetchResultInput {
  readonly apiKey: string;
  readonly responseUrl: string;
  readonly signal?: AbortSignal;
}

export interface QueueFetchResultOutput {
  /**
   * Raw provider output, pass-through to the gateway client. Untyped on
   * purpose — different models return different shapes, and the gateway
   * proxies as-is.
   */
  readonly output: unknown;
}

export interface QueueProvider {
  submit(input: QueueSubmitInput): Promise<QueueSubmitResult>;
  pollStatus(input: QueuePollStatusInput): Promise<QueueStatusResult>;
  fetchResult(input: QueueFetchResultInput): Promise<QueueFetchResultOutput>;
}
