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

/**
 * Storage upload abstraction. Stage 6 — see ARCHITECTURE.md §9.
 *
 * Single method: `upload`. The two-step fal-storage flow (token
 * issuance + multipart upload) is encapsulated inside the
 * implementation; callers don't see the token cache or the
 * Bearer/Key prefix difference between steps.
 *
 * Per-call `apiKey`: same per-call convention as `QueueProvider` for
 * symmetry, even though on Stage 6 the upload token is always
 * minted from the env default (NOT per-project — see §9.4 "one
 * token per gateway process"). The apiKey parameter exists so a
 * future per-project tokens decision doesn't require an interface
 * change.
 */
export interface StorageUploadInput {
  /** Provider API key used to mint the storage token. */
  readonly apiKey: string;
  /** Raw file bytes — already validated for MIME by the caller. */
  readonly file: Uint8Array;
  /**
   * MIME type detected by the caller from magic bytes. Goes into
   * the multipart part's Content-Type header. NEVER taken from
   * the client's request — that's the caller's responsibility to
   * filter (ARCHITECTURE.md §9.2 + CLAUDE.md §8.5).
   */
  readonly mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  /** Optional filename for the multipart part. Defaults to 'upload'. */
  readonly filename?: string;
  /** External AbortSignal (request scope / shutdown). */
  readonly signal?: AbortSignal;
}

export interface StorageUploadResult {
  /** Public URL where the uploaded blob can be fetched. */
  readonly url: string;
  /** Always `'fal'` on Stage 6. A `provider` label kept on the DTO
   * so a future Replicate / S3 backend can swap in without the
   * route handler having to know. */
  readonly provider: 'fal';
}

export interface StorageProvider {
  upload(input: StorageUploadInput): Promise<StorageUploadResult>;
}

/**
 * Provider abstraction for SYNCHRONOUS LLM chat (Gemini today; Anthropic /
 * OpenAI later). Distinct from `QueueProvider` — chat is request-in /
 * response-out with NO queue lifecycle (no submit/status/result, no
 * polling). One `complete` call returns the full provider output plus the
 * token usage needed for inline two-rate cost accounting.
 *
 * Transparent proxy (CLAUDE.md §1): `input` is forwarded to the vendor
 * unchanged; only the usage block is parsed out of the response for cost.
 * Non-idempotent — NO retries (a retried completion is a double charge).
 */
export interface ChatCompleteInput {
  /** Provider API key. Caller resolves project override vs env default. */
  readonly apiKey: string;
  /** Vendor model id, e.g. `gemini-3-flash`. Goes into the URL path for Gemini. */
  readonly model: string;
  /** Pass-through request body — forwarded to the vendor verbatim. */
  readonly input: Record<string, unknown>;
  /** External AbortSignal (request scope / shutdown). */
  readonly signal?: AbortSignal;
}

/** Token usage parsed from a chat response — feeds two-rate cost. */
export interface ChatProviderUsage {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

export interface ChatCompleteResult {
  /** Raw vendor response body, forwarded to the client byte-for-byte. */
  readonly output: unknown;
  readonly usage: ChatProviderUsage;
}

export interface ChatProvider {
  complete(input: ChatCompleteInput): Promise<ChatCompleteResult>;
}
