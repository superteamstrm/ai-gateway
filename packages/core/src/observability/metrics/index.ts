export { noopMetricsRecorder } from './noop.js';
export { createPinoMetricsRecorder } from './pino.js';
export {
  FAL_PROVIDER_LATENCY_BUCKETS,
  JOB_DURATION_BUCKETS,
  METRIC_SCHEMA,
  UPLOAD_BYTES_BUCKETS,
  createPrometheusMetricsRecorder,
} from './prometheus.js';
export type {
  PrometheusMetricsRecorderBundle,
  PrometheusMetricsRecorderOptions,
} from './prometheus.js';
export type { MetricsRecorder } from './recorder.js';
// Re-export the Registry type so gateway / worker can wire it without
// importing prom-client directly — keeps the dependency scoped to core
// (per the "one-file swap to OpenTelemetry" promise on prometheus.ts).
export type { Registry as MetricsRegistry } from 'prom-client';
