import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';

/**
 * Thrown by `withTimeout` when the wrapped promise didn't settle in
 * time. Carries the service / op labels so callers can branch
 * specifically on timeout vs other Redis errors.
 *
 * Distinct error class so `instanceof CacheTimeoutError` is unambiguous
 * even after the error crosses async boundaries (a generic `Error`
 * check would false-positive on every Redis transport error).
 */
export class CacheTimeoutError extends Error {
  readonly code = 'CACHE_TIMEOUT';
  constructor(
    public readonly service: string,
    public readonly op: string,
    public readonly timeoutMs: number,
  ) {
    super(`${service} cache ${op} timed out after ${timeoutMs}ms`);
    this.name = 'CacheTimeoutError';
  }
}

/**
 * Options for `withTimeout`. All labels are bounded enums per the
 * cardinality discipline in §11.7 — `service` is one of the
 * pre-declared cache-emitting services, `op` is one of the small
 * Redis operation set ({get, set, del, eval, ...}).
 */
export interface WithTimeoutOptions {
  /** Wall-clock budget in milliseconds. */
  readonly ms: number;
  /**
   * Service label for the emitted metric. Must match a metric name
   * registered in `METRIC_SCHEMA` (e.g. 'jwt', 'api_key', 'pricing',
   * 'rate_limit') — the metric name template is
   * `<service>_cache_timeout_total{op}`.
   */
  readonly service: 'jwt' | 'api_key' | 'pricing' | 'rate_limit';
  /**
   * Bounded operation label. Stage 11 uses:
   *   - 'get' / 'set' / 'del'  — plain Redis commands.
   *   - 'check' / 'count'      — RateLimitService Lua scripts
   *     (mutating consume vs read-only count). Split so operators
   *     diagnose "writes slow vs reads slow" patterns instead of
   *     a single 'eval' bucket.
   * Anything outside this set indicates a call site that should be
   * normalized before wrapping.
   */
  readonly op: 'get' | 'set' | 'del' | 'check' | 'count';
  readonly metrics?: MetricsRecorder;
  readonly logger?: Logger;
}

/**
 * Wraps a promise with a wall-clock timeout.
 *
 * On the happy path: returns the resolved value normally. On
 * timeout:
 *   - Increments `<service>_cache_timeout_total{op}` for the
 *     dashboard's degraded-cache signal.
 *   - Logs a warn line with bounded `service`/`op` plus the
 *     budget. Project / request context is the caller's job.
 *   - Throws `CacheTimeoutError` so the caller can decide
 *     fall-open (return null, query source) vs fail-closed
 *     (re-throw) per call site.
 *
 * Cleanup contract:
 *   - The timeout timer is `clearTimeout()`'d in finally — no
 *     dangling timers even when the wrapped promise rejects.
 *   - `.unref()`'d so a still-pending timer doesn't keep the
 *     process alive during shutdown.
 *
 * What this DOES NOT do:
 *   - Cancel the underlying Redis call. ioredis doesn't expose
 *     per-command cancellation; the request keeps running in the
 *     background until Redis responds (or the connection drops).
 *     That's OK — the caller is no longer waiting, and a stale
 *     reply lands in the void.
 *   - Retry. Single-shot. Caller decides whether to retry the
 *     underlying op or fall through.
 *
 * See TODO #7 (closed by Stage 11 C6) for the design rationale.
 */
export async function withTimeout<T>(
  promise: PromiseLike<T>,
  opts: WithTimeoutOptions,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const onTimeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      opts.metrics?.inc(`${opts.service}_cache_timeout_total`, { op: opts.op });
      opts.logger?.warn(
        { service: opts.service, op: opts.op, ms: opts.ms },
        'cache: redis op exceeded wall-clock budget',
      );
      reject(new CacheTimeoutError(opts.service, opts.op, opts.ms));
    }, opts.ms);
    // unref so a still-pending timer doesn't keep the process alive
    // during shutdown — the wrapped promise's settlement clears it
    // either way via the finally below.
    if (typeof timer === 'object' && 'unref' in timer) {
      (timer as { unref?: () => void }).unref?.();
    }
  });
  try {
    return await Promise.race([promise, onTimeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Convenience wrapper for cache-read paths: returns `null` on
 * timeout, re-throws everything else. The most common
 * caller shape — "treat timeout as a cache miss".
 *
 * Use `withTimeout` directly when the caller needs to surface the
 * timeout (e.g. write paths that should log + continue with
 * different semantics than a generic Redis failure).
 */
export async function withTimeoutOrNull<T>(
  promise: PromiseLike<T>,
  opts: WithTimeoutOptions,
): Promise<T | null> {
  try {
    return await withTimeout(promise, opts);
  } catch (err) {
    if (err instanceof CacheTimeoutError) return null;
    throw err;
  }
}
