import {
  AppError,
  type Clock,
  NotFoundError,
  ProviderContentError,
  ProviderError,
  RequestFailedError,
  type RequestId,
  RequestTimedOutError,
  TooEarlyError,
  ValidationError,
  toRequestId,
} from '@ai-gateway/shared';
import type { Logger } from '../observability/logger.js';
import { noopMetricsRecorder } from '../observability/metrics/noop.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { PricingService } from '../pricing/pricing-service.js';
import { type ProviderRegistry, createFalOnlyRegistry } from '../providers/registry.js';
import type { QueueProvider, QueueStatusResult } from '../providers/types.js';
import type { RequestsRepo } from '../repositories/requests-repo.js';
import type { RequestEvent } from '../stats/types.js';
import { type RequestEventEmitter, emitTerminalMetricsIfFirst } from './terminal-metrics.js';
import {
  type GetResultInput,
  type GetResultOutput,
  type GetStatusInput,
  type GetStatusOutput,
  type SubmitInput,
  type SubmitOutput,
  isTerminalStatus,
} from './types.js';

export interface QueueServiceOptions {
  /**
   * Multi-provider dispatch table. Preferred over the `provider` /
   * `defaultFalApiKey` pair below, which is kept so the pre-registry
   * construction (and every existing unit test) still compiles.
   * Exactly one of `providers` or `provider` + `defaultFalApiKey`
   * must be supplied.
   */
  readonly providers?: ProviderRegistry;
  /** @deprecated Supply `providers` instead. fal-only shorthand. */
  readonly provider?: QueueProvider;
  readonly requestsRepo: RequestsRepo;
  /**
   * @deprecated Supply `providers` instead.
   * Default fal.ai API key from `config.FAL_API_KEY`. Used when the
   * project doesn't carry its own `falApiKey` override.
   */
  readonly defaultFalApiKey?: string;
  readonly clock: Clock;
  readonly logger?: Logger;
  /**
   * Used in S9 to emit `gateway_requests_total` /
   * `gateway_request_duration_seconds` on terminal transitions
   * observed in `getStatus`. Defaults to noop so unit tests don't
   * need to wire one explicitly.
   */
  readonly metrics?: MetricsRecorder;
  /**
   * Per-request analytics production. When BOTH are present, a
   * `RequestEvent` (with computed cost) is pushed to the stats buffer
   * on each terminal transition → ClickHouse `request_events` (powers
   * `/v1/stats/me`, billing reconcile, the per-project dashboard).
   * Optional so unit tests that only care about routing/metrics omit
   * them; production DI wires both.
   */
  readonly pricingService?: Pick<PricingService, 'getPrice' | 'calculateCost'>;
  readonly statsBuffer?: RequestEventEmitter;
}

/**
 * Orchestrates the three queue operations on top of the provider
 * abstraction and the `requests` table. Stage 5 — see
 * ARCHITECTURE.md §6.2-§6.4.
 *
 * Single QueueService instance per process; per-call apiKey resolution
 * happens here (CLAUDE.md project decision #2):
 *
 *   apiKey = project.falApiKey ?? config.FAL_API_KEY
 *
 * The provider doesn't know about projects — it just receives an
 * already-resolved key.
 */
export class QueueService {
  private readonly providers: ProviderRegistry;
  private readonly requestsRepo: RequestsRepo;
  private readonly clock: Clock;
  private readonly logger: Logger | undefined;
  // Reserved for S9 — emit-lock + counter/histogram wiring. Stored now
  // so the public constructor signature is stable across the S5/S9
  // boundary.
  protected readonly metrics: MetricsRecorder;
  private readonly pricingService: Pick<PricingService, 'getPrice' | 'calculateCost'> | undefined;
  private readonly statsBuffer: RequestEventEmitter | undefined;

  constructor(options: QueueServiceOptions) {
    if (options.providers) {
      this.providers = options.providers;
    } else if (options.provider && options.defaultFalApiKey) {
      this.providers = createFalOnlyRegistry(options.provider, options.defaultFalApiKey);
    } else {
      throw new ValidationError(
        'QueueService: supply either `providers` or both `provider` and `defaultFalApiKey`',
      );
    }
    this.requestsRepo = options.requestsRepo;
    this.clock = options.clock;
    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.pricingService = options.pricingService;
    this.statsBuffer = options.statsBuffer;
  }

