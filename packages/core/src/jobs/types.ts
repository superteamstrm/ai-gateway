/**
 * Bounded enum for `worker_jobs_processed_total{status}`. Stage 11
 * dashboards rely on the small cardinality — adding a 5th value
 * means revisiting all the rate-mix queries in
 * `docs/observability-recipes.md`.
 *
 * - `success`  — every operation within the tick succeeded.
 * - `partial`  — job made progress but some sub-operations failed
 *                (e.g. poll-stale-jobs processed 49 rows OK, 1
 *                threw a provider error). `details` carries
 *                bounded per-outcome counts.
 * - `skipped`  — nothing to do (empty buffer) OR another tick
 *                still running (overlap). `details.reason` says
 *                which.
 * - `fail`     — upstream/infrastructure failure (DB query
 *                rejected, Redis unreachable). Scheduler logs
 *                error-level and emits status='fail'.
 */
export type JobStatus = 'success' | 'partial' | 'skipped' | 'fail';

/**
 * Result type returned by every `Job.run()` implementation.
 *
 * `details` is optional and bounded by the job — flush-stats might
 * include `{ drained, reEnqueued }`, poll-stale-jobs might include
 * `{ polled, terminated, timeout, error }`. NEVER include
 * unbounded values (request_id, project_id, etc) — the scheduler
 * stamps job_name into the metric label and the details into the
 * log payload only.
 *
 * Throwing from `run()` is also fine — the scheduler catches and
 * maps to `{ status: 'fail', details: { error } }`.
 */
export interface JobResult {
  readonly status: JobStatus;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface Job {
  /**
   * Stable identifier — used as `job_name` metric label, so it
   * MUST be a bounded enum (i.e. don't generate per-invocation
   * suffixes). One Job instance = one label value.
   */
  readonly name: string;
  run(): Promise<JobResult>;
}
