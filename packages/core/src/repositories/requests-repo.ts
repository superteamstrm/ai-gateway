import {
  type ProjectId,
  ProviderError,
  type RequestId,
  toProjectId,
  toRequestId,
} from '@ai-gateway/shared';
import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, or, sql } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import type * as schema from '../db/schema/index.js';
import { projects } from '../db/schema/projects.js';
import { type NewRequestRow, type RequestRow, requests } from '../db/schema/requests.js';
import type { QueueProviderLabel } from '../providers/registry.js';

/**
 * Repo insert input — narrows Drizzle's `NewRequestRow.projectId` (raw
 * string) to `ProjectId` (branded). Drizzle accepts branded strings
 * transparently; the brand only constrains callers — passing a raw
 * UUID is a compile error, forcing callers to go through `toProjectId`
 * (or pull from a typed source like `request.authContext.project.id`).
 */
export type RequestInsertInput = Omit<NewRequestRow, 'projectId'> & {
  readonly projectId: ProjectId;
};

export type RequestsRepoDbClient = DbClient<typeof schema>;

/** Terminal statuses — match the schema enum's tail. */
export type TerminalStatus = 'completed' | 'failed' | 'timeout';
export type InFlightStatus = 'queued' | 'in_progress';
export type RequestStatus = InFlightStatus | TerminalStatus;

export interface UpdateStatusInput {
  readonly id: RequestId;
  readonly status: RequestStatus;
  /**
   * Must be supplied when `status` is terminal. `completed_at` reads
   * are stable in §5.1 and downstream billing/analytics rely on it
   * being set in the same UPDATE that flips status.
   */
  readonly completedAt?: Date;
  /** Stamped on every poll, terminal or not. */
  readonly lastPolledAt: Date;
}

/**
 * Projection returned by `findStaleInFlight` for the Stage 8 sweeper.
 *
 * Includes a JOIN onto `projects` for `projectFalApiKey` so the sweeper
 * can resolve the per-project key override without an N+1 fetch loop
 * (one batch SELECT per tick instead of `limit + 1` queries).
 *
 * Columns excluded vs `RequestRow`:
 *
 * - `response_url`, `provider_metadata`, `metric_emitted_at` — sweeper
 *   doesn't read them on the per-row branch; `acquireMetricEmitLock`
 *   queries `metric_emitted_at` itself, and `response_url` is only used
 *   when fetching results (sweeper polls status, not result).
 * - `model`, `project_name`, `external_id` ARE included (TODO #50):
 *   the sweeper emits a per-project `request_events` row on terminal
 *   transitions (same analytics producer as the route), and these
 *   fields populate it. `response_url` / `provider_metadata` stay
 *   excluded (sweeper polls status, not result; the emit-lock queries
 *   `metric_emitted_at` itself).
 */
export interface StaleRequest {
  readonly id: RequestId;
  readonly projectId: ProjectId;
  /** `projects.name` — denormalized into the analytics `RequestEvent`. */
  readonly projectName: string;
  /** `projects.fal_api_key`. NULL → caller falls back to env default. */
  readonly projectFalApiKey: string | null;
  readonly provider: string;
  readonly model: string;
  /** `requests.external_id` (provider request id); NULL if never assigned. */
  readonly externalId: string | null;
  /** Original status URL from the provider — passed verbatim back to it. */
  readonly statusUrl: string;
  readonly authSource: 'jwt' | 'api_key';
  readonly createdAt: Date;
  /** NULL if the row has never been polled (fresh submit). */
  readonly lastPolledAt: Date | null;
}

