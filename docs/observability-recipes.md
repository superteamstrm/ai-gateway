# Observability recipes

PromQL / Grafana recipes for the metrics we emit. Updated as new
metrics ship; sourced from the per-stage closure summaries. The
Stage 11 dashboard build consumes this file directly.

Cardinality reminder: every label combination is its own time
series. Recipes here use only labels that pass the "bounded enum"
check from `MetricsRecorder` JSDoc (`provider`, `status`,
`auth_source`, `reason`, `unit`, `type`).

---

## Queue endpoints (Stage 5)

Metrics in play:

| Metric | Type | Labels |
|---|---|---|
| `gateway_requests_submitted_total` | counter | `provider`, `auth_source` |
| `gateway_requests_total` | counter | `provider`, `status` (terminal), `auth_source` |
| `gateway_request_duration_seconds` | histogram | `provider`, `status` (terminal) |

### Submission rate per provider

```promql
sum by (provider) (rate(gateway_requests_submitted_total[5m]))
```

### Completion rate per provider

```promql
sum by (provider) (rate(gateway_requests_total[5m]))
```

### Submit-vs-complete divergence (in-flight indicator)

If the gauge climbs sustainably > 0, requests are stalling
upstream or the Stage 8 sweeper is asleep:

```promql
  sum(increase(gateway_requests_submitted_total[5m]))
- sum(increase(gateway_requests_total[5m]))
```

### Auth-source mix (capacity planning)

Splits requests by mobile (`jwt`) vs backend (`api_key`):

```promql
sum by (auth_source) (rate(gateway_requests_submitted_total[1h]))
```

### Failure rate per status

`status` on `gateway_requests_total` is the terminal subset; this
shows the share of completed-vs-failed-vs-timed-out:

```promql
sum by (status) (rate(gateway_requests_total[5m]))
```

### p50 / p95 / p99 latency

End-to-end wall-time as seen by clients (submit → terminal):

```promql
histogram_quantile(0.50, sum by (le, provider) (rate(gateway_request_duration_seconds_bucket[5m])))
histogram_quantile(0.95, sum by (le, provider) (rate(gateway_request_duration_seconds_bucket[5m])))
histogram_quantile(0.99, sum by (le, provider) (rate(gateway_request_duration_seconds_bucket[5m])))
```

### Alert hooks

Suggested starting thresholds (tune from baseline once Stage 13
pilot data is in):

- `submit_rate > 0 AND complete_rate == 0` over 10m → fal pipeline
  stuck or our /status route broken.
- `histogram_quantile(0.95, ...) > 30s` over 5m → fal latency
  regressed or queue depth blew out.
- `rate(gateway_requests_total{status="failed"}[5m]) /
   rate(gateway_requests_total[5m]) > 0.05` → 5% failure ratio.

---

## Provider HTTP (Stage 4)

| Metric | Type | Labels |
|---|---|---|
| `provider_retry_attempt_total` | counter | `provider`, `operation` |
| `provider_retry_exhausted_total` | counter | `provider`, `operation` |

### Retry hot-spot detection

Operations consuming the most retry budget. Spike often precedes
provider 5xx alerts by a minute:

```promql
topk(5, sum by (provider, operation) (rate(provider_retry_attempt_total[5m])))
```

### Exhausted ratio (alert candidate)

Once an exhaustion happens, the request fails — direct user impact:

```promql
sum by (provider) (rate(provider_retry_exhausted_total[5m]))
  / clamp_min(sum by (provider) (rate(provider_retry_attempt_total[5m])), 1)
```

---

## Stats pipeline (Stage 3)

| Metric | Type | Labels |
|---|---|---|
| `pricing_unpriced_total` | counter | `provider` |
| `stats_emit_failed_total` | counter | `reason` |
| `worker_stats_repush_total` | counter | — |
| `worker_stats_data_loss_total` | counter | — |
| `stats_shutdown_flush_failed_total` | counter | `reason` |

### Unpriced models (action signal)

Non-zero means a new fal model arrived without a pricing entry —
billing is currently undercounting that model:

```promql
sum by (provider) (increase(pricing_unpriced_total[1d]))
```

### Stats emit failure breakdown

