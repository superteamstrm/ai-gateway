import { ProviderError, ValidationError } from '@ai-gateway/shared';

/**
 * Parses `url` and asserts its origin matches `allowedOrigin` exactly.
 *
 * Origin comparison via `URL.origin` (NOT `startsWith`) defeats common
 * spoofing patterns:
 *
 * - `https://queue.fal.run.evil.com/x` — extra dot; different hostname.
 * - `https://queue.fal.run@evil.com/x` — userinfo trick; URL parser
 *   sees hostname=evil.com.
 * - `https://queue.fal.run:8080/x` — different port; origin includes port.
 * - `http://queue.fal.run/x` — different protocol.
 * - `https://1.2.3.4/x` (different host entirely).
 *
 * Throws `ValidationError` for malformed input (empty string, garbage),
 * and `ProviderError` for valid-but-different-origin URLs (the latter
 * is treated as a real upstream anomaly, not a user input bug).
 *
 * Returns the parsed `URL` on success so callers can reuse it without
 * re-parsing.
 */
export function assertSameOrigin(url: string, allowedOrigin: string): URL {
  if (url.length === 0) {
    throw new ValidationError('URL is empty');
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new ValidationError(`Invalid URL: ${url}`);
  }
  if (parsed.origin !== allowedOrigin) {
    throw new ProviderError(`URL origin mismatch: expected ${allowedOrigin}, got ${parsed.origin}`);
  }
  return parsed;
}

/**
 * Full-jitter exponential backoff (AWS architecture pattern).
 *
 * Formula:
 *   cap   = min(maxDelayMs, baseMs * 2^attempt)
 *   delay = uniform_random_inclusive(0, cap)
 *
 * Properties:
 * - `attempt = 0` is the FIRST retry's wait (no wait for the initial try).
 * - Distribution covers the entire `[0, cap]` range, not exp+small-jitter.
 *   Spreads retries evenly so two clients retrying simultaneously don't
 *   stay in lockstep.
 * - Cap saturates once `baseMs * 2^attempt >= maxDelayMs`.
 *
 * Throws `ValidationError` for invalid inputs (negative / non-integer).
 */
export function computeBackoffMs(attempt: number, baseMs: number, maxDelayMs: number): number {
  if (!Number.isSafeInteger(attempt) || attempt < 0) {
    throw new ValidationError(
      `computeBackoffMs: attempt must be a non-negative integer, got ${String(attempt)}`,
    );
  }
  if (!Number.isSafeInteger(baseMs) || baseMs < 1) {
    throw new ValidationError(
      `computeBackoffMs: baseMs must be a positive integer, got ${String(baseMs)}`,
    );
  }
  if (!Number.isSafeInteger(maxDelayMs) || maxDelayMs < 1) {
    throw new ValidationError(
      `computeBackoffMs: maxDelayMs must be a positive integer, got ${String(maxDelayMs)}`,
    );
  }
  const exponential = baseMs * 2 ** attempt;
  const cap = Math.min(maxDelayMs, exponential);
  // Math.random() is [0, 1). `(cap + 1)` and `Math.floor` make the range
  // inclusive [0, cap].
  return Math.floor(Math.random() * (cap + 1));
}

/**
 * Heuristic for "is this a transient network error worth retrying".
 *
 * Retryable: `ECONNREFUSED`, `ETIMEDOUT`, `ECONNRESET` on `err.cause.code`.
 * These come from Node's undici stack via the standard `fetch` API.
 *
 * NOT retryable:
 * - Any `AbortError` / `TimeoutError` (caller explicitly said "stop").
 * - HTTP-level errors (those are handled via `shouldRetryResponse` based
 *   on `response.status`, not via this predicate).
 * - Anything else (be conservative: a retry on an unknown error class
 *   could hide a real bug).
 */
export function isRetryableNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'AbortError' || err.name === 'TimeoutError') {
    return false;
  }
  const cause = (err as Error & { cause?: unknown }).cause;
  if (cause === null || typeof cause !== 'object') return false;
  if (!('code' in cause)) return false;
  const code = (cause as { code: unknown }).code;
  return code === 'ECONNREFUSED' || code === 'ETIMEDOUT' || code === 'ECONNRESET';
}

