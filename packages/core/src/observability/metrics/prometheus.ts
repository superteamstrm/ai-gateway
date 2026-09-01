import v8 from 'node:v8';
import { Counter, Gauge, Histogram, Registry, collectDefaultMetrics } from 'prom-client';
import type { Logger } from '../logger.js';
import type { MetricsRecorder } from './recorder.js';

// ===========================================================================
// Bucket sets — pre-decided per metric type, JSDoc-justified.
// ===========================================================================

/**
 * Latency buckets for fal provider HTTP calls. Range: 10ms → 30s.
 *
 * Rationale:
 *   - 10–25 ms: cache hits / `/health/ready` style probes (sub-50ms means
 *     we never round-tripped to fal).
 *   - 50–250 ms: fal queue submit + status poll happy path.
 *   - 500 ms – 2 s: fal under load; still acceptable.
 *   - 5 s – 10 s: degradation territory; alerts fire at p95 > 5s (§11.5).
 *   - 30 s: max wall-clock per our `AbortSignal.timeout` budget for fal
 *     queue calls. Anything ≥ 30 s is `+Inf` — we already aborted.
 *
 * Used by: `gateway_request_duration_seconds`.
 */
export const FAL_PROVIDER_LATENCY_BUCKETS: readonly number[] = [
  0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 30,
];

/**
 * Byte-size buckets for fal image uploads. Range: 1 KB → 20 MB.
 *
 * Rationale (powers of ten, not powers of two — operators read tick labels):
 *   - 1 KB: tiny artifacts / generated tiles.
 *   - 10 KB / 100 KB: cropped thumbnails, JPEG previews.
 *   - 1 MB: typical mobile upload (compressed photo).
 *   - 5 MB: full-quality phone photo.
 *   - 20 MB: hard cap — the multipart parser rejects anything bigger
 *     (§5.7 body-limit policy). Bigger → `+Inf` bucket = rejected uploads.
 *
 * Used by: `gateway_upload_bytes`.
 */
export const UPLOAD_BYTES_BUCKETS: readonly number[] = [
  1024, 10240, 102400, 1048576, 5242880, 20971520,
];

/**
 * Duration buckets for worker job ticks. Range: 100 ms → 10 min.
 *
 * Rationale — worker jobs vary wildly:
 *   - `flush-stats` tick: typically < 500 ms (Redis LPOP + CH batch INSERT).
 *   - `poll-stale-jobs` tick: 1–30 s (per-row fal status calls).
 *   - `sync-fal-pricing-from-csv` (CLI): seconds to a minute (CSV parse +
 *     bulk UPSERT).
 *   - `reconcile-from-manual-entry` (CLI): can run minutes if CH aggregate
 *     spans a 30d window for a high-traffic project.
 *
 * 600 s = 10 min upper bound; anything longer signals a stuck job.
 *
 * Used by: `worker_jobs_duration_seconds`.
 */
export const JOB_DURATION_BUCKETS: readonly number[] = [0.1, 0.5, 1, 5, 10, 30, 60, 300, 600];

// ===========================================================================
// Schema — single source of truth for metric name → type / labels / buckets.
// Adding a new metric: append to METRIC_SCHEMA + emit it from your service.
// Adding a label to an existing metric: bump labelNames here AND every emit
// site must include the new key in the labels object. Mismatches drop the
// emission (see validateLabels).
// ===========================================================================

interface CounterSpec {
  readonly type: 'counter';
  readonly help: string;
  readonly labelNames: readonly string[];
}

interface HistogramSpec {
  readonly type: 'histogram';
  readonly help: string;
  readonly labelNames: readonly string[];
  readonly buckets: readonly number[];
}

type MetricSpec = CounterSpec | HistogramSpec;

/**
 * Complete inventory of metrics emitted across `core`, `gateway`, and
 * `worker`. The Prometheus recorder pre-registers every entry at startup
 * so they appear in the first `/metrics` scrape with zero counts (better
 * for Grafana panel rendering than panels that say "no data" until the
 * first request lands).
 *
 * See ARCHITECTURE.md §11.7 for the cardinality audit (~200 series total).
 */