export interface FindStaleInFlightInput {
  /**
   * Upper bound on `created_at`. Rows newer than this are excluded
   * — the route's sync-poll path is expected to handle them, and the
   * sweeper deliberately stays out of the hot window to keep
   * Stage 5 cache benefits intact (§10.4 "primary path остаётся
   * route'ом").
   */
  readonly createdBefore: Date;
  /**
   * Upper bound on `last_polled_at`. Rows that were polled more
   * recently than this are excluded — keeps the sweeper from
   * hammering fal with repeats inside its own re-poll window.
   * `NULL` `last_polled_at` always passes (never-polled rows are
   * always eligible).
   */
  readonly lastPolledBefore: Date;
  /**
   * Hard cap per tick. Per ARCHITECTURE.md §10.4: bumping this
   * requires investigating root cause first — a backlog of 50+ stale
   * requests usually means something else broke. Default callers
   * should pass 50.
   */
  readonly limit: number;
}

/**
 * Projection for the billing-sync job (TODO #40): a terminal request
 * whose fal billing hasn't been resolved yet. `externalId` is non-null
 * (the query filters it) — it's the fal `request_id` the billing-events
 * API is queried with.
 */
export interface UnbilledRequest {
  readonly id: RequestId;
  readonly externalId: string;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly model: string;
  readonly completedAt: Date;
  /** `projects.fal_admin_key`. NULL → billing-sync falls back to the env
   * FAL_ADMIN_API_KEY. Account-scoped, so it pairs with `fal_api_key`. */
  readonly falAdminKey: string | null;
}

export interface FindUnbilledTerminalInput {
  /** Only requests completed before this (the billing-lag buffer). */
  readonly completedBefore: Date;
  readonly limit: number;
  /**
   * Which provider's rows to return. REQUIRED, and deliberately not
   * defaulted: billing back-ends are per-provider and mutually
   * unintelligible. Without this filter fal's billing-sync would hand
   * Pika job ids to fal's billing-events API, get nothing back, and
   * leave those rows pending until the abandon window silently wrote
   * them off as unbilled — losing real spend from reconciliation.
   */
  readonly provider: QueueProviderLabel;
}

/**
 * Projection for the inline-charge settle sweep: a terminal request whose
 * provider reports its charge on the job itself, and whose charge is not
 * durable yet (`pending` / `unavailable`) or was never read.
 */
export interface PendingChargeRequest {
  readonly id: RequestId;
  readonly externalId: string;
  readonly projectId: ProjectId;
  readonly projectName: string;
  readonly model: string;
  readonly provider: string;
  readonly statusUrl: string;
  readonly completedAt: Date;
  readonly billingAttempts: number;
  readonly billingState: 'settled' | 'pending' | 'unavailable' | null;
  /**
   * Charge already captured inline on the terminal poll, in micro-USD.
   * Non-null with `billingState === 'settled'` means the amount is final
   * and the settle job can write it straight to ClickHouse WITHOUT
   * re-polling the provider — the common case.
   */
  readonly chargeMicroUsd: number | null;
}

export interface FindPendingProviderChargesInput {
  readonly provider: QueueProviderLabel;
  /** Only rows whose deferred re-read is due at or before this instant. */
  readonly dueBefore: Date;
  readonly limit: number;
}

export interface RecordProviderChargeInput {
  readonly id: RequestId;
  readonly state: 'settled' | 'pending' | 'unavailable';
  /** Present only for `settled`. `0` is a real charge, not "missing". */
  readonly microUsd?: number;
  /**
   * When the settle job may re-read. NULL for `settled` (nothing owed).
   */
  readonly nextAttemptAt: Date | null;
  /** True to bump `billing_attempts` — set by the settle job, not the route. */
  readonly incrementAttempts?: boolean;
}

export interface RequestsRepo {
  /** Inserts a new request and returns the persisted row. */
  insert(values: RequestInsertInput): Promise<RequestRow>;

  /**
   * Tenant-scoped lookup. Returns `null` for "row doesn't exist" OR
   * "row exists but belongs to another project" — single response
   * for both cases avoids leaking existence (ARCHITECTURE.md §6.3
   * design point #2 from D1).
   */
  findById(id: RequestId, projectId: ProjectId): Promise<RequestRow | null>;