export interface RetryFetchAttempt {
  readonly attempt: number;
  readonly totalAttempts: number;
  readonly err?: unknown;
  readonly response?: Response;
  readonly durationMs: number;
}

export interface RetryFetchOptions {
  /** Performs one HTTP call. Called once per attempt. */
  readonly request: () => Promise<Response>;
  /**
   * Decides whether a response triggers a retry. Typically
   * `(r) => r.status >= 500 && r.status < 600`.
   */
  readonly shouldRetryResponse: (response: Response) => boolean;
  /** Decides whether a thrown error triggers a retry. */
  readonly isRetryableError: (err: unknown) => boolean;
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly signal?: AbortSignal;
  /** Observer invoked for each attempt (caller-supplied logger). */
  readonly onAttempt?: (info: RetryFetchAttempt) => void;
}

/**
 * Retry harness with full-jitter backoff and abort-aware sleep.
 *
 * Behavior:
 * - First attempt fires immediately, no pre-sleep.
 * - On success-non-retryable (`shouldRetryResponse` returns false): returns
 *   the response.
 * - On retryable response (e.g. 5xx) or retryable error: sleeps then retries.
 * - On non-retryable error: throws.
 * - After `maxAttempts` exhausted: returns the last response if any, else
 *   throws the last error.
 * - `signal.aborted` checked at the start of each iteration AND in the
 *   sleep — abort during in-flight fetch is the caller's responsibility
 *   (they wire `signal` into the fetch call itself).
 */
export async function retryFetch(opts: RetryFetchOptions): Promise<Response> {
  if (!Number.isSafeInteger(opts.maxAttempts) || opts.maxAttempts < 1) {
    throw new ValidationError(
      `retryFetch: maxAttempts must be a positive integer, got ${String(opts.maxAttempts)}`,
    );
  }

  let lastResponse: Response | undefined;
  let lastError: unknown;

  for (let attempt = 0; attempt < opts.maxAttempts; attempt++) {
    throwIfAborted(opts.signal);

    const start = Date.now();
    try {
      const response = await opts.request();
      const durationMs = Date.now() - start;
      if (!opts.shouldRetryResponse(response)) {
        opts.onAttempt?.({
          attempt,
          totalAttempts: opts.maxAttempts,
          response,
          durationMs,
        });
        return response;
      }
      // Retryable response (5xx etc). Release the PREVIOUS discarded
      // response's body back to the undici socket pool before we
      // overwrite it — an unconsumed body keeps the socket checked
      // out, so a sustained 5xx storm would exhaust the pool. The
      // final response we actually return is never drained (we only
      // drain the one being replaced).
      drainResponseBody(lastResponse);
      lastResponse = response;
      lastError = undefined;
      opts.onAttempt?.({
        attempt,
        totalAttempts: opts.maxAttempts,
        response,
        durationMs,
      });
    } catch (err) {
      const durationMs = Date.now() - start;
      if (!opts.isRetryableError(err)) {
        throw err;
      }
      // A prior retryable 5xx response we kept in lastResponse is now
      // superseded by an error attempt — drain it too.
      drainResponseBody(lastResponse);
      lastResponse = undefined;
      lastError = err;
      opts.onAttempt?.({
        attempt,
        totalAttempts: opts.maxAttempts,
        err,
        durationMs,
      });
    }

    if (attempt === opts.maxAttempts - 1) break;

    const delay = computeBackoffMs(attempt, opts.baseDelayMs, opts.maxDelayMs);
    await sleepWithSignal(delay, opts.signal);
  }

  if (lastResponse) return lastResponse;
  throw lastError;
}

/**
 * Cancels an unconsumed response body so undici releases the socket
 * back to the pool. No-op for undefined / body-less responses (and
 * tolerant of mock Response objects in tests). Fire-and-forget — we
 * never block the retry loop on the cancel.
 */
function drainResponseBody(response: Response | undefined): void {
  if (!response) return;
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // Body already locked / consumed, or a mock without a real
    // stream — nothing to release.
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const reason = signal.reason;
    throw reason instanceof Error ? reason : new Error('aborted');
  }
}

function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      return;
    }
    const timer = setTimeout(resolve, ms);
    if (!signal) return;
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
