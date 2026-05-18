/**
 * Records metric increments. The Stage 3 default implementation logs to pino
 * at debug level; Stage 11 will swap in a Prometheus-backed implementation
 * via `createPrometheusMetricsRecorder(registry)`.
 *
 * **Parameters:**
 * - `name` — metric identifier, e.g. `worker_stats_written_total`.
 * - `labels` — bounded enum keys/values (see cardinality discipline below).
 * - `value` — increment amount, defaults to 1. Use for counters that batch
 *   per call (e.g. `worker_stats_written_total` is incremented by the number
 *   of events written, not once per drain). Counter semantics: the rate
 *   shows event throughput, not call frequency.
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
  inc(name: string, labels?: Record<string, string>, value?: number): void;

  /**
   * Histogram observation. Stage 11's Prometheus implementation will
   * route this to the matching `prom-client` Histogram instance with
   * pre-declared buckets.
   *
   * Semantics matter: counters track event counts (rate); histograms
   * track distributions (p50/p95/p99). Use `inc` for "how many
   * requests completed", `observe` for "how long did each one take".
   *
   * **Parameters:**
   * - `name` — metric identifier, e.g. `gateway_request_duration_seconds`.
   * - `value` — the observation (duration in seconds, byte count, etc).
   * - `labels` — bounded enums; same cardinality discipline as `inc`.
   */
  observe(name: string, value: number, labels?: Record<string, string>): void;
}
