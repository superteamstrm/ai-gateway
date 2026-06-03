-- Exact fal-billed cost per request, pulled from fal's billing-events
-- platform API (TODO #40). Distinct from `request_events.cost_usd`,
-- which is OUR estimate; this is fal's own per-request number.
--
-- ReplacingMergeTree(synced_at) dedups by the sort key keeping the
-- latest sync, so a re-sync of the same request (crash between write
-- and the Postgres `billed_synced_at` mark) overwrites rather than
-- double-counts. Query with FINAL or argMax(..., synced_at) for exact
-- per-project sums until parts merge.
--
-- `fal_request_id` = our `requests.external_id` = fal's billing-event
-- `request_id` — the join key back to a project.
CREATE TABLE IF NOT EXISTS request_billing (
  fal_request_id   String,
  project_id       String,
  project_name     String,
  endpoint         String,
  fal_cost_usd     Decimal(18, 9),
  output_units     Nullable(Float64),
  unit_price       Nullable(Float64),
  percent_discount Nullable(Float64),
  billed_ts        DateTime64(3),
  synced_at        DateTime64(3) DEFAULT now64(3)
)
ENGINE = ReplacingMergeTree(synced_at)
PARTITION BY toYYYYMM(billed_ts)
ORDER BY (project_id, fal_request_id);
