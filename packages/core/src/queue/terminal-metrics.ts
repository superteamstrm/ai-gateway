import type { RequestId } from '@ai-gateway/shared';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { PricingService } from '../pricing/pricing-service.js';
import type { RequestsRepo } from '../repositories/requests-repo.js';
import type { RequestEvent } from '../stats/types.js';

/**
 * Status values that can appear as the final outcome of a request. Subset
 * of the schema enum — the in-flight stages (`queued`, `in_progress`) are
 * not terminal and never trigger metric emission.
 */
export type TerminalMetricStatus = 'completed' | 'failed' | 'timeout';

/**
 * Minimal emitter surface for the analytics `RequestEvent`. `StatsBuffer`
 * satisfies it; unit tests pass a mock to capture the event.
 */
export interface RequestEventEmitter {
  emit(event: RequestEvent): Promise<void>;
}

/**
 * Per-request analytics production. When supplied to
 * `emitTerminalMetricsIfFirst`, a `RequestEvent` is computed (cost via
 * `PricingService`) and pushed to the stats buffer exactly ONCE per
 * request — behind the same emit-lock as the Prometheus counter — so it
 * lands in ClickHouse `request_events` via the worker flush-stats drain.
 * This is what populates `/v1/stats/me`, the billing reconcile aggregate,
 * and the per-project usage dashboard.
 */
export interface StatsEventProduction {
  readonly statsBuffer: RequestEventEmitter;
  readonly pricingService: Pick<PricingService, 'getPrice' | 'calculateCost'>;
  readonly projectId: string;
  readonly projectName: string;
  readonly model: string;
  /** Request endpoint, e.g. `/v1/queue/submit`. */
  readonly endpoint: string;
  /** Provider request id (fal's UUID); `''` if the row never got one. */
  readonly falRequestId: string;
  /**
   * Inference wall-time in seconds (fractional string) from the provider
   * status, when present — drives `unit: 'second'` pricing. Absent for
   * ancient-timeout rows a sweeper marks without polling, and for
   * image/megapixel/token-priced models (→ recorded `is_unpriced`).
   */
  readonly inferenceTimeSec?: string;
  /**
   * Provider's machine-readable failure code for a terminal `failed`
   * status (Pika's `ModelErrorCode`; absent for fal, whose queue status
   * carries no error body, and for non-failed outcomes).
   *
   * Persisted to `request_events.error_code` so a failed request is
   * diagnosable. The provider's human `message` is deliberately NOT
   * carried here — it is provider-influenced text that can echo the
   * prompt, and `error_message` stays empty by design (CLAUDE.md §6.3).
   */
  readonly failureCode?: string;
  readonly logger?: Logger;
}

export interface EmitTerminalMetricsInput {
  readonly repo: RequestsRepo;
  readonly metrics: MetricsRecorder;
  readonly requestId: RequestId;
  readonly provider: string;
  readonly status: TerminalMetricStatus;
  readonly authSource: 'jwt' | 'api_key';
  /** Request submission time — used to compute observed wall-time. */
  readonly createdAt: Date;
  /** Terminal-transition observation time. */
  readonly completedAt: Date;
  /**
   * Optional per-request analytics production. When present, a
   * `RequestEvent` is ALSO emitted to the stats buffer (→ ClickHouse
   * `request_events`). The gateway (`QueueService.getStatus`) wires it;
   * unit tests that only assert the Prometheus counter omit it.
   */
  readonly statsEvent?: StatsEventProduction;
}

/** HTTP status recorded on the analytics event per terminal outcome. */
const TERMINAL_HTTP_STATUS: Record<TerminalMetricStatus, number> = {
  completed: 200,
  failed: 502,
  timeout: 504,
};