  /**
   * POST /v1/queue/submit — section §6.2.
   *
   * Order of operations (open design decision #1 from D1, resolved
   * "A"): provider.submit FIRST, then INSERT. Trade-off acknowledged
   * — if INSERT fails after a successful submit, the provider job is
   * orphaned. Mitigation lives in TODO #15 (Stage 8 sweeper). The
   * alternative (INSERT 'pending' → submit → UPDATE 'queued') is
   * safer but costs an extra round-trip in the hot path; ship the
   * simpler version first.
   */
  async submit(input: SubmitInput): Promise<SubmitOutput> {
    // Dispatch BEFORE the try: an unknown / not-enabled provider is a
    // 400 for the caller, not an upstream failure, and must not land in
    // `gateway_submit_failed_total` (which pages the on-call).
    const binding = this.providers.get(input.provider);
    const apiKey = this.providers.resolveApiKey(input.provider, input.project);

    let upstream: Awaited<ReturnType<QueueProvider['submit']>>;
    try {
      upstream = await binding.provider.submit({
        apiKey,
        model: input.model,
        input: input.input,
        signal: input.signal,
      });
    } catch (err) {
      // Submit failed BEFORE we created a request row → this never enters
      // the tracked lifecycle (no requests/request_events row), so it is
      // invisible in gateway_requests_total. Count it explicitly so a fal
      // account-locked / exhausted-balance / provider-down storm is visible
      // + alertable. reason = the AppError code (PROVIDER_AUTH_FAILED for
      // 401/403-locked, PROVIDER_UNAVAILABLE for 5xx, TIMEOUT, …).
      // Prefer fal's machine-readable error_type (richer) over our coarse
      // AppError code when present.
      const reason = err instanceof AppError ? (err.providerErrorType ?? err.code) : 'UNKNOWN';
      const httpStatus = err instanceof AppError ? err.statusCode : 500;
      // A 4xx here is the CLIENT's input being wrong (an unknown model, a
      // `webhook_url` we refuse to forward, a body the provider rejected).
      // It is not operator-actionable, and `gateway_submit_failed_total`
      // drives a Telegram page — so counting it would let a client typo
      // wake the on-call about a provider that is perfectly healthy. This
      // matters more for pika than fal: pika models are checked against a
      // local allowlist, so a bad one never even reaches the provider.
      //
      // The per-project `request_events` row is still written either way:
      // client errors ARE worth seeing per-project in Grafana, they are
      // just not worth paging for.
      const operatorActionable = httpStatus >= 500 || httpStatus === 429;
      if (operatorActionable) {
        this.metrics.inc('gateway_submit_failed_total', { provider: input.provider, reason });
      }
      // Persist a per-project analytics row (ClickHouse via the stats
      // buffer) so submit failures are searchable per-project + by reason,
      // not just a Prometheus rate. Best-effort.
      await this.emitSubmitFailureEvent(input, reason, httpStatus);
      throw err;
    }

    let row: Awaited<ReturnType<RequestsRepo['insert']>>;
    try {
      row = await this.requestsRepo.insert({
        projectId: input.project.id,
        provider: input.provider,
        model: input.model,
        externalId: upstream.requestId,
        status: 'queued',
        authSource: input.authSource,
        statusUrl: upstream.statusUrl,
        responseUrl: upstream.responseUrl,
      });
    } catch (err) {
      // Provider call already succeeded → fal has a job we can't track.
      // Surface as error log with cause; orphan-detection (TODO #15)
      // handles the lifecycle. Re-throw so the route returns 502 —
      // the client should NOT see a queued-success response if our
      // book-keeping failed.
      //
      // The `event: 'orphan_request'` tag is the grep key for both
      // log aggregators and Sentry grouping — every orphan rolls up
      // into one issue rather than fragmenting by model/project.
      this.logger?.error(
        {
          event: 'orphan_request',
          provider: input.provider,
          model: input.model,
          projectId: input.project.id,
          externalId: upstream.requestId,
          err,
          cause: err,
        },
        'queue submit: provider call succeeded but DB insert failed (orphan)',
      );
      this.metrics.inc('gateway_submit_failed_total', {
        provider: input.provider,
        reason: 'ORPHAN',
      });
      await this.emitSubmitFailureEvent(input, 'ORPHAN', 502);
      throw new ProviderError('Failed to persist accepted submission', { cause: err });
    }

    const requestId = toRequestId(row.id);

    // S9 — submission-side counter. Emitted ONLY after both legs
    // (provider call + DB insert) succeed, so the rate matches the
    // count of requests we accepted responsibility for. Pairs with
    // gateway_requests_total (terminal): dashboards can plot
    // submitted - completed = in_flight, and divergence between the
    // two rates is the canonical "something's stuck" signal.
    // Bounded labels: provider, auth_source.
    this.metrics.inc('gateway_requests_submitted_total', {
      provider: input.provider,
      auth_source: input.authSource,
    });

    this.logger?.debug(
      {
        provider: input.provider,
        model: input.model,
        requestId,
        externalId: upstream.requestId,
        authSource: input.authSource,
      },
      'queue submit ok',
    );

    return {
      requestId,
      status: 'queued',
      statusUrl: `/v1/queue/status/${requestId}`,
      resultUrl: `/v1/queue/result/${requestId}`,
    };
  }

