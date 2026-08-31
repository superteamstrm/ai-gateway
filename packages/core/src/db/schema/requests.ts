import { sql } from 'drizzle-orm';
import { bigint, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { projects } from './projects.js';

/**
 * Per-submission metadata that drives status polling, result fetching,
 * billing reconciliation, and Stage 8 sweepers.
 *
 * Column choices reflect ARCHITECTURE.md §5.1 + §6.2:
 *
 * - `status_url` / `response_url`: TEXT NOT NULL explicit columns, not
 *   buried in JSONB. They're touched on every poll/result call; typed
 *   access is cleaner than JSONB + per-read validation. Always stored
 *   exactly as the provider returned them — never reconstructed (fal
 *   canonicalizes app_id, see docs/fal-api-notes.md).
 * - `provider_metadata`: JSONB pocket for provider-specific extras
 *   (queue_position, logs, etc.) that don't warrant typed columns.
 *   Defaults to `{}` so the column is never NULL.
 * - `metric_emitted_at`: NULL until the first observer claims it via
 *   the atomic emit-lock (see `RequestsRepo.acquireMetricEmitLock`).
 *   Once set, neither the /v1/queue/status route nor the Stage 8
 *   sweeper will emit gateway_requests_total or
 *   gateway_request_duration_seconds for this request again.
 * - `external_id`: nullable because we accept (rare) submits where
 *   the provider call succeeds but we lose visibility — the row
 *   may exist without a known external id during recovery scenarios.
 *   On the normal path it's always populated.
 *
 * Indexes (ARCHITECTURE.md §5.1):
 * - Partial on `status` for the in-flight scan that drives
 *   `poll-stale-jobs` (Stage 8).
 * - `(project_id, created_at DESC)` for per-tenant listings.
 * - `external_id` for reconciliation lookups by provider id.
 */
export const requests = pgTable(
  'requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'restrict' }),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    externalId: text('external_id'),
    status: text('status', {
      enum: ['queued', 'in_progress', 'completed', 'failed', 'timeout'],
    }).notNull(),
    authSource: text('auth_source', { enum: ['jwt', 'api_key'] }).notNull(),
    statusUrl: text('status_url').notNull(),
    responseUrl: text('response_url').notNull(),
    providerMetadata: jsonb('provider_metadata').notNull().default(sql`'{}'::jsonb`),
    metricEmittedAt: timestamp('metric_emitted_at', { withTimezone: true }),
    /**
     * NULL until the FIRST `/v1/queue/result` fetch observes an empty /
     * blocked outcome (fal returned the job as COMPLETED + billed, but the
     * result is a 422 `no_media_generated` / `content_policy_violation`).
     * Claimed via the atomic single-writer `acquireResultOutcomeLock` so a
     * client polling `/result` repeatedly emits exactly ONE per-project
     * `request_events` failure row — distinct from `metric_emitted_at`
     * (that lock covers the terminal `completed` emit, which already fired
     * at status-poll time, before we knew the result was empty).
     */
    resultOutcomeRecordedAt: timestamp('result_outcome_recorded_at', { withTimezone: true }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    lastPolledAt: timestamp('last_polled_at', { withTimezone: true }),
    /**
     * NULL until the billing-sync job (TODO #40) resolves this request's
     * fal billing — either wrote its exact cost to ClickHouse
     * `request_billing` (matched a billing-event by `external_id`) OR
     * gave up after the abandon window (no fal billing data). NULL =
     * still pending → the sync job re-checks it on the next tick.
     */
    billedSyncedAt: timestamp('billed_synced_at', { withTimezone: true }),
    /**
     * Authoritative charge reported INLINE by the provider on the terminal
     * poll, in micro-USD (1_000_000 = $1). Pika returns this on
     * `GET /v1/media/jobs/{id}`; fal does not (its exact cost is fetched
     * separately by billing-sync from the fal platform API), so this stays
     * NULL for every fal row.
     *
     * `0` is a REAL value, not "missing" — a failed job collects nothing
     * and a completed job reads 0 when billing was disabled or the quote
     * was $0. Readers must branch on `provider_billing_state`, never on
     * `provider_charge_micro_usd IS NULL` alone.
     *
     * bigint: the ledger unit is micro-USD, so a $2,000 job is 2e9 — past
     * int4. Drizzle `mode: 'number'` is safe here (Number.MAX_SAFE_INTEGER
     * is ~9e15 micro-USD ≈ $9bn per single job).
     */
    providerChargeMicroUsd: bigint('provider_charge_micro_usd', { mode: 'number' }),
    /**
     * Provider's own settle state for the charge above:
     * `settled` (durable, final) | `pending` (terminal but not durable
     * yet) | `unavailable` (the provider's billing read failed — says
     * nothing about the charge). NULL for providers that report no
     * inline charge at all.
     */
    providerBillingState: text('provider_billing_state', {
      enum: ['settled', 'pending', 'unavailable'],
    }),
    /**
     * How many times the settle job has re-read this row's charge. A
     * plain `billed_synced_at IS NULL` boolean cannot express a retry
     * ladder, and `pending` / `unavailable` explicitly ask for one at
     * different cadences.
     */
    billingAttempts: integer('billing_attempts').notNull().default(0),
    /**
     * Earliest time the settle job may re-read this row's charge. NULL
     * means "no deferred read owed" — either already settled, or this
     * provider reports no inline charge.
     */
    billingNextAttemptAt: timestamp('billing_next_attempt_at', { withTimezone: true }),
  },
  (table) => [
    index('idx_requests_status')
      .on(table.status)
      .where(sql`${table.status} IN ('queued', 'in_progress')`),
    index('idx_requests_project').on(table.projectId, sql`${table.createdAt} DESC`),
    index('idx_requests_external_id').on(table.externalId),
    // Drives the billing-sync scan: terminal rows not yet billing-resolved,
    // ordered by completion so the oldest pending requests sync first.
    index('idx_requests_billing_pending')
      .on(table.completedAt)
      .where(
        sql`${table.billedSyncedAt} IS NULL AND ${table.status} IN ('completed', 'failed', 'timeout')`,
      ),
    // Drives the inline-charge settle sweep: rows owing a deferred
    // billing re-read, oldest due first.
    index('idx_requests_billing_next_attempt')
      .on(table.billingNextAttemptAt)
      .where(sql`${table.billingNextAttemptAt} IS NOT NULL`),
  ],
);

export type RequestRow = typeof requests.$inferSelect;
export type NewRequestRow = typeof requests.$inferInsert;
