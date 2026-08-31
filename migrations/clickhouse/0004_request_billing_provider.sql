-- Make `request_billing` multi-provider.
--
-- The table was created fal-only, so its id and cost columns are named
-- `fal_request_id` / `fal_cost_usd`. Those names are now a MISNOMER: they
-- hold the provider's request id and the provider's exact charge for
-- whichever provider the row belongs to.
--
-- They are deliberately NOT renamed. `fal_request_id` is part of the
-- ORDER BY key (renaming a sorting-key column is not an in-place ALTER),
-- and both names are referenced by Grafana panels and the reconcile CLI.
-- A rename would be a coordinated data + dashboard + code migration that
-- buys nothing but tidiness. Read them as `provider_request_id` and
-- `provider_cost_usd`; see docs/pika-api-notes.md.
--
-- `provider` DEFAULTs to 'fal' so every pre-existing row reads back as fal
-- without a backfill — which is correct: before this migration fal was the
-- only writer. `charge_source` distinguishes a charge pulled from a
-- separate billing API from one the job envelope reported inline:
--   'fal_billing_events' — fal platform API, via BillingSyncJob
--   'pika_inline'        — the job envelope's billing.charge_micro_usd
--
-- ORDER BY stays `(project_id, fal_request_id)`. Provider request ids are
-- UUIDs unique within a provider, so a cross-provider sort-key collision
-- is not a practical concern, and altering a sorting key needs a rebuild.
-- Additive + DEFAULT. Single statement (the CH migrate runner sends one
-- query per file — no `;` splits).
ALTER TABLE request_billing
  ADD COLUMN IF NOT EXISTS provider LowCardinality(String) DEFAULT 'fal' AFTER endpoint,
  ADD COLUMN IF NOT EXISTS charge_source LowCardinality(String) DEFAULT 'fal_billing_events' AFTER provider;