export const METRIC_SCHEMA: Readonly<Record<string, MetricSpec>> = {
  // ---- Gateway counters ----
  gateway_requests_submitted_total: {
    type: 'counter',
    help: 'Successful /v1/queue/submit calls per (provider, auth_source).',
    labelNames: ['provider', 'auth_source'],
  },
  gateway_submit_failed_total: {
    type: 'counter',
    help: 'OPERATOR-ACTIONABLE /v1/queue/submit failures that happened BEFORE a request row exists — the provider rejected our key, the account is locked or out of balance, the provider is down or timed out, we were rate-limited, or the DB persist failed (orphan). These never enter the tracked lifecycle (no requests/request_events row), so they are otherwise INVISIBLE in gateway_requests_total. reason = the provider error type when available (fal error_type, pika ModelErrorCode), else AppError code | ORPHAN | UNKNOWN. Client-input 4xx (unknown model, rejected body, a provider this deployment does not serve) are deliberately NOT counted — this metric pages, and a client typo must not wake the on-call. Those still land per-project in ClickHouse request_events.',
    labelNames: ['provider', 'reason'],
  },
  gateway_result_empty_total: {
    type: 'counter',
    help: 'Requests that reached COMPLETED at fal (ran → billed) but returned no usable output on result fetch — content blocked / no media generated. The request_events row is already `completed`, so this is the ONLY signal that money was spent for no result. reason = fal error_type (content_policy_violation | no_media_generated | ...).',
    labelNames: ['provider', 'reason'],
  },
  gateway_chat_failed_total: {
    type: 'counter',
    help: 'Failed /v1/chat/completions attempts (LLM chat, e.g. Gemini). reason = provider error status when available (Gemini error.status: RESOURCE_EXHAUSTED = quota / no balance, PERMISSION_DENIED = billing / API key, INVALID_ARGUMENT, …), else AppError code | UNKNOWN. Chat is stateless (no requests row), so — like submit failures — these are otherwise only visible per-project in ClickHouse request_events. Powers gateway_chat_failure_any → Telegram.',
    labelNames: ['provider', 'reason'],
  },
  gateway_requests_total: {
    type: 'counter',
    help: 'Terminal-status request count per (provider, status, auth_source). Emitted exactly once per request via the metric-emit lock (§11.2).',
    labelNames: ['provider', 'status', 'auth_source'],
  },
  gateway_rate_limit_blocked_total: {
    type: 'counter',
    help: 'Rate-limit blocks. auth_source carries the bounded source enum.',
    labelNames: ['auth_source'],
  },
  gateway_upload_total: {
    type: 'counter',
    help: 'Image-upload outcomes per (provider, status, auth_source). status ∈ {success, fail, rejected}.',
    labelNames: ['provider', 'status', 'auth_source'],
  },
  gateway_stats_requests_total: {
    type: 'counter',
    help: 'Entry counter for GET /v1/stats/me (Stage 10).',
    labelNames: ['period', 'auth_source'],
  },
  gateway_stats_cache_hits_total: {
    type: 'counter',
    help: 'Cache hits on /v1/stats/me — paired with _misses_ for hit-ratio.',
    labelNames: ['period'],
  },
  gateway_stats_cache_misses_total: {
    type: 'counter',
    help: 'Cache misses on /v1/stats/me — explicit (vs total - hits) to simplify Grafana queries.',
    labelNames: ['period'],
  },
  gateway_stats_cache_corruption_total: {
    type: 'counter',
    help: 'Cache corruption events (Zod parse / shape mismatch) on /v1/stats/me. Non-zero usually means a deploy changed response schema without bumping cache key version.',
    labelNames: ['period'],
  },
  gateway_stats_cache_errors_total: {
    type: 'counter',
    help: 'Redis GET/SET errors on /v1/stats/me cache. Fail-open path — endpoint serves but at degraded latency.',
    labelNames: ['period', 'op'],
  },

  // ---- Gateway histograms ----
  gateway_request_duration_seconds: {
    type: 'histogram',
    help: 'Wall-clock duration of /v1/queue/* terminal transitions. Buckets sized for fal latency band (§11.7).',
    labelNames: ['provider', 'status'],
    buckets: FAL_PROVIDER_LATENCY_BUCKETS,
  },
  gateway_upload_duration_seconds: {
    type: 'histogram',
    help: 'Wall-clock duration of /v1/images/upload calls. Uses the job-duration bucket family — upload can be slow on poor-connection clients.',
    labelNames: ['provider'],
    buckets: JOB_DURATION_BUCKETS,
  },
  gateway_upload_bytes: {
    type: 'histogram',
    help: 'Byte size of accepted uploads. +Inf bucket = rejected (over 20MB cap).',
    labelNames: ['provider'],
    buckets: UPLOAD_BYTES_BUCKETS,
  },

  // ---- Core / cross-service counters ----
  pricing_unpriced_total: {
    type: 'counter',
    help: 'Lookups that hit the negative cache or missed pricing entirely. Spikes warrant CSV update.',
    labelNames: ['provider'],
  },
  pricing_cache_corruption_total: {
    type: 'counter',
    help: 'Pricing cache corruption — same semantics as gateway_stats variant.',
    labelNames: ['provider'],
  },
  provider_retry_attempt_total: {
    type: 'counter',
    help: 'fal HTTP retries attempted. operation ∈ {submit, pollStatus, fetchResult, upload, issueToken}.',
    labelNames: ['provider', 'operation'],
  },
  provider_retry_exhausted_total: {
    type: 'counter',
    help: 'fal HTTP retries that exhausted the budget. Critical alert at >0.5/s sustained (§11.5).',
    labelNames: ['provider', 'operation'],
  },
  storage_cache_corruption_total: {
    type: 'counter',
    help: 'fal storage upload-token cache corruption. reason ∈ {json_parse, schema}.',
    labelNames: ['reason'],
  },
  stats_emit_failed_total: {
    type: 'counter',
    help: 'StatsBuffer.emit() failures. reason ∈ {redis_timeout, redis_error, buffer_overflow, serialization_error}.',
    labelNames: ['reason'],
  },
  // ---- Stage 11 C6 — Redis op timeout counters ----
  // Per-service so operators can alert independently ("jwt cache
  // timeout > 5% → degraded auth" vs "general timeout"). Bounded
  // op label: {get, set, del, eval} — 4 × 4 = 16 series across all
  // four metrics, well within §11.7 budget.
  jwt_cache_timeout_total: {
    type: 'counter',
    help: 'JwtService Redis ops that exceeded their wall-clock budget. op ∈ {get, set}.',
    labelNames: ['op'],
  },
  api_key_cache_timeout_total: {
    type: 'counter',
    help: 'ApiKeyService Redis ops that exceeded their wall-clock budget. op ∈ {get, set}.',
    labelNames: ['op'],
  },
  pricing_cache_timeout_total: {
    type: 'counter',
    help: 'PricingService Redis ops that exceeded their wall-clock budget. op ∈ {get, set, del}.',
    labelNames: ['op'],
  },
  rate_limit_cache_timeout_total: {
    type: 'counter',
    help: 'RateLimitService Redis Lua script ops that exceeded their wall-clock budget. op ∈ {check, count} — split between mutating consume() and read-only readOnlyCheck() so operators diagnose "writes slow" vs "reads slow" patterns.',
    labelNames: ['op'],
  },
  // ---- Stage 11 C7 — Auth cache corruption counters ----
  // type ∈ {'json_parse', 'schema'} mirrors storage_cache_corruption_total
  // — same diagnostic split between "Redis returned non-JSON" vs
  // "Zod shape mismatch". 2 series each, 4 series total across both
  // metrics.
  jwt_cache_corruption_total: {
    type: 'counter',
    help: 'JwtService cache corruption events. type ∈ {json_parse, schema}. Non-zero after deploy usually means AuthenticatedContext shape changed without bumping cache key.',
    labelNames: ['type'],
  },
  api_key_cache_corruption_total: {
    type: 'counter',
    help: 'ApiKeyService cache corruption events. type ∈ {json_parse, schema}. Same semantics as jwt_cache_corruption_total.',
    labelNames: ['type'],
  },
  // ---- Stage 11 C8 — Stale observer (TODO #18) ----
  // Emitted by QueueService.getStatus when terminal-protection
  // no-ops because the DB is already terminal (race between route
  // and a future Stage 8 sweeper). Bounded `operation` label —
  // only 'getStatus' today; future observers join with their own
  // enum values.
  gateway_stale_observer_total: {
    type: 'counter',
    help: 'Stale-observer race detections. operation ∈ {getStatus} today; future sweeper-side observers add their own enum values.',
    labelNames: ['operation'],
  },
  stats_shutdown_flush_failed_total: {
    type: 'counter',
    help: 'Shutdown-time stats flush failures. reason ∈ {timeout}. Critical — confirmed data loss.',
    labelNames: ['reason'],
  },

  // ---- Worker counters ----
  worker_jobs_processed_total: {
    type: 'counter',
    help: 'Scheduler tick outcomes per (job_name, status). status ∈ {success, partial, skipped, fail}.',
    labelNames: ['job_name', 'status'],
  },
  worker_poll_stale_outcomes_total: {
    type: 'counter',
    help: 'poll-stale-jobs row outcomes. outcome ∈ {polled, terminated, timeout, error}. NOTE: not split by provider — a fal outage and a pika outage share this series.',
    labelNames: ['outcome'],
  },
  worker_pika_settle_outcomes_total: {
    type: 'counter',
    help: 'pika-billing-settle row outcomes. outcome ∈ {settled, deferred, abandoned, error}. `abandoned` is REAL SPEND WE FAILED TO RECORD — a Pika charge that never became durable within the retry ladder; it should alert, not sit on a dashboard.',
    labelNames: ['outcome'],
  },
  worker_pricing_sync_outcomes_total: {
    type: 'counter',
    help: 'CSV pricing import row outcomes. outcome ∈ {inserted, updated, unchanged, row_rejected}.',
    labelNames: ['outcome'],
  },
  worker_reconcile_drift_total: {
    type: 'counter',
    help: 'Billing reconciliation row drift level. level ∈ {silent, moderate, significant}.',
    labelNames: ['level'],
  },
  worker_stats_written_total: {
    type: 'counter',
    help: 'Stats events successfully written to ClickHouse.',
    labelNames: [],
  },
  worker_stats_parse_failed_total: {
    type: 'counter',
    help: "Stats events that failed Zod parsing during drain. DEL'd from the batch.",
    labelNames: [],
  },
  worker_stats_repush_total: {
    type: 'counter',
    help: 'Stats events re-pushed to the buffer after a CH INSERT failure (best-effort recovery).',
    labelNames: [],
  },
  worker_stats_data_loss_total: {
    type: 'counter',
    help: 'Stats events confirmed lost (re-push itself failed). RED alert at any rate (§11.5).',
    labelNames: [],
  },

  // ---- Worker histogram ----
  worker_jobs_duration_seconds: {
    type: 'histogram',
    help: 'Per-tick job duration. Wide bucket range covers flush-stats (sub-second) through CLI import jobs (minutes).',
    labelNames: ['job_name'],
    buckets: JOB_DURATION_BUCKETS,
  },
};

