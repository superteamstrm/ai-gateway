export abstract class AppError extends Error {
  abstract readonly statusCode: number;
  abstract readonly code: string;
  /**
   * Provider's machine-readable error type when this wraps an upstream
   * error — fal's `error_type` (body / `X-Fal-Error-Type` header) or the
   * Pydantic `detail[].type`. Used for analytics (request_events.error_code)
   * and metric `reason` labels so the rich upstream taxonomy isn't collapsed
   * into our coarse `code`. Undefined for non-provider errors.
   */
  readonly providerErrorType?: string;

  constructor(message: string, options?: { cause?: unknown; providerErrorType?: string }) {
    super(message, options);
    this.name = new.target.name;
    this.providerErrorType = options?.providerErrorType;
  }
}

export class AuthError extends AppError {
  readonly statusCode = 401;
  readonly code = 'AUTH_FAILED';
}

export class ForbiddenError extends AppError {
  readonly statusCode = 403;
  readonly code = 'FORBIDDEN';
}

export class ValidationError extends AppError {
  readonly statusCode = 400;
  readonly code = 'VALIDATION';
}

export class NotFoundError extends AppError {
  readonly statusCode = 404;
  readonly code = 'NOT_FOUND';
}

/**
 * Per-project rate limit exceeded. Sliding-window check in
 * `RateLimitService` returned `allowed=false`. The gateway plugin
 * throws this; the error plugin maps it to HTTP 429 + the standard
 * envelope.
 *
 * ### `retryAfterSec`
 *
 * Optional integer seconds. When set, the error plugin emits a
 * `Retry-After: <sec>` HTTP header alongside the JSON envelope.
 * Computed by the Lua script as `ceil((earliest_entry_ts + windowMs - now) / 1000)`
 * — the time until the oldest entry in the current window expires
 * and frees a slot.
 *
 * Stage 7 introduces this. Pre-Stage-7 callers can omit the
 * argument and get a header-less 429, identical to old behavior.
 */
export class RateLimitError extends AppError {
  readonly statusCode = 429;
  readonly code = 'RATE_LIMIT';
  readonly retryAfterSec?: number;

  constructor(message: string, options?: { cause?: unknown; retryAfterSec?: number }) {
    super(message, options);
    this.retryAfterSec = options?.retryAfterSec;
  }
}

/**
 * Catch-all for upstream provider failures that don't fit the more specific
 * `ProviderAuthError` / `ProviderUnavailableError` classes. Used when a
 * Zod schema mismatch, malformed response, or unexpected HTTP code from
 * the provider needs to surface.
 *
 * ### Operator runbook
 * 1. Filter logs for `code: 'PROVIDER_ERROR'` + `provider` label. Look at
 *    the wrapped `cause` — is it a parse error (fal API shape changed?),
 *    an unexpected HTTP status, or something else?
 * 2. If shape changed: compare against `docs/fal-api-notes.md`, update
 *    the Zod schema in `providers/fal/`, ship a patch.
 * 3. If unexpected HTTP: check fal release notes / changelog; may need
 *    a new specific error class (e.g. 451 → `ProviderBlockedError`).
 */
export class ProviderError extends AppError {
  readonly statusCode = 502;
  readonly code = 'PROVIDER_ERROR';
}

/**
 * fal reported the job COMPLETED but produced no usable output — content
 * blocked (`content_policy_violation`) or no media generated
 * (`no_media_generated`), surfaced as a 422 when fetching the result.
 *
 * NOT an input-validation error: the client's input was valid and accepted
 * at submit time, so 400 `VALIDATION` ("fix your request") would mislead —
 * retrying the same input yields the same empty result. 422 Unprocessable
 * is the honest shape. The specific `error_type` rides on `providerErrorType`.
 *
 * Billing note: the underlying job typically still cost money at fal (it
 * ran), so these are tracked via `gateway_result_empty_total` for spend
 * visibility — see queue-service getResult.
 */
export class ProviderContentError extends AppError {
  readonly statusCode = 422;
  readonly code = 'PROVIDER_CONTENT';
}

/**
 * Upstream provider rate-limited us (HTTP 429). Distinct from our own
 * per-project `RateLimitError`: this is fal throttling OUR account, not a
 * client exceeding their quota. Kept 429 so a well-behaved client backs off,
 * but with a provider-specific code so dashboards don't conflate the two.
 */