  /**
   * Persists a `status='failed'` analytics row for a submit that failed
   * BEFORE a request row existed (fal rejected the submit, or our insert
   * failed). Goes through the same stats buffer → ClickHouse `request_events`
   * pipeline as terminal metrics, so submit failures become searchable
   * per-project + by reason in Grafana — not just a Prometheus rate.
   *
   * No cost (the job never ran), no request_id / fal_request_id (never
   * created). `error_code` carries the reason; `error_message` stays EMPTY
   * on purpose — fal's detail can echo the prompt (CLAUDE.md §6.3), so we
   * keep the human text in server logs only. Best-effort: `emit` never
   * throws (Redis LPUSH; failures self-meter via stats_emit_failed_total).
   */
  private async emitSubmitFailureEvent(
    input: SubmitInput,
    errorCode: string,
    httpStatus: number,
  ): Promise<void> {
    if (!this.statsBuffer) return;
    const event: RequestEvent = {
      ts: this.clock.now().toISOString(),
      projectId: input.project.id,
      projectName: input.project.name,
      provider: input.provider,
      model: input.model,
      endpoint: '/v1/queue/submit',
      status: 'failed',
      httpStatus,
      latencyMs: 0,
      requestBytes: 0,
      responseBytes: 0,
      numImagesInput: 0,
      numImagesOutput: 0,
      costUsd: null,
      costUnit: '',
      isUnpriced: 0,
      authSource: input.authSource,
      requestId: '',
      falRequestId: '',
      errorCode,
      errorMessage: '',
    };
    await this.statsBuffer.emit(event);
  }

