-- Add LLM chat token counts to request_events. Image jobs (fal) leave these
-- 0; chat requests (/v1/chat/completions) stamp the prompt/completion token
-- counts from the provider response usage block, which is also what drives
-- the two-rate token cost in cost_usd. Lets Grafana show tokens-in/out and
-- $/1M-tokens per project alongside the existing image/second metrics.
-- Additive + DEFAULT 0: legacy rows and non-chat rows read as 0. Single
-- statement (the CH migrate runner sends one query per file — no `;` splits).
ALTER TABLE request_events
  ADD COLUMN IF NOT EXISTS input_tokens UInt32 DEFAULT 0 AFTER num_images_output,
  ADD COLUMN IF NOT EXISTS output_tokens UInt32 DEFAULT 0 AFTER input_tokens;