  /**
   * Updates status + last_polled_at (+ completed_at if terminal) in one
   * statement.
   *
   * Terminal-status protection: the UPDATE only fires when the current
   * row status is still in-flight (`'queued' | 'in_progress'`). A row
   * that has already reached a terminal status is immutable from this
   * call — without this guard, two observers polling fal concurrently
   * (route + Stage 8 sweeper) could each see a different terminal
   * outcome and the last writer would clobber the first, losing the
   * billing signal and corrupting the historical record.
   *
   * The metric-emit-lock (acquireMetricEmitLock) is the OTHER half of
   * this contract: status protection prevents data corruption,
   * emit-lock prevents double-counted metrics. They're independent
   * primitives — terminal protection works at the row state level,
   * emit-lock works at the side-effect level.
   *
   * Returns `true` when the UPDATE matched (row was in-flight),
   * `false` when terminal protection silently no-op'd the call —
   * QueueService logs the false case as a stale-observer warning
   * so operators can spot livelock between the route and the
   * Stage 8 sweeper.
   */
  updateStatusAndPolled(input: UpdateStatusInput): Promise<boolean>;

  /**
   * Scans for in-flight requests that the Stage 8 sweeper should
   * re-poll. See `FindStaleInFlightInput` for the filter contract
   * and ARCHITECTURE.md §10.4 for the row-selection SQL.
   *
   * Includes a JOIN onto `projects` for the per-project `fal_api_key`
   * override so the sweeper can resolve credentials without an N+1
   * follow-up. JOIN type is INNER because every request has a
   * required project FK; orphan rows are impossible (FK is RESTRICT
   * on project delete).
   *
   * Ordered by `created_at ASC` to prioritize the oldest stale
   * requests — under burst, the most-stuck rows get attention first.
   *
   * **Hard cap on `limit`** (ARCHITECTURE.md §10.4): if you find
   * yourself bumping this beyond 50, investigate WHY there are
   * suddenly so many stale rows before tuning the cap. See TODO #28
   * for the composite-index migration that becomes load-bearing
   * once the working set exceeds ~100k in-flight rows.
   */
  findStaleInFlight(input: FindStaleInFlightInput): Promise<StaleRequest[]>;

  /**
   * Atomic single-writer lock for terminal-event metric emission.
   *
   *   UPDATE requests SET metric_emitted_at = NOW()
   *     WHERE id = $1 AND metric_emitted_at IS NULL RETURNING id;
   *
   * Returns `true` if THIS caller won the race and should emit
   * `gateway_requests_total` + `gateway_request_duration_seconds`.
   * Returns `false` if another observer already claimed the lock
   * (call is a no-op for metrics). The same call is used by both
   * the /v1/queue/status route and the Stage 8 sweeper —
   * documented in ARCHITECTURE.md §11.2.
   */
  acquireMetricEmitLock(id: RequestId): Promise<boolean>;

  /**
   * Atomic single-writer lock for the empty-result analytics row.
   *
   *   UPDATE requests SET result_outcome_recorded_at = NOW()
   *     WHERE id = $1 AND result_outcome_recorded_at IS NULL RETURNING id;
   *
   * Returns `true` if THIS caller won and should emit the per-project
   * `request_events` failure row for an empty / blocked `/v1/queue/result`
   * outcome (`no_media_generated` / `content_policy_violation`). Returns
   * `false` on every subsequent `/result` fetch for the same request, so a
   * client polling repeatedly produces exactly ONE history row. Independent
   * of `acquireMetricEmitLock` — that lock guards the terminal `completed`
   * emit (already fired at status-poll time); this one guards the
   * later-discovered empty-result emit.
   */
  acquireResultOutcomeLock(id: RequestId): Promise<boolean>;

  /**
   * Terminal requests with a fal `external_id` whose billing isn't
   * resolved yet (`billed_synced_at IS NULL`), completed before
   * `completedBefore` (lag buffer), oldest first. Drives the billing-sync
   * job (TODO #40); JOINs `projects` for the denormalized name.
   */
  findUnbilledTerminal(input: FindUnbilledTerminalInput): Promise<UnbilledRequest[]>;