  /**
   * GET /v1/queue/status/:request_id — section §6.3.
   *
   * Lookup is tenant-scoped (cross-project → 404, same response as
   * unknown id; ARCHITECTURE.md §6.3 / D1 design decision #2).
   *
   * Terminal rows return the cached status without re-polling fal.
   * Non-terminal rows trigger a sync poll (D1 design decision #3 —
   * sync-poll wins for client experience; throttle is TODO #16).
   *
   * Metric emission on terminal transition (S9, ARCHITECTURE.md §11.2):
   * - `gateway_requests_total{provider, status, auth_source}` counter
   * - `gateway_request_duration_seconds{provider, status}` histogram
   *
   * Both are guarded by `acquireMetricEmitLock` so the route and the
   * Stage 8 sweeper observing the same transition emit exactly once
   * combined. Duration is `(now - createdAt) / 1000` — wall-time the
   * client waited, including any time the request sat in our queue
   * before fal picked it up.
   */
  async getStatus(input: GetStatusInput): Promise<GetStatusOutput> {
    const row = await this.requestsRepo.findById(input.requestId, input.project.id);
    if (!row) throw new NotFoundError(`Request ${input.requestId} not found`);

    // Already terminal — no need to bother fal again.
    if (isTerminalStatus(row.status)) {
      return this.toStatusDto(input.requestId, row.status);
    }

    // Non-terminal: sync-poll upstream. Dispatch on the ROW's provider —
    // the request was submitted to whichever provider the row records,
    // regardless of what the caller is submitting to now.
    const binding = this.providers.get(row.provider);
    const apiKey = this.providers.resolveApiKey(row.provider, input.project);
    const upstream = await binding.provider.pollStatus({
      apiKey,
      statusUrl: row.statusUrl,
      signal: input.signal,
    });

    const now = this.clock.now();
    const becameTerminal = isTerminalStatus(upstream.status);

    const applied = await this.requestsRepo.updateStatusAndPolled({
      id: input.requestId,
      status: upstream.status,
      lastPolledAt: now,
      ...(becameTerminal ? { completedAt: now } : {}),
    });

    if (!applied) {
      // Terminal-protection kicked in — another observer reached a
      // terminal status between our findById and our UPDATE. The DB
      // is now the source of truth; re-read it and return THAT,
      // not the upstream view we just collected.
      //
      // Metric emission deliberately skipped here — the OTHER observer
      // wins the emit-lock too (it'll see metric_emitted_at IS NULL
      // before we get there), so we don't try.
      // Stage 11 C8 (TODO #18) — structured `event` field for
      // log greppability + bounded counter for dashboard rate.
      // `operation` label is bounded — only `'getStatus'` today;
      // future Stage 8 sweeper-side observers will join with their
      // own enum value. NOT an `eventTag` — this is warn level and
      // the Sentry transport only forwards error+/fatal, so a
      // Sentry-tag would never reach Sentry anyway. If operators
      // ever want to surface this in Sentry, bump to error level
      // AND add 'stale_observer' to KNOWN_EVENT_TAGS in sentry.ts.
      this.metrics.inc('gateway_stale_observer_total', { operation: 'getStatus' });
      this.logger?.warn(
        {
          event: 'stale_observer',
          operation: 'getStatus',
          requestId: input.requestId,
          observedStatus: upstream.status,
        },
        'queue getStatus: terminal-protection no-op (stale observer)',
      );
      const fresh = await this.requestsRepo.findById(input.requestId, input.project.id);
      if (!fresh) {
        // Cannot happen in practice — the row existed at the start
        // of this call. If it disappeared, surface as 404 rather
        // than fabricating a status.
        throw new NotFoundError(`Request ${input.requestId} not found`);
      }
      return this.toStatusDto(input.requestId, fresh.status);
    }

    // Update applied successfully. If we just observed a terminal
    // transition AND we win the emit-lock, emit the counter +
    // histogram exactly once. Stage 8 sweeper would lose the race
    // against us here and silently skip.
    if (becameTerminal) {
      await this.emitTerminalMetrics({
        upstreamStatus: upstream.status,
        authSource: row.authSource,
        provider: row.provider,
        createdAt: row.createdAt,
        completedAt: now,
        requestId: input.requestId,
        // Analytics-event fields (RequestEvent → ClickHouse
        // request_events). projectName comes from the auth context
        // (not stored on the requests row); inferenceTimeSec from the
        // provider status drives second-based cost.
        model: row.model,
        projectId: row.projectId,
        projectName: input.project.name,
        falRequestId: row.externalId ?? '',
        inferenceTimeSec: upstream.metrics.inferenceTimeSec,
        failureCode: upstream.failure?.code,
      });

      // Providers that report their own authoritative charge inline
      // (Pika) hand it to us on this very poll. Persist it so the
      // worker's settle job can move it into ClickHouse
      // `request_billing` — the gateway has no ClickHouse writer and
      // must not grow one on a client-facing path.
      await this.recordProviderCharge(input.requestId, upstream.charge);
    }

    return this.toStatusDto(input.requestId, upstream.status);
  }

