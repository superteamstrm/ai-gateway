import { ProviderError } from '@ai-gateway/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import type * as schema from '../db/schema/index.js';
import { type NewRequestRow, type RequestRow, requests } from '../db/schema/requests.js';

export type RequestsRepoDbClient = DbClient<typeof schema>;

/** Terminal statuses — match the schema enum's tail. */
export type TerminalStatus = 'completed' | 'failed' | 'timeout';
export type InFlightStatus = 'queued' | 'in_progress';
export type RequestStatus = InFlightStatus | TerminalStatus;

export interface UpdateStatusInput {
  readonly id: string;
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

export interface RequestsRepo {
  /** Inserts a new request and returns the persisted row. */
  insert(values: NewRequestRow): Promise<RequestRow>;

  /**
   * Tenant-scoped lookup. Returns `null` for "row doesn't exist" OR
   * "row exists but belongs to another project" — single response
   * for both cases avoids leaking existence (ARCHITECTURE.md §6.3
   * design point #2 from D1).
   */
  findById(id: string, projectId: string): Promise<RequestRow | null>;

  /**
   * Updates status + last_polled_at (+ completed_at if terminal) in one
   * statement. Idempotent under concurrent observers — last writer
   * wins, but the metric-emit-lock below guarantees exactly-once side
   * effects on transition.
   */
  updateStatusAndPolled(input: UpdateStatusInput): Promise<void>;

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
  acquireMetricEmitLock(id: string): Promise<boolean>;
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
      await client.db.update(requests).set(patch).where(eq(requests.id, input.id));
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
  };
}
