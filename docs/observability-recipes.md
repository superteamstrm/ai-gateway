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

### Stats endpoint (Stage 10 — `/v1/stats/me`)

Per-project sliding-window usage summary. The endpoint is cached
in Redis for 60 s per `(project_id, period)`; the recipes below
separate "how many requests" from "what fraction hit the cache"
from "what's the load on ClickHouse".

Available counters:

```
gateway_stats_requests_total{period, auth_source}    # one per request
gateway_stats_cache_hits_total{period}               # one per cache hit
gateway_stats_cache_misses_total{period}             # one per cache miss
gateway_stats_cache_corruption_total{period}         # one per corrupt cache row
gateway_stats_cache_errors_total{period, op}         # op ∈ {get, set}
```

Cardinality budget: 3 periods × 2 auth_sources = 6 series on the
entry counter; 3 series per cache counter. Total <30 across all
stats metrics — trivial for Prometheus.

#### Request rate per period

```promql
sum by (period) (rate(gateway_stats_requests_total[5m]))
```

Expected steady state: a small number, dominated by dashboard
polling. A spike to >10 RPS suggests automation hammering the
endpoint — check if a client is polling faster than the 60 s
cache TTL.

#### Cache hit ratio (load-bearing operator signal)

```promql
sum(rate(gateway_stats_cache_hits_total[5m]))
  / sum(rate(gateway_stats_requests_total[5m]))
```

Threshold interpretation:

  - **> 0.7** — healthy. Operators are hitting the cache as
    intended; ClickHouse is mostly idle on the stats path.
  - **0.3–0.7** — typical right after a deploy (cache empty) or
    during low-traffic windows where requests are spread out
    enough that the cache repeatedly expires between calls.
  - **< 0.3** — investigate. Either the cache is being DEL'd
    unusually often (operators repeatedly forcing refresh per
    runbook §"Why stats may seem outdated"), OR there's a client
    hitting the endpoint with a window narrower than 60 s.

Sanity check identity:

```promql
# Should equal gateway_stats_requests_total within a small skew
# (Redis error path counts as a miss but doesn't fire the request
# counter twice — both counters are emitted once per request).
gateway_stats_cache_hits_total + gateway_stats_cache_misses_total
```

#### Auth-source mix

```promql
sum by (auth_source) (rate(gateway_stats_requests_total[5m]))
```

Surfaces which authentication path is consuming the endpoint —
useful for capacity / abuse triage. Mobile JWT-heavy traffic is
expected today; a sudden jump in `auth_source="api_key"` may mean
a backend integration is polling stats.

#### Redis cache health

```promql
# Cache errors per minute — should be zero in steady state.
sum by (op) (rate(gateway_stats_cache_errors_total[5m]))

# Cache corruption — should also be zero. A non-zero rate after
# a deploy is the classic signature of a response-schema change
# without bumping the cache key version.
sum by (period) (rate(gateway_stats_cache_corruption_total[5m]))
```

#### ClickHouse pressure attributable to stats

```promql
# Misses are the only stats-endpoint requests that hit CH. Use
# this as a stand-in for ClickHouse load until the Stage 11
# clickhouse_query_duration_seconds histogram lands.
sum by (period) (rate(gateway_stats_cache_misses_total[5m]))
```

`30d` misses are the most expensive (cross-partition scan). A
shift in the mix toward `30d` correlates with bigger CH cost
per call.

#### Suggested alerts

- `rate(gateway_stats_cache_errors_total[5m]) > 0.01` per second
  → Redis is failing GET/SET sometimes; the endpoint is serving
  but at degraded latency (every miss now hits CH).
- `rate(gateway_stats_cache_corruption_total[5m]) > 0` for more
  than 5 minutes after a deploy → schema drift between code
  and cached payloads; investigate `StatsResponseSchema` vs.
  prior version.
- Hit ratio falling below 0.3 sustained over 1 hour → either
  client polling too aggressively or the cache is broken;
  page if hit ratio is < 0.1.

#### Future: p95 latency

Stage 11 adds the cross-route
`gateway_request_duration_seconds_bucket{route, method}`
histogram. Once that lands:

```promql
histogram_quantile(0.95,
  sum by (le) (
    rate(gateway_request_duration_seconds_bucket{
      route="/v1/stats/me", method="GET"
    }[5m])
  )
)
```

SLO target per §6.6: < 500 ms p99 once dashboards are wired up.

### Per-project usage & spend (operator — ClickHouse, not Prometheus)