  /**
   * Persists a provider-reported inline charge observed on the terminal
   * poll (Pika). No-op when the provider reports none (fal).
   *
   * Deliberately writes only to Postgres. The authoritative ClickHouse
   * `request_billing` row is written by the WORKER's settle job: the
   * gateway has no ClickHouse writer (its CH client is a readiness
   * probe), and adding a synchronous CH insert to `/v1/queue/status`
   * would put a second datastore on a client-facing path — exactly what
   * the Redis-buffer → worker-drain stats pipeline exists to avoid.
   *
   * Best-effort: a failure here must not fail the client's status call.
   * The settle job IS the backstop — its scan deliberately includes
   * terminal rows with a NULL `billing_next_attempt_at`, so a row whose
   * charge write never landed is still picked up and re-read rather than
   * silently losing the spend.
   *
   * Note this write does NOT complete the accounting even on success: a
   * `settled` charge lands in Postgres here and is moved to ClickHouse
   * `request_billing` by the settle job, which is the only writer.
   *
   * Retry cadence follows Pika's documented guidance: `pending` is
   * usually durable in well under a second, `unavailable` means their
   * billing read failed and asks for >= 30s.
   */
  private async recordProviderCharge(
    requestId: RequestId,
    charge: QueueStatusResult['charge'],
  ): Promise<void> {
    if (!charge) return;
    try {
      const now = this.clock.now();
      const nextAttemptAt =
        charge.state === 'settled'
          ? null
          : new Date(now.getTime() + (charge.state === 'pending' ? 1_000 : 30_000));
      await this.requestsRepo.recordProviderCharge({
        id: requestId,
        state: charge.state,
        ...(charge.microUsd !== undefined ? { microUsd: charge.microUsd } : {}),
        nextAttemptAt,
      });
    } catch (err) {
      this.logger?.error(
        {
          event: 'provider_charge_record_failed',
          requestId,
          chargeState: charge.state,
          err,
          cause: err,
        },
        'queue getStatus: failed to persist provider charge (settle job will retry)',
      );
    }
  }

  /**
   * Thin wrapper around `emitTerminalMetricsIfFirst` (queue/terminal-metrics.ts).
   *
   * The actual emit logic and label set are in the shared helper so the
   * Stage 8 sweeper can reuse them verbatim — both call sites observe
   * the same terminal transition and must emit the same metric shape
   * exactly once (DB-side emit-lock decides the winner). The helper
   * narrows the status to the terminal subset; callers feed only
   * statuses that have actually passed `isTerminalStatus`.
   */
  private async emitTerminalMetrics(args: {
    readonly upstreamStatus: 'completed' | 'failed' | 'timeout';
    readonly authSource: 'jwt' | 'api_key';
    readonly provider: string;
    readonly createdAt: Date;
    readonly completedAt: Date;
    readonly requestId: RequestId;
    readonly model: string;
    readonly projectId: string;
    readonly projectName: string;
    readonly falRequestId: string;
    readonly inferenceTimeSec: string | undefined;
    readonly failureCode: string | undefined;
  }): Promise<void> {
    await emitTerminalMetricsIfFirst({
      repo: this.requestsRepo,
      metrics: this.metrics,
      requestId: args.requestId,
      provider: args.provider,
      status: args.upstreamStatus,
      authSource: args.authSource,
      createdAt: args.createdAt,
      completedAt: args.completedAt,
      // RequestEvent → ClickHouse request_events, only when production
      // DI supplied both pricing + buffer. Emitted behind the same
      // emit-lock (exactly once per request).
      ...(this.pricingService && this.statsBuffer
        ? {
            statsEvent: {
              statsBuffer: this.statsBuffer,
              pricingService: this.pricingService,
              projectId: args.projectId,
              projectName: args.projectName,
              model: args.model,
              endpoint: '/v1/queue/submit',
              falRequestId: args.falRequestId,
              inferenceTimeSec: args.inferenceTimeSec,
              failureCode: args.failureCode,
              logger: this.logger,
            },
          }
        : {}),
    });
  }