export class ProviderRateLimitError extends AppError {
  readonly statusCode = 429;
  readonly code = 'PROVIDER_RATE_LIMIT';
}

/**
 * Upstream provider returned 401 / 403. From the user's perspective the
 * gateway is misconfigured — OUR credentials are bad, not theirs.
 * Surfaces as 500 to the client (we caused it), `PROVIDER_AUTH_FAILED`
 * in logs for operators.
 *
 * ### Why statusCode = 500 and NOT 401 (anti-refactor guard)
 *
 * **DO NOT change `statusCode` to 401.** HTTP 401 means "the incoming
 * request's credentials failed". Here, the incoming request's auth was
 * fine — our upstream credential to the provider is the problem.
 * Returning 401 would tell the client to fix their token (which is
 * correct), implying user error (which is wrong, AND they can't fix
 * our key from outside). 500 signals "gateway is broken, not you";
 * the `PROVIDER_AUTH_FAILED` code lets operators filter dashboards
 * for this specific class.
 *
 * ### Operator runbook
 * 1. Check `$FAL_API_KEY` env on the gateway process. Does it match
 *    the active key in the fal.ai dashboard? Recent rotation that
 *    forgot to update env is the most common cause.
 * 2. If env is correct: look up the affected project via the
 *    `request_id` in logs. Check `projects.fal_api_key` — a stale
 *    per-project override?
 * 3. If both look right: the key may have been revoked by fal. Mint
 *    a new one, update env (or the project row), restart gateway pods.
 */
export class ProviderAuthError extends AppError {
  readonly statusCode = 500;
  readonly code = 'PROVIDER_AUTH_FAILED';
}

/**
 * The provider refused the job because OUR account cannot pay for it —
 * `insufficient_balance`, `cycle_limit_exceeded`, `admission_suspended`
 * or `membership_required` from Pika's admission check. The specific
 * value rides on `providerErrorType`.
 *
 * ### Why 500 and NOT 402 (anti-refactor guard)
 *
 * **DO NOT change `statusCode` to 402 Payment Required.** Same reasoning
 * as `ProviderAuthError`: the incoming request was fine — it is our
 * upstream billing relationship that is broken. 402 would tell the
 * client to pay something, which they neither owe nor can act on. 500
 * says "the gateway is broken, not you"; the `PROVIDER_ACCOUNT` code
 * lets operators filter for exactly this class.
 *
 * ### Why it is not folded into `ProviderAuthError`
 *
 * A revoked key and an empty balance need different remediation and
 * different alert routing — one is a rotation, the other is a top-up —
 * and conflating them means the on-call reads "auth failed" and goes
 * looking for a key that is perfectly valid.
 *
 * ### Operator runbook
 * 1. `GET https://api.dev.pika.art/billing/balance` for the org. Prepaid
 *    orgs spend `balance_micro_usd`; invoiced orgs spend
 *    `postpaid.cycle.remaining_micro_usd`.
 * 2. Empty balance → top up. Every submit is failing until then, and the
 *    failures cost nothing but are 100% of traffic for that provider.
 * 3. `admission_suspended` is not a balance problem — contact the
 *    provider; the account has been administratively stopped.
 */
export class ProviderAccountError extends AppError {
  readonly statusCode = 500;
  readonly code = 'PROVIDER_ACCOUNT';
}

/**
 * Upstream provider returned 5xx (after retry exhaustion) or otherwise
 * indicated it's not available. Distinguished from `ProviderError`
 * (catch-all) so dashboards can split "provider down" from other proxy
 * failures.
 *
 * ### Operator runbook
 * 1. Check the provider's public status page first
 *    (e.g. `https://status.fal.ai`). If they're acknowledging an
 *    outage, no further action — wait for `PROVIDER_UNAVAILABLE`
 *    rate to drop.
 * 2. If status page is green: spot-check
 *    `curl -i -H "Authorization: Key $FAL_API_KEY" https://queue.fal.run/...`
 *    from a gateway pod. Provider returning 5xx only to us is unusual
 *    (rate limit on our key, regional outage).
 * 3. If our connection itself is the issue: check VPC egress / DNS
 *    resolution / TLS handshake metrics. Could be our infra, not theirs.
 */
export class ProviderUnavailableError extends AppError {
  readonly statusCode = 502;
  readonly code = 'PROVIDER_UNAVAILABLE';
}

