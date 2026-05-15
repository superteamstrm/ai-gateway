/**
 * One row in the `stats:buffer` Redis list, shaped to map onto the ClickHouse
 * `request_events` table at drain time. Field names are TS-friendly camelCase;
 * the ClickHouseStatsWriter (C10) converts to snake_case before INSERT.
 */
export interface RequestEvent {
  /** ISO-8601 UTC timestamp of request completion. */
  readonly ts: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly provider: string;
  readonly model: string;
  readonly endpoint: string;
  readonly status: string;
  readonly httpStatus: number;
  readonly latencyMs: number;
  readonly requestBytes: number;
  readonly responseBytes: number;
  readonly numImagesInput?: number;
  readonly numImagesOutput?: number;
  /** Decimal string from `PricingService.calculateCost`, or null if unpriced. */
  readonly costUsd?: string | null;
  /** Empty string when not priced. */
  readonly costUnit: string;
  /** 0 | 1 — matches ClickHouse `is_unpriced UInt8`. */
  readonly isUnpriced: 0 | 1;
  readonly authSource: 'jwt' | 'api_key';
  readonly falRequestId: string;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

/**
 * Reasons recorded against `stats_emit_failed_total{reason}`. Bounded enum —
 * Prometheus cardinality discipline (see MetricsRecorder JSDoc).
 */
export type StatsEmitFailReason =
  | 'redis_timeout'
  | 'redis_error'
  | 'buffer_overflow'
  | 'serialization_error';