// ===========================================================================
// Recorder
// ===========================================================================

export interface PrometheusMetricsRecorderOptions {
  /**
   * Pre-existing Registry — useful when the gateway/worker shares state or
   * tests want isolated registries per recorder instance. Default: a fresh
   * `new Registry()`.
   */
  readonly registry?: Registry;
  /**
   * Whether to call `collectDefaultMetrics()` for Node.js process metrics
   * (heap, event-loop lag, file descriptors — ~13 series per process).
   * Default true. Tests usually pass false to keep snapshots clean.
   */
  readonly collectNodeDefaults?: boolean;
  /**
   * Optional logger for schema violations. When provided, the recorder
   * warns and DROPs the emission instead of throwing — production-safe
   * (a label-name typo would otherwise crash the request).
   */
  readonly logger?: Logger;
}

export interface PrometheusMetricsRecorderBundle {
  readonly recorder: MetricsRecorder;
  /**
   * The Prometheus Registry. Use `registry.metrics()` from the
   * `/metrics` route handler to produce the scrape body. The route layer
   * (C3 gateway, C4 worker) handles content-type + response shape.
   */
  readonly registry: Registry;
}

/**
 * Prometheus-backed `MetricsRecorder`. Schema-driven: all metrics from
 * `METRIC_SCHEMA` are pre-registered at construction time, so the first
 * `/metrics` scrape carries every series with zero counts.
 *
 * Drift safety:
 *   - `inc()` on a histogram-typed metric → warn + drop.
 *   - `observe()` on a counter-typed metric → warn + drop.
 *   - Unknown metric name → warn + drop (no silent registration to
 *     prevent typos from creating bogus series).
 *   - Unknown label key OR missing required label → warn + drop. The
 *     alternative (passing to prom-client) throws synchronously, which
 *     would crash the request path.
 *
 * The MetricsRecorder interface is intentionally tiny so the prom-client
 * dependency stays scoped to this file. Swapping to OpenTelemetry later
 * is a one-file change.
 */