  /**
   * GET /v1/queue/result/:request_id — section §6.4.
   *
   * Error mapping (S5 review item 3 — consistency between status and
   * result endpoints, so a client developer doesn't see /status say
   * 'failed' while /result says 404):
   *
   *   missing / cross-project  →  404 NotFoundError
   *   queued | in_progress     →  425 TooEarlyError
   *   failed                   →  422 RequestFailedError
   *   timeout                  →  422 RequestTimedOutError
   *   completed                →  200 + raw fal output
   *
   * `failed` / `timeout` use 422 because the request entity is
   * known and valid; the operation can't be satisfied due to the
   * resource's terminal state. fal carries diagnostic data on
   * failed jobs that we may want to surface inside the error body
   * later — for MVP the typed error class is enough to give the
   * client the right retry decision (resubmit, don't retry).
   */
  async getResult(input: GetResultInput): Promise<GetResultOutput> {
    const row = await this.requestsRepo.findById(input.requestId, input.project.id);
    if (!row) throw new NotFoundError(`Request ${input.requestId} not found`);

    if (row.status === 'queued' || row.status === 'in_progress') {
      throw new TooEarlyError(
        `Request ${input.requestId} not yet complete (status: ${row.status})`,
      );
    }
    if (row.status === 'failed') {
      throw new RequestFailedError(`Request ${input.requestId} failed; no result available`);
    }
    if (row.status === 'timeout') {
      throw new RequestTimedOutError(`Request ${input.requestId} timed out; no result available`);
    }

    const binding = this.providers.get(row.provider);
    const apiKey = this.providers.resolveApiKey(row.provider, input.project);
    let upstream: Awaited<ReturnType<QueueProvider['fetchResult']>>;
    try {
      upstream = await binding.provider.fetchResult({
        apiKey,
        responseUrl: row.responseUrl,
        signal: input.signal,
      });
    } catch (err) {
      // The job reached COMPLETED at fal (it ran → it was billed), but the
      // result is empty: content blocked / no media generated. The
      // request_events row is already `completed`, so without these signals
      // the "paid for nothing" outcome is INVISIBLE. reason = fal error_type.
      if (err instanceof ProviderContentError) {
        const reason = err.providerErrorType ?? 'unknown';
        this.metrics.inc('gateway_result_empty_total', {
          provider: row.provider,
          reason,
        });
        // ...and persist a per-project history row (ClickHouse via the stats
        // buffer), so the empty/blocked outcome is searchable per-project +
        // by reason in Grafana — not just a Prometheus rate. Idempotent: a
        // client polling /result repeatedly emits exactly ONE row.
        await this.emitEmptyResultEvent(input, row, reason);
      }
      throw err;
    }

    return { output: upstream.output };
  }

  /**
   * Persists a `status='failed'` analytics row for an empty / blocked
   * `/v1/queue/result` outcome (`no_media_generated` /
   * `content_policy_violation`): fal ran the job (COMPLETED + billed) but
   * produced no usable media. The `completed` row (with its billed cost)
   * was already emitted at status-poll time — this is an ADDITIONAL outcome
   * row so the dead spend is visible per-project.
   *
   * - `endpoint: '/v1/queue/result'` distinguishes it from submit-failure
   *   rows (`/v1/queue/submit`) in the history table.
   * - `costUsd: null` — the billed cost lives on the `completed` row; null
   *   here avoids double-counting project spend.
   * - Idempotent via `acquireResultOutcomeLock` — repeated /result polls for
   *   the same request emit ONE row.
   * - `errorMessage` stays EMPTY — fal's detail echoes the prompt
   *   (CLAUDE.md §6.3); the human text stays in logs only.
   *
   * Best-effort: the lock is a DB write that CAN throw, so the whole body is
   * wrapped — a failure here must never mask the ProviderContentError the
   * caller is about to re-throw, nor break the request flow.
   */
  private async emitEmptyResultEvent(
    input: GetResultInput,
    row: {
      readonly provider: string;
      readonly model: string;
      readonly externalId: string | null;
      readonly authSource: 'jwt' | 'api_key';
    },
    errorCode: string,
  ): Promise<void> {
    if (!this.statsBuffer) return;
    try {
      const won = await this.requestsRepo.acquireResultOutcomeLock(input.requestId);
      if (!won) return;
      const event: RequestEvent = {
        ts: this.clock.now().toISOString(),
        projectId: input.project.id,
        projectName: input.project.name,
        provider: row.provider,
        model: row.model,
        endpoint: '/v1/queue/result',
        status: 'failed',
        httpStatus: 422,
        latencyMs: 0,
        requestBytes: 0,
        responseBytes: 0,
        numImagesInput: 0,
        numImagesOutput: 0,
        costUsd: null,
        costUnit: '',
        isUnpriced: 0,
        authSource: row.authSource,
        requestId: input.requestId,
        falRequestId: row.externalId ?? '',
        errorCode,
        errorMessage: '',
      };
      await this.statsBuffer.emit(event);
    } catch (err) {
      this.logger?.error(
        {
          event: 'empty_result_event_emit_failed',
          requestId: input.requestId,
          err,
          cause: err,
        },
        'getResult: failed to persist empty-result history row (analytics best-effort; request unaffected)',
      );
    }
  }

  private toStatusDto(requestId: RequestId, status: GetStatusOutput['status']): GetStatusOutput {
    return {
      requestId,
      status,
      statusUrl: `/v1/queue/status/${requestId}`,
      resultUrl: `/v1/queue/result/${requestId}`,
    };
  }
}
