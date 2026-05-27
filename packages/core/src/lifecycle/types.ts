import type { ClickHouseStatsWriter } from '../stats/writer.js';

/**
 * Shared shape of the per-process lifecycle that both `gateway` and
 * `worker` tear down on shutdown.
 *
 * Both processes own the same conceptual resources (Postgres pool,
 * Redis client, in-flight stats buffer). They differ ONLY in what
 * orchestrates the shutdown:
 *
 * - `gateway` uses Fastify's `onClose` hook system (`packages/gateway/
 *   src/lifecycle.ts` registers hooks that read from this shape).
 * - `worker` uses an inline shutdown sequence in
 *   `packages/worker/src/index.ts` that pulls from the same shape.
 *
 * Defining the shape once in core prevents the two sites from
 * drifting (e.g. one adding a new resource that the other forgets to
 * close).
 *
 * All fields are optional — the gateway might not have a `db` in
 * unit tests, the worker might run without a `statsWriter` during a
 * sweeper-only deployment. The shutdown sites no-op missing entries.
 */
export interface ShutdownLifecycle {
  /** Postgres pool. `close()` ends all connections. */
  readonly db?: { close(): Promise<void> };
  /** Redis client. `quit()` sends QUIT and closes cleanly. */
  readonly redis?: { quit(): Promise<unknown> };
  /**
   * ClickHouse client. `close()` closes the HTTP keep-alive pool.
   * Added in Stage 12 C3.1 — gateway constructs a long-lived CH
   * client for the readiness probe, and the leak path was:
   * `built.close()` runs ONLY on startup failure, so SIGTERM
   * shutdown via Fastify onClose never closed CH connections.
   * The worker doesn't populate this slot today (its CH usage is
   * via statsWriter), but the shared shape allows future worker-
   * side wiring without re-plumbing.
   */
  readonly clickhouse?: { close(): Promise<void> };
  /** Drains stats:buffer before shutdown. Internal sub-timeout (default 5s). */
  readonly statsWriter?: Pick<ClickHouseStatsWriter, 'drainOnce'>;
}
