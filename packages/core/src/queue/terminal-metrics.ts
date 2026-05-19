import type { RequestId } from '@ai-gateway/shared';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { RequestsRepo } from '../repositories/requests-repo.js';

/**
 * Status values that can appear as the final outcome of a request. Subset
 * of the schema enum — the in-flight stages (`queued`, `in_progress`) are
 * not terminal and never trigger metric emission.
 */
export type TerminalMetricStatus = 'completed' | 'failed' | 'timeout';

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
}

/**
 * Atomic single-writer emit for the `gateway_requests_total` counter
 * and `gateway_request_duration_seconds` histogram.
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
 * canonical implementation and the label set in one place; any future
 * third call site (e.g. a manual /v1/queue/timeout endpoint) imports
 * the same helper instead of hand-rolling its own emit logic.
 *
 * ## Race semantics (load-bearing)
 *
 * Both call sites can observe the same transition. The DB-side
 * emit-lock (`acquireMetricEmitLock`) is the serialization point —
 * the first caller to UPDATE the `metric_emitted_at IS NULL` row
 * wins and emits; subsequent callers see `won === false` and quietly
 * no-op. Returning a boolean lets callers log race observations
 * without re-implementing the lock.
 *
 * ## Bounded labels (cardinality discipline)
 *
 * Counter: `{ provider, status, auth_source }`. Histogram: `{ provider,
 * status }` (no auth_source — would bloat bucket count without
 * adding distribution insight; auth_source breakdown lives on the
 * counter for rate analysis instead).
 *
 * Duration is computed as `max(0, (completedAt - createdAt) / 1000)`
 * to guarantee non-negative observations even under clock skew or
 * a backdated `completedAt` injection in tests.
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

  const durationSec = Math.max(0, (input.completedAt.getTime() - input.createdAt.getTime()) / 1000);
  input.metrics.observe('gateway_request_duration_seconds', durationSec, {
    provider: input.provider,
    status: input.status,
  });

  return true;
}
