-- Add our internal request id (requests.id) to request_events alongside
-- fal_request_id. This is the id /v1/queue/submit returns to the client and
-- that the client polls status/result with — so analytics/history can be
-- searched by the SAME id the client holds, not only fal's external id.
-- Additive + nullable-by-default: legacy rows keep '' (empty) for this column.
ALTER TABLE request_events ADD COLUMN IF NOT EXISTS request_id String DEFAULT '' AFTER fal_request_id;