/**
 * Client asked for a result that doesn't exist yet. Maps to HTTP 425
 * (Too Early) — the spec's exact match for "the request is valid,
 * resource is known, but the operation can't be satisfied at this
 * point in the lifecycle, please retry."
 *
 * Fires from `GET /v1/queue/result/:request_id` when the underlying
 * request is in `'queued'` or `'in_progress'` — caller polled too
 * fast. ARCHITECTURE.md §6.4. The route returns 425, and a
 * thoughtful client implements the backoff schedule documented in
 * §10.2 (2s → 4s → 8s → 16s → 30s).
 *
 * ### Operator runbook
 * 1. Single client hitting 425 in a loop is a client bug — they're
 *    not respecting backoff. Look at `auth_source` + the request_id
 *    pattern (same id polled N times within 1s) → identify the
 *    caller, contact them.
 * 2. Fleet-wide spike of 425 suggests fal latency has regressed:
 *    requests legitimately aren't done yet by the time the
 *    recommended backoff says "check". Cross-reference with
 *    `gateway_request_duration_seconds` p95 by model. Tell clients
 *    to stretch the upper bound of their backoff schedule.
 * 3. Never alert on this — 425 is a normal response under correct
 *    client behavior. Only watch the ratio to total `/result`
 *    requests for sanity.
 */
export class TooEarlyError extends AppError {
  readonly statusCode = 425;
  readonly code = 'TOO_EARLY';
}

/**
 * Caller asked for the output of a request that the provider rejected
 * (`requests.status = 'failed'`). Distinct from `ProviderError`
 * (transient upstream failure during our own poll) — this fires only
 * for terminal-state retrieval where the provider itself decided the
 * job is unrecoverable.
 *
 * 422 because the request entity is known and valid, but the
 * operation can't be satisfied due to the resource's terminal state.
 * Status endpoint already surfaces `'failed'` to the client; this
 * error gives the result endpoint a matching shape (S5 review item
 * 3 — consistency between status and result endpoints).
 *
 * ### Operator runbook
 * 1. Look up the affected `request_id` in `requests`. Cross-reference
 *    with provider's job page (fal dashboard) to see WHY it failed
 *    (model rejected input, ran out of GPU memory, etc).
 * 2. If a single client is hitting this in a loop on the same
 *    request_id, they're not respecting the terminal state — contact
 *    them to fix the client.
 * 3. Fleet-wide spike → check fal status page; could be a model
 *    regression upstream.
 */
export class RequestFailedError extends AppError {
  readonly statusCode = 422;
  readonly code = 'REQUEST_FAILED';
}

/**
 * Caller asked for the output of a request we abandoned
 * (`requests.status = 'timeout'`). We marked the request as
 * timed-out via Stage 8 sweeper after > 1h with no terminal status
 * from the provider; the result is permanently unavailable from
 * the gateway's perspective.
 *
 * 422 for the same reason as `RequestFailedError` — terminal-state
 * mismatch, not transient. The client should resubmit, not retry
 * the same request id.
 *
 * ### Operator runbook
 * 1. Single-request: check `requests.created_at` and the
 *    `poll-stale-jobs` worker log for the timeout decision moment.
 *    Was the upstream actually stuck, or did we time out something
 *    that completed at fal shortly after?
 * 2. Fleet-wide rate: usually correlates with a fal latency
 *    regression. The 1h timeout threshold is generous; if it's
 *    being hit often, fal queue depth is a serious problem.
 */
export class RequestTimedOutError extends AppError {
  readonly statusCode = 422;
  readonly code = 'REQUEST_TIMED_OUT';
}

/**
 * Wall-time budget exceeded. Today fires only for upstream HTTP calls
 * (`AbortSignal.timeout` on fetch to provider). Stage 6+ may extend to
 * other timeout scenarios — see TODO.md #12 for the namespace plan.
 *
 * ### Operator runbook
 * 1. Check `request_events` for `latency_ms` p95/p99 against the
 *    affected `provider`/`model`. Is this isolated to one model or
 *    fleet-wide?
 * 2. Check the gateway's outbound `fetch` timeoutMs config — has it
 *    been lowered recently? Default is 30s; below 5s is suspicious.
 * 3. If isolated to one provider/model combo: check the provider's
 *    own queue-depth dashboard. They may be backed up; transient
 *    `TIMEOUT` spikes are expected during load events.
 */
export class TimeoutError extends AppError {
  readonly statusCode = 504;
  readonly code = 'TIMEOUT';
}