/**
 * Atomic single-writer emit for the `gateway_requests_total` counter,
 * the `gateway_request_duration_seconds` histogram, AND (when
 * `statsEvent` is supplied) the ClickHouse-bound `RequestEvent`.
 *
 * ## Why a free function and not a class method
 *
 * Two call sites observe terminal transitions:
 *
 *   1. `QueueService.getStatus` (GET /v1/queue/status) — Stage 5.
 *   2. `PollStaleJobsJob` worker tick — Stage 8.
 *
 * Both must emit the EXACT same labels for the SAME logical event so
 * Prometheus aggregations stay coherent. A free function pins the
 * canonical implementation and the label set in one place.
 *
 * ## Race semantics (load-bearing)
 *
 * Both call sites can observe the same transition. The DB-side
 * emit-lock (`acquireMetricEmitLock`) is the serialization point —
 * the first caller to UPDATE the `metric_emitted_at IS NULL` row
 * wins and emits; subsequent callers see `won === false` and quietly
 * no-op. The `RequestEvent` rides the SAME lock, so it too is emitted
 * exactly once per request (no double-counting in ClickHouse).
 *
 * ## Analytics is best-effort
 *
 * `RequestEvent` production (price lookup + buffer push) is wrapped so
 * any failure is swallowed + logged — it must NEVER break the request
 * flow. The Prometheus counter still fires.
 *
 * @returns `true` if THIS caller acquired the lock and emitted, `false`
 *          if another caller had already won.
 */
export async function emitTerminalMetricsIfFirst(
  input: EmitTerminalMetricsInput,
): Promise<boolean> {
  const won = await input.repo.acquireMetricEmitLock(input.requestId);
  if (!won) return false;

  input.metrics.inc('gateway_requests_total', {
    provider: input.provider,
    status: input.status,
    auth_source: input.authSource,
  });

  const durationMs = Math.max(0, input.completedAt.getTime() - input.createdAt.getTime());
  input.metrics.observe('gateway_request_duration_seconds', durationMs / 1000, {
    provider: input.provider,
    status: input.status,
  });

  if (input.statsEvent) {
    await produceRequestEvent(input, durationMs);
  }

  return true;
}

/**
 * Builds + emits the ClickHouse-bound `RequestEvent`. Best-effort: any
 * failure (price lookup, Redis push) is swallowed + logged so analytics
 * production can never break the request. `StatsBuffer.emit` already
 * swallows Redis errors; this wraps the price-lookup step too.
 */
async function produceRequestEvent(
  input: EmitTerminalMetricsInput,
  durationMs: number,
): Promise<void> {
  const s = input.statsEvent;
  if (!s) return;
  try {
    const price = await s.pricingService.getPrice(input.provider, s.model);
    const cost = s.pricingService.calculateCost(
      price,
      s.inferenceTimeSec !== undefined ? { seconds: s.inferenceTimeSec } : {},
    );
    const event: RequestEvent = {
      ts: input.completedAt.toISOString(),
      projectId: s.projectId,
      projectName: s.projectName,
      provider: input.provider,
      model: s.model,
      endpoint: s.endpoint,
      status: input.status,
      httpStatus: TERMINAL_HTTP_STATUS[input.status],
      latencyMs: durationMs,
      requestBytes: 0,
      responseBytes: 0,
      numImagesInput: 0,
      numImagesOutput: 0,
      costUsd: cost.costUsd,
      costUnit: price?.unit ?? '',
      isUnpriced: cost.isUnpriced ? 1 : 0,
      authSource: input.authSource,
      // Our internal id (what the client got from /v1/queue/submit), so the
      // analytics row carries BOTH ids. Distinct from falRequestId.
      requestId: input.requestId,
      falRequestId: s.falRequestId,
      errorCode: s.failureCode ?? '',
      // Intentionally always empty: the provider's diagnostic text can
      // contain prompt content, which must never reach analytics.
      errorMessage: '',
    };
    await s.statsBuffer.emit(event);
  } catch (err) {
    s.logger?.error(
      {
        event: 'request_event_emit_failed',
        requestId: input.requestId,
        err,
        cause: err,
      },
      'terminal: failed to produce request_event (analytics best-effort; request unaffected)',
    );
  }
}
