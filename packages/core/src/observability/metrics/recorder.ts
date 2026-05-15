/**
 * Records metric increments. The Stage 3 default implementation logs to pino
 * at debug level; Stage 11 will swap in a Prometheus-backed implementation
 * via `createPrometheusMetricsRecorder(registry)`.
 *
 * **Cardinality discipline (load-bearing for Prometheus):**
 *
 * `labels` keys and values must be bounded enums. Putting unbounded values
 * (UUIDs, free-form strings, model identifiers) into labels makes the
 * TSDB explode because Prometheus creates a separate time series per unique
 * (name, labels) combination.
 *
 * - **Allowed**: `reason`, `unit`, `provider`, `status`, `auth_source`,
 *   `type` — each is a small fixed enum defined in the emitting service.
 * - **Forbidden**: `project_id`, `request_id`, `model`, `user_id`, any
 *   UUID, any user-supplied string.
 *
 * Bounded values about model/project belong in ClickHouse rows, not in
 * Prometheus labels.
 */
export interface MetricsRecorder {
  inc(name: string, labels?: Record<string, string>): void;
}
