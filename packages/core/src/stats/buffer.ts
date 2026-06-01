import { ValidationError } from '@ai-gateway/shared';
import type { RedisClient } from '../cache/client.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { RequestEvent, StatsEmitFailReason } from './types.js';

const DEFAULT_KEY = 'stats:buffer';
/** Per ARCHITECTURE.md §5.3. */
const DEFAULT_MAX_LENGTH = 100_000;
const DEFAULT_TIMEOUT_MS = 50;

/**
 * Outcome of a single `emit` attempt. Used internally to decide whether to
 * emit a failure metric and which `reason` label to apply.
 */
type EmitOutcome = 'ok' | 'timeout' | 'overflow' | 'redis_error';
type FailureOutcome = Exclude<EmitOutcome, 'ok'>;

export interface StatsBufferOptions {
  readonly redis: RedisClient;
  readonly metrics: MetricsRecorder;
  /** Redis list key. Defaults to `stats:buffer`. */
  readonly key?: string;
  /** Hard cap on LLEN; emits over this are dropped with `buffer_overflow`. */
  readonly maxLength?: number;
  /** Wall-time budget for the LLEN+LPUSH round-trip. Default 50ms. */
  readonly timeoutMs?: number;
}

/**
 * Single-instance Redis-backed buffer for `RequestEvent`s. The gateway emits
 * an event after every request; the worker drains via `ClickHouseStatsWriter`
 * and INSERTs batches into `request_events`.
 *
 * ## Failure model
 *
 * `emit` MUST NOT throw and MUST NOT block the calling request beyond the
 * configured `timeoutMs`. Failure paths swallow the error, increment
 * `stats_emit_failed_total{reason}` with one of four bounded reasons, and
 * return. Losing an observability event is preferable to failing a user
 * request.
 *
 * - `serialization_error` — `JSON.stringify(event)` threw (e.g. circular
 *   reference in dev). Skipped before any Redis call.
 * - `redis_timeout` — the LLEN+LPUSH round-trip exceeded `timeoutMs`.
 *   Implemented via `AbortSignal.timeout()` + `Promise.race` (CLAUDE.md
 *   §10.3 single-pattern convention).
 * - `buffer_overflow` — LLEN returned a value at or above `maxLength`.
 *   LPUSH skipped.
 * - `redis_error` — LLEN or LPUSH rejected (connection refused / reset /
 *   ECONNRESET / etc).
 */
export class StatsBuffer {
  private readonly redis: RedisClient;
  private readonly metrics: MetricsRecorder;
  private readonly key: string;
  private readonly maxLength: number;
  private readonly timeoutMs: number;

  constructor(options: StatsBufferOptions) {
    if (
      options.maxLength !== undefined &&
      (!Number.isSafeInteger(options.maxLength) || options.maxLength < 1)
    ) {
      throw new ValidationError(
        `StatsBuffer: maxLength must be a positive integer, got ${String(options.maxLength)}`,
      );
    }
    if (
      options.timeoutMs !== undefined &&
      (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs < 1)
    ) {
      throw new ValidationError(
        `StatsBuffer: timeoutMs must be a positive integer, got ${String(options.timeoutMs)}`,
      );
    }
    if (options.key !== undefined && options.key.length === 0) {
      throw new ValidationError('StatsBuffer: key must be a non-empty string');
    }
    this.redis = options.redis;
    this.metrics = options.metrics;
    this.key = options.key ?? DEFAULT_KEY;
    this.maxLength = options.maxLength ?? DEFAULT_MAX_LENGTH;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async emit(event: RequestEvent): Promise<void> {
    let serialized: string;
    try {
      serialized = JSON.stringify(event);
    } catch {
      this.metrics.inc('stats_emit_failed_total', { reason: 'serialization_error' });
      return;
    }

    // Manual clearable timer rather than AbortSignal.timeout: the
    // latter leaves an un-cancellable timer pending for the full
    // timeout even when the push wins the race, so under load every
    // emit would leave a stray 50ms timer keeping the event loop
    // warm. Clearing it on the happy path avoids that.
    let timeoutHandle: NodeJS.Timeout | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutHandle = setTimeout(() => resolve('timeout'), this.timeoutMs);
    });

    try {
      const outcome = await Promise.race([this.tryPush(serialized), timeoutPromise]);
      if (outcome === 'ok') {
        return;
      }
      this.metrics.inc('stats_emit_failed_total', { reason: outcomeToReason(outcome) });
    } finally {
      if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    }
  }

  private async tryPush(serialized: string): Promise<'ok' | 'overflow' | 'redis_error'> {
    try {
      const len = await this.redis.llen(this.key);
      if (len >= this.maxLength) {
        return 'overflow';
      }
      await this.redis.lpush(this.key, serialized);
      return 'ok';
    } catch {
      return 'redis_error';
    }
  }
}

function outcomeToReason(outcome: FailureOutcome): StatsEmitFailReason {
  switch (outcome) {
    case 'timeout':
      return 'redis_timeout';
    case 'overflow':
      return 'buffer_overflow';
    case 'redis_error':
      return 'redis_error';
  }
}
