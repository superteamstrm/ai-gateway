import { z } from 'zod';

/**
 * Runtime schema for events read off the `stats:buffer` Redis list.
 * Used by `ClickHouseStatsWriter.drainOnce` to validate parsed JSON
 * before passing it to the CH mapper (CLAUDE.md §4.3 — Redis is
 * external data, never bypass Zod). Malformed events are DELed from
 * the batch, the failure metric is incremented, and a sample of the
 * raw payload is logged.
 *
 * Field names mirror the camelCase `RequestEvent` type. The
 * `ClickHouseStatsWriter` converts to snake_case before INSERT.
 */
export const RequestEventSchema = z.object({
  /** ISO-8601 UTC timestamp of request completion. */
  ts: z.string(),
  projectId: z.string(),
  projectName: z.string(),
  provider: z.string(),
  model: z.string(),
  endpoint: z.string(),
  status: z.string(),
  httpStatus: z.number(),
  latencyMs: z.number(),
  requestBytes: z.number(),
  responseBytes: z.number(),
  numImagesInput: z.number().optional(),
  numImagesOutput: z.number().optional(),
  /** Decimal string from `PricingService.calculateCost`, or null if unpriced. */
  costUsd: z.string().nullable().optional(),
  /** Empty string when not priced. */
  costUnit: z.string(),
  /** 0 | 1 — matches ClickHouse `is_unpriced UInt8`. */
  isUnpriced: z.union([z.literal(0), z.literal(1)]),
  authSource: z.enum(['jwt', 'api_key']),
  falRequestId: z.string(),
  errorCode: z.string().optional(),
  errorMessage: z.string().optional(),
});

export type RequestEvent = Readonly<z.infer<typeof RequestEventSchema>>;

/**
 * Reasons recorded against `stats_emit_failed_total{reason}`. Bounded enum —
 * Prometheus cardinality discipline (see MetricsRecorder JSDoc).
 */
export type StatsEmitFailReason =
  | 'redis_timeout'
  | 'redis_error'
  | 'buffer_overflow'
  | 'serialization_error';