  /**
   * Marks the given requests' billing resolved (`billed_synced_at = now()`)
   * — called after their fal billing rows were written. Idempotent.
   */
  markBilledSynced(ids: readonly RequestId[]): Promise<void>;

  /**
   * Gives up on terminal requests still unbilled past the abandon window
   * (`created_at < olderThan`) — no fal billing ever arrived, or
   * `external_id` is NULL. Sets `billed_synced_at = now()` so the sync
   * job stops retrying. Returns the count abandoned.
   */
  markBillingAbandoned(input: {
    readonly olderThan: Date;
    /** Scope the write-off to one provider — see FindUnbilledTerminalInput.provider. */
    readonly provider: QueueProviderLabel;
  }): Promise<number>;

  /**
   * Stores the authoritative charge a provider reported inline on the
   * terminal poll, plus the retry bookkeeping for a non-durable one.
   * No-op for providers that report no inline charge.
   */
  recordProviderCharge(input: RecordProviderChargeInput): Promise<void>;

  /**
   * Terminal, provider-scoped rows whose charge is not yet recorded in
   * ClickHouse (`billed_synced_at IS NULL`). Three shapes qualify:
   *
   * 1. `billing_next_attempt_at` is due — a `pending` / `unavailable`
   *    charge owed a re-read.
   * 2. `billing_next_attempt_at IS NULL` **and** the state is already
   *    `settled` — the charge was captured inline on the terminal poll
   *    and only needs writing to ClickHouse. THIS IS THE COMMON CASE.
   * 3. `billing_next_attempt_at IS NULL` and the state is NULL — the
   *    row went terminal but `recordProviderCharge` never landed (the
   *    process died, or that best-effort write failed). Without this
   *    branch such a charge would be silently lost forever.
   *
   * Ordered by `completed_at` so a backlog of deferred rows cannot
   * starve the settled ones (a NULL `billing_next_attempt_at` sorts
   * last in Postgres, which would do exactly that).
   */
  findPendingProviderCharges(
    input: FindPendingProviderChargesInput,
  ): Promise<PendingChargeRequest[]>;
}