export function createPrometheusMetricsRecorder(
  options: PrometheusMetricsRecorderOptions = {},
): PrometheusMetricsRecorderBundle {
  const registry = options.registry ?? new Registry();
  const logger = options.logger;

  if (options.collectNodeDefaults !== false) {
    collectDefaultMetrics({ register: registry });

    // prom-client's defaults expose heapUsed / heapTotal (committed), but
    // NOT V8's hard heap limit — and heapUsed/heapTotal naturally sits near
    // 100% (V8 keeps committed close to used), making a "% used" panel cry
    // wolf. Expose the real ceiling so dashboards can compute the meaningful
    // `heapUsed / heap_size_limit` (how close to OOM). Gauge with a collect
    // callback so it re-reads V8 on every scrape.
    new Gauge({
      name: 'nodejs_heap_size_limit_bytes',
      help: 'V8 heap hard limit (≈ --max-old-space-size) in bytes. Denominator for a meaningful heap-usage %, distinct from heapTotal (committed, which tracks used and is misleading).',
      registers: [registry],
      collect() {
        this.set(v8.getHeapStatistics().heap_size_limit);
      },
    });
  }

  const counters = new Map<string, Counter<string>>();
  const histograms = new Map<string, Histogram<string>>();

  for (const [name, spec] of Object.entries(METRIC_SCHEMA)) {
    if (spec.type === 'counter') {
      counters.set(
        name,
        new Counter({
          name,
          help: spec.help,
          labelNames: spec.labelNames as string[],
          registers: [registry],
        }),
      );
    } else {
      histograms.set(
        name,
        new Histogram({
          name,
          help: spec.help,
          labelNames: spec.labelNames as string[],
          buckets: spec.buckets as number[],
          registers: [registry],
        }),
      );
    }
  }

  const recorder: MetricsRecorder = {
    inc(name, labels, value = 1) {
      const counter = counters.get(name);
      if (counter === undefined) {
        if (histograms.has(name)) {
          logger?.warn(
            { metric: name },
            'metrics: inc() called on histogram-typed metric; use observe() — emission dropped',
          );
          return;
        }
        logger?.warn({ metric: name }, 'metrics: inc() on unregistered metric — emission dropped');
        return;
      }
      const spec = METRIC_SCHEMA[name];
      if (spec === undefined) {
        // Unreachable in practice — reaching here means the metric was
        // registered (counters/histograms maps built from METRIC_SCHEMA),
        // so the schema entry exists. Guard satisfies noUncheckedIndexedAccess
        // without a non-null assertion, and fails safe if the two ever drift.
        logger?.warn(
          { metric: name },
          'metrics: registered metric has no schema spec — emission dropped',
        );
        return;
      }
      const validated = validateLabels(name, labels, spec.labelNames, logger);
      if (validated === null) return;
      if (Object.keys(validated).length === 0) {
        counter.inc(value);
      } else {
        counter.inc(validated, value);
      }
    },
    observe(name, value, labels) {
      const histogram = histograms.get(name);
      if (histogram === undefined) {
        if (counters.has(name)) {
          logger?.warn(
            { metric: name },
            'metrics: observe() called on counter-typed metric; use inc() — emission dropped',
          );
          return;
        }
        logger?.warn(
          { metric: name },
          'metrics: observe() on unregistered metric — emission dropped',
        );
        return;
      }
      const spec = METRIC_SCHEMA[name];
      if (spec === undefined) {
        // Unreachable in practice — reaching here means the metric was
        // registered (counters/histograms maps built from METRIC_SCHEMA),
        // so the schema entry exists. Guard satisfies noUncheckedIndexedAccess
        // without a non-null assertion, and fails safe if the two ever drift.
        logger?.warn(
          { metric: name },
          'metrics: registered metric has no schema spec — emission dropped',
        );
        return;
      }
      const validated = validateLabels(name, labels, spec.labelNames, logger);
      if (validated === null) return;
      if (Object.keys(validated).length === 0) {
        histogram.observe(value);
      } else {
        histogram.observe(validated, value);
      }
    },
  };

  return { recorder, registry };
}

/**
 * Pre-flight label check. Returns `null` (drop emission) on:
 *   - Unknown label key (would crash prom-client at .inc/.observe).
 *   - Missing required label (would create a series with empty
 *     label value — silent pollution).
 *
 * Production-safe: a typo in a service's emit call surfaces as a log
 * warning instead of a 500 response.
 */
function validateLabels(
  metric: string,
  labels: Record<string, string> | undefined,
  allowed: readonly string[],
  logger: Logger | undefined,
): Record<string, string> | null {
  const out: Record<string, string> = {};
  const provided = labels ?? {};
  const allowedSet = new Set(allowed);

  for (const key of Object.keys(provided)) {
    if (!allowedSet.has(key)) {
      logger?.warn({ metric, key, allowed }, 'metrics: unknown label key — emission dropped');
      return null;
    }
    out[key] = provided[key] as string;
  }

  for (const key of allowed) {
    if (!(key in out)) {
      logger?.warn(
        { metric, missingKey: key, provided: Object.keys(provided) },
        'metrics: missing required label — emission dropped',
      );
      return null;
    }
  }

  return out;
}
