CREATE TABLE IF NOT EXISTS request_events (
  ts                  DateTime64(3) DEFAULT now64(3),
  project_id          String,
  project_name        String,
  provider            LowCardinality(String),
  model               String,
  endpoint            LowCardinality(String),
  status              LowCardinality(String),
  http_status         UInt16,
  latency_ms          UInt32,
  request_bytes       UInt32,
  response_bytes      UInt32,
  num_images_input    UInt16 DEFAULT 0,
  num_images_output   UInt16 DEFAULT 0,
  cost_usd            Nullable(Decimal(12, 6)),
  cost_unit           LowCardinality(String),
  is_unpriced         UInt8,
  auth_source         LowCardinality(String),
  fal_request_id      String,
  error_code          LowCardinality(String) DEFAULT '',
  error_message       String DEFAULT ''
)
ENGINE = MergeTree
PARTITION BY toYYYYMM(ts)
ORDER BY (project_id, ts);