export function createRequestsRepo(client: RequestsRepoDbClient): RequestsRepo {
  return {
    async insert(values) {
      const [row] = await client.db.insert(requests).values(values).returning();
      if (!row) {
        // ProviderError because INSERT-returns-nothing means Postgres
        // accepted a row that vanished — driver-level bug, not a user
        // mistake. shared/errors covers the cross-system 502 case.
        throw new ProviderError('requests insert returned no rows');
      }
      return row;
    },

    async findById(id, projectId) {
      const rows = await client.db
        .select()
        .from(requests)
        .where(and(eq(requests.id, id), eq(requests.projectId, projectId)))
        .limit(1);
      return rows[0] ?? null;
    },

    async updateStatusAndPolled(input) {
      // completed_at: explicit Date when terminal, otherwise unchanged.
      // Drizzle's `update().set({...})` only writes provided keys, so
      // omitting completedAt leaves the column alone.
      const patch: Partial<RequestRow> = {
        status: input.status,
        lastPolledAt: input.lastPolledAt,
      };
      if (input.completedAt !== undefined) {
        patch.completedAt = input.completedAt;
      }
      // Terminal-status protection — the WHERE clause filters out rows
      // already in a terminal state, so concurrent observers can't
      // clobber each other's outcome (see JSDoc above). A row that's
      // already 'completed' / 'failed' / 'timeout' silently no-ops
      // here. Stage 8 sweeper relies on this to be safe to call on
      // any row regardless of current state.
      //
      // RETURNING id is the cheapest way to know whether the UPDATE
      // matched — saves a follow-up SELECT for callers that need the
      // observability signal.
      const result = await client.db
        .update(requests)
        .set(patch)
        .where(and(eq(requests.id, input.id), inArray(requests.status, ['queued', 'in_progress'])))
        .returning({ id: requests.id });
      return result.length > 0;
    },

    async findStaleInFlight(input) {
      // Triple filter (ARCHITECTURE.md §10.4):
      //   - status IN ('queued','in_progress')  → only stuck rows
      //   - created_at < createdBefore          → skip fresh submits the
      //                                            route is already
      //                                            handling synchronously
      //   - last_polled_at IS NULL OR < ...     → don't re-hit fal too
      //                                            soon (never-polled
      //                                            rows always pass)
      //
      // ORDER BY created_at ASC + LIMIT means the oldest stale row
      // wins the slot when the working set exceeds `limit` per tick.
      //
      // INNER JOIN onto projects is safe because the FK is RESTRICT on
      // project delete — a request without a project can't exist.
      const rows = await client.db
        .select({
          id: requests.id,
          projectId: requests.projectId,
          projectName: projects.name,
          projectFalApiKey: projects.falApiKey,
          provider: requests.provider,
          model: requests.model,
          externalId: requests.externalId,
          statusUrl: requests.statusUrl,
          authSource: requests.authSource,
          createdAt: requests.createdAt,
          lastPolledAt: requests.lastPolledAt,
        })
        .from(requests)
        .innerJoin(projects, eq(requests.projectId, projects.id))
        .where(
          and(
            inArray(requests.status, ['queued', 'in_progress']),
            lt(requests.createdAt, input.createdBefore),
            or(isNull(requests.lastPolledAt), lt(requests.lastPolledAt, input.lastPolledBefore)),
          ),
        )
        .orderBy(asc(requests.createdAt))
        .limit(input.limit);

      // Brand the raw strings on the way out so callers get typed ids
      // without sprinkling toRequestId / toProjectId at every site.
      return rows.map((r) => ({
        id: toRequestId(r.id),
        projectId: toProjectId(r.projectId),
        projectName: r.projectName,
        projectFalApiKey: r.projectFalApiKey,
        provider: r.provider,
        model: r.model,
        externalId: r.externalId,
        statusUrl: r.statusUrl,
        authSource: r.authSource,
        createdAt: r.createdAt,
        lastPolledAt: r.lastPolledAt,
      }));
    },

    async acquireMetricEmitLock(id) {
      // Postgres-native single-writer pattern: the UPDATE statement
      // is one MVCC operation. Concurrent callers serialize on the
      // row's tuple lock; only the first one that sees
      // `metric_emitted_at IS NULL` succeeds, the rest see the row
      // already-claimed and return no RETURNING rows.
      //
      // NOW() is generated server-side so even clock skew between
      // gateway and worker can't double-emit.
      const result = await client.db
        .update(requests)
        .set({ metricEmittedAt: sql`NOW()` })
        .where(and(eq(requests.id, id), isNull(requests.metricEmittedAt)))
        .returning({ id: requests.id });
      return result.length > 0;
    },

    async acquireResultOutcomeLock(id) {
      // Same Postgres-native single-writer pattern as acquireMetricEmitLock,
      // on a SEPARATE column. The `/result` route may be hit many times for
      // one request (the client polls, or retries the 422); only the first
      // fetch that sees `result_outcome_recorded_at IS NULL` wins and emits
      // the empty-result history row. NOW() is server-side so concurrent
      // gateway replicas can't double-emit.
      const result = await client.db
        .update(requests)
        .set({ resultOutcomeRecordedAt: sql`NOW()` })
        .where(and(eq(requests.id, id), isNull(requests.resultOutcomeRecordedAt)))
        .returning({ id: requests.id });
      return result.length > 0;
    },

    async findUnbilledTerminal(input) {
      const rows = await client.db
        .select({
          id: requests.id,
          externalId: requests.externalId,
          projectId: requests.projectId,
          projectName: projects.name,
          model: requests.model,
          completedAt: requests.completedAt,
          falAdminKey: projects.falAdminKey,
        })
        .from(requests)
        .innerJoin(projects, eq(requests.projectId, projects.id))
        .where(
          and(
            inArray(requests.status, ['completed', 'failed', 'timeout']),
            isNull(requests.billedSyncedAt),
            isNotNull(requests.externalId),
            isNotNull(requests.completedAt),
            lt(requests.completedAt, input.completedBefore),
            eq(requests.provider, input.provider),
          ),
        )
        .orderBy(asc(requests.completedAt))
        .limit(input.limit);

      return rows.map((r) => ({
        id: toRequestId(r.id),
        // Non-null guaranteed by the isNotNull filters above.
        externalId: r.externalId as string,
        projectId: toProjectId(r.projectId),
        projectName: r.projectName,
        model: r.model,
        completedAt: r.completedAt as Date,
        falAdminKey: r.falAdminKey,
      }));
    },

    async markBilledSynced(ids) {
      if (ids.length === 0) return;
      await client.db
        .update(requests)
        .set({ billedSyncedAt: sql`NOW()` })
        .where(inArray(requests.id, [...ids]));
    },

    async markBillingAbandoned(input) {
      const updated = await client.db
        .update(requests)
        .set({ billedSyncedAt: sql`NOW()` })
        .where(
          and(
            inArray(requests.status, ['completed', 'failed', 'timeout']),
            isNull(requests.billedSyncedAt),
            lt(requests.createdAt, input.olderThan),
            eq(requests.provider, input.provider),
          ),
        )
        .returning({ id: requests.id });
      return updated.length;
    },

    async recordProviderCharge(input) {
      await client.db
        .update(requests)
        .set({
          providerBillingState: input.state,
          // Only overwrite the amount when one was actually reported.
          // A later `pending` read must not erase a settled amount.
          ...(input.microUsd !== undefined ? { providerChargeMicroUsd: input.microUsd } : {}),
          billingNextAttemptAt: input.nextAttemptAt,
          ...(input.incrementAttempts === true
            ? { billingAttempts: sql`${requests.billingAttempts} + 1` }
            : {}),
        })
        .where(eq(requests.id, input.id));
    },

    async findPendingProviderCharges(input) {
      const rows = await client.db
        .select({
          id: requests.id,
          externalId: requests.externalId,
          projectId: requests.projectId,
          projectName: projects.name,
          model: requests.model,
          provider: requests.provider,
          statusUrl: requests.statusUrl,
          completedAt: requests.completedAt,
          billingAttempts: requests.billingAttempts,
          billingState: requests.providerBillingState,
          chargeMicroUsd: requests.providerChargeMicroUsd,
        })
        .from(requests)
        .innerJoin(projects, eq(requests.projectId, projects.id))
        .where(
          and(
            eq(requests.provider, input.provider),
            inArray(requests.status, ['completed', 'failed', 'timeout']),
            isNull(requests.billedSyncedAt),
            isNotNull(requests.externalId),
            isNotNull(requests.completedAt),
            // NULL = nothing scheduled, which covers BOTH the
            // captured-inline-and-settled row (needs only the ClickHouse
            // write) and the row whose charge write never landed.
            or(
              isNull(requests.billingNextAttemptAt),
              lte(requests.billingNextAttemptAt, input.dueBefore),
            ),
          ),
        )
        .orderBy(asc(requests.completedAt))
        .limit(input.limit);

      return rows.map((r) => ({
        id: toRequestId(r.id),
        externalId: r.externalId as string,
        projectId: toProjectId(r.projectId),
        projectName: r.projectName,
        model: r.model,
        provider: r.provider,
        statusUrl: r.statusUrl,
        completedAt: r.completedAt as Date,
        billingAttempts: r.billingAttempts,
        billingState: r.billingState,
        chargeMicroUsd: r.chargeMicroUsd,
      }));
    },
  };
}