`reason` is bounded: `redis_timeout`, `redis_error`,
`buffer_overflow`, `serialization_error`. Each maps to a different
operator runbook:

```promql
sum by (reason) (rate(stats_emit_failed_total[5m]))
```

### Data loss alert

`worker_stats_data_loss_total` ticks only when the writer
re-pushes failed and we drop the event. Should always be zero:

```promql
sum(increase(worker_stats_data_loss_total[1h])) > 0
```

---

## Future metrics

Empty sections — populated when their stages ship.

### Image upload (Stage 6)

Metrics in play:

| Metric | Type | Labels |
|---|---|---|
| `gateway_upload_total` | counter | `provider`, `status` (`success`\|`fail`\|`rejected`), `auth_source` |
| `gateway_upload_bytes` | histogram | `provider` |
| `gateway_upload_duration_seconds` | histogram | `provider` |

`status` discipline:
- `success`  — fal returned the access_url; we forwarded it to the client.
- `rejected` — we refused before forwarding (multipart limit, MIME validation, no file part). Operator reason in the structured log payload, NOT in the metric label.
- `fail`     — we forwarded but fal failed (auth, 5xx, timeout, network).

Histograms only emit on `success` — bytes/duration on rejections would skew p95 with sub-millisecond datapoints (we never hit the network).

#### Upload throughput per provider

```promql
sum by (provider) (rate(gateway_upload_total{status="success"}[5m]))
```

#### Reject ratio

If this climbs sustainably, client-side validation or our allowlist is misaligned:

```promql
  sum(rate(gateway_upload_total{status="rejected"}[5m]))
/ clamp_min(sum(rate(gateway_upload_total[5m])), 1)
```

#### Upload failure ratio (fal-side problems)

```promql
  sum(rate(gateway_upload_total{status="fail"}[5m]))
/ clamp_min(sum(rate(gateway_upload_total{status=~"success|fail"}[5m])), 1)
```

#### Upload size distribution

```promql
histogram_quantile(0.50, sum by (le) (rate(gateway_upload_bytes_bucket[5m])))
histogram_quantile(0.95, sum by (le) (rate(gateway_upload_bytes_bucket[5m])))
```

#### Upload latency distribution

```promql
histogram_quantile(0.95, sum by (le) (rate(gateway_upload_duration_seconds_bucket[5m])))
```

#### Suggested alerts

- `rate(gateway_upload_total{status="fail"}[5m]) > 0.5` over 5m → fal storage degraded.
- `reject_ratio > 0.20` over 10m → client integration problem OR an attacker spraying invalid bytes.

### Rate limiting (Stage 7)

Metric in play:

| Metric | Type | Labels |
|---|---|---|
| `gateway_rate_limit_blocked_total` | counter | `auth_source` |

Cardinality discipline: `project_id` deliberately NOT a label — would
explode the time-series count with one entry per tenant. Project
context lives in the structured log
(`event: 'rate_limit_blocked'`) instead.

#### Block rate per auth source

```promql
sum by (auth_source) (rate(gateway_rate_limit_blocked_total[5m]))
```

#### Block ratio (vs all incoming submissions)

```promql
  sum(rate(gateway_rate_limit_blocked_total[5m]))
/ clamp_min(sum(rate(gateway_requests_submitted_total[5m])), 1)
```

If sustained > 0.05 (5%), either rate_limit_rpm is too low for
the active tenant base, or a runaway client is hammering. Cross-
reference with the `rate_limit_blocked` structured logs to identify
the project via `projectId` field — operators get the answer from
logs because the metric label set stays cardinality-safe.

#### Top-N blocked auth sources (one-off triage)

If both jwt and api_key are blocking, mobile clients and backend
clients are both saturating their quota — likely a misconfigured
default. If only api_key blocks, a backend integration is over-
polling.

#### Suggested alerts

- `rate(gateway_rate_limit_blocked_total[5m]) > 1` per second
  over 5 min → sustained pressure, investigate.
- Block ratio > 5% over 10 min → quota tuning needed OR runaway
  client.

### Stage 8 — Worker

To be added with the first jobs (`flush-stats`, `poll-stale-jobs`,
TODO #15 orphan detection).