`/v1/stats/me` (above) is **self-service** — each project reads its own
numbers with its own key. The **operator** cross-project view ("which
project made how many requests and spent how much") is NOT in
Prometheus: `project_id` is deliberately kept out of metric labels
(cardinality, §11.7), so it lives only in ClickHouse `request_events`.

> `cost_usd` is OUR estimate from the `pricing` table (operator CSV
> import), stamped per request — fal returns no per-request cost. Rows
> are `is_unpriced=1` / `cost_usd=NULL` until pricing is loaded
> (`pnpm sync:pricing-from-csv`). fal's real invoice is reconciled
> GLOBALLY via `pnpm reconcile:enter-manual`, not per project.

#### Operator query (clickhouse-client)

```bash
docker exec -it ai-gateway-clickhouse clickhouse-client \
  --user gateway --password gateway -d gateway --query "
SELECT any(project_name) AS project, project_id,
       count()                      AS requests,
       countIf(status='completed')  AS completed,
       countIf(status='failed')     AS failed,
       countIf(status='timeout')    AS timeout,
       sum(cost_usd)                AS spend_usd,
       countIf(is_unpriced=1)       AS unpriced
FROM request_events
WHERE ts >= now() - INTERVAL 30 DAY
GROUP BY project_id
ORDER BY spend_usd DESC NULLS LAST
FORMAT PrettyCompact"
```

#### Grafana dashboard

`ops/grafana/dashboards/projects-usage.json` ("Projects — usage &
spend") renders the same data as a per-project table + over-time
charts. It uses a **ClickHouse datasource**
(`ops/grafana/provisioning/datasources/clickhouse.yaml`, uid
`ai-gateway-ch`) — distinct from the Prometheus datasource the other
five boards use — via the `grafana-clickhouse-datasource` plugin
(installed through `GF_INSTALL_PLUGINS` on the grafana service). Bring
it up with `--profile observability`; the window is the dashboard time
picker. (Prod: swap the hardcoded dev creds in the datasource yaml for
env interpolation — see its header.)

### Billing pricing (Stage 9 — CSV import + manual reconciliation)

Operator-facing financial-ops board. Recipes split into three
families: CSV import outcomes (one-shot CLI events), pricing
lookups (request hot-path), and reconciliation drift (monthly
operator cadence).

Available counters:

```
worker_pricing_sync_outcomes_total{outcome}   # CSV row outcomes
worker_reconcile_drift_total{level}           # drift level per row
pricing_unpriced_total{provider}              # lookup misses
pricing_cache_corruption_total{provider}      # cache health
```

#### CSV import outcomes per row

```promql
sum by (outcome) (rate(worker_pricing_sync_outcomes_total[1h]))
```

Steady state: 0 — the CLI is operator-triggered, not periodic.
Whenever the operator runs `pnpm sync:pricing-from-csv`, this
spikes briefly then returns to baseline. Use as the "did the
import actually do something" signal in the deploy dashboard
annotation row.

Per-outcome breakdowns for the last CLI run:

```promql
# Inserted (new model added).
increase(worker_pricing_sync_outcomes_total{outcome="inserted"}[24h])

# Updated (existing price overridden — investigate operator
# annotation before approving).
increase(worker_pricing_sync_outcomes_total{outcome="updated"}[24h])

# Unchanged (no-op rows — CSV had the same price as DB).
increase(worker_pricing_sync_outcomes_total{outcome="unchanged"}[24h])

# Rejected (operator typo / malformed row). Alert candidate.
increase(worker_pricing_sync_outcomes_total{outcome="row_rejected"}[24h])
```

#### Drift trend per level (30-day window)

```promql
sum by (level) (increase(worker_reconcile_drift_total[30d]))
```

`level ∈ {silent, moderate, significant}`. Interpretation:

  - **silent**: drift within tolerance (<1%). Background hum;
    high count means our cost estimate tracks fal's invoice
    closely.
  - **moderate**: 1–5% drift. Investigate per-row before next
    reconciliation cycle.
  - **significant**: >5% drift. Operator MUST investigate
    before approving the next monthly close. Alert wired in
    `gateway.yaml` Stage 11 C14 rules.

Daily aggregation (one row per day):

```promql
sum by (level) (rate(worker_reconcile_drift_total[1d]))
```

Whenever the operator re-runs `reconcile-from-manual-entry` for
a corrected fal invoice, the corresponding row's `level` may
move (e.g. `significant` → `moderate`). The counter doesn't
DECREASE — operators see the SHIFT via the annotation row, not
this metric. See operator-runbook.md §"Billing reconciliation"
for the audit-history pattern.

#### Operator re-run annotations (Grafana annotation query)

Grafana annotation source: Prometheus
`worker_pricing_sync_outcomes_total OR worker_reconcile_drift_total`
with **increase > 0** condition over the panel time range. This
puts vertical lines on every dashboard panel whenever the
operator ran a CLI job, giving immediate visual context for
"why did this metric jump on 2026-02-15".

Setup steps in Grafana:

  1. Dashboard settings → Annotations → New.
  2. Data source: Prometheus.
  3. Query: `increase(worker_pricing_sync_outcomes_total[$__interval]) > 0`.
  4. Title: `outcome` label.
  5. Repeat with `worker_reconcile_drift_total` and title `level`.

Annotations stay scoped to the panel time window — no `for: 30d`
overhead.

#### Pricing lookup health (request hot-path)

```promql
# Unpriced rate per provider — should be ~0 in steady state.
sum by (provider) (rate(pricing_unpriced_total[5m]))

# Cache corruption — should also be ~0; spikes after a deploy
# usually mean PriceEntry schema changed without bumping the
# cache key.
sum by (provider) (rate(pricing_cache_corruption_total[5m]))
```

#### Suggested alerts (cross-reference C14)

- `increase(pricing_unpriced_total[1h]) > 0` for 1h → Slack
  warning (model missing from CSV).
- `increase(worker_reconcile_drift_total{level="significant"}[1d]) > 0`
  for 1d → Slack + email to operator (drift demands attention).
- `increase(worker_pricing_sync_outcomes_total{outcome="row_rejected"}[1h]) > 0`
  → Slack (operator typo in the latest CSV upload).
- `rate(pricing_cache_corruption_total[5m]) > 0` for 5m
  post-deploy → Slack (likely schema drift between code and
  cached payloads).

Full alert expressions live in `ops/prometheus/rules/*.yaml`
(C14). PromQL recipes here stay copy-pasteable for ad-hoc
exploration in the Prometheus UI.

### Stage 8 — Worker

To be added with the first jobs (`flush-stats`, `poll-stale-jobs`,
TODO #15 orphan detection).
