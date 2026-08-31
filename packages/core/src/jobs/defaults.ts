/**
 * Default tunables for worker jobs. Kept in a separate module from
 * `packages/worker/src/config.ts` for two reasons:
 *
 * 1. **Tests import these directly** without going through env parsing.
 *    A unit test for `PollStaleJobsJob` shouldn't have to construct a
 *    fake `WorkerConfig` to assert a default — it can `import { WORKER_DEFAULTS }`
 *    and use the value as-is.
 *
 * 2. **Single source of truth.** The env-schema's `.default(...)` clauses
 *    reference these constants, so changing a default updates BOTH the
 *    code path and the operator-facing default in one place. Without
 *    this module, the env schema and the job constructor would drift
 *    independently — both correct in isolation, both wrong together.
 *
 * Naming: SCREAMING_SNAKE_CASE for the constant object, plain camelCase
 * for entries (matches CLAUDE.md §12.2 const convention).
 *
 * **Do not put env-derived values here.** This module is pure — if you
 * find yourself wanting to read `process.env` from inside, that belongs
 * in `worker/src/config.ts`. The split keeps `packages/core` testable
 * without environment setup.
 */
export const WORKER_DEFAULTS = Object.freeze({
  /**
   * Scheduler tick interval for `flush-stats`. 5 seconds matches the
   * Stage 3 statsWriter `drainLoop` cadence — a busy worker drains
   * tighter via the empty-buffer invariant inside the job, this number
   * only paces the IDLE-buffer case.
   */
  flushStatsIntervalMs: 5_000,
  /**
   * Wall-clock cap on one flush-stats tick. Bounds graceful shutdown
   * blocking on a pathological backlog. NOT a traffic-shaping knob —
   * see `FlushStatsJob` JSDoc.
   */
  flushStatsWallTimeBudgetMs: 30_000,
  /**
   * Hard cap on `drainOnce` iterations per flush-stats tick. Belt-and-
   * suspenders alongside `flushStatsWallTimeBudgetMs` — if a single
   * drain returns near-instantly with progress (e.g. 500 events flushed
   * in 50ms), the wall-time budget alone would let the loop run for
   * thousands of iterations under sustained load. The iteration cap
   * gives a second deterministic exit condition independent of wall
   * time, which matters for operator predictability under burst.
   */
  flushStatsMaxIterations: 100,

  /**
   * Scheduler tick interval for `poll-stale-jobs`. 5 minutes per
   * ARCHITECTURE.md §10.4 ("primary path остаётся route'ом"). NOT 60s
   * — the route's sync-poll covers the hot window; the sweeper is the
   * safety net, not the primary signal.
   */
  pollStaleIntervalMs: 5 * 60 * 1_000,
  /**
   * `created_at` cutoff for the sweep window. Rows newer than this are
   * left to the route's sync-poll path.
   */
  pollStaleStaleThresholdMs: 10 * 60 * 1_000,
  /**
   * `last_polled_at` re-poll throttle. The sweeper won't re-hit fal on
   * a row polled inside this window.
   */
  pollStaleRePollThresholdMs: 5 * 60 * 1_000,
  /**
   * Rows older than this since `created_at` are marked `timeout`
   * WITHOUT a fal call (the ancient-timeout shortcut from
   * ARCHITECTURE.md §10.4). 1 hour — fal may have evicted the job,
   * clients have long since moved on.
   */
  pollStaleAncientThresholdMs: 60 * 60 * 1_000,
  /**
   * Hard cap on rows per `poll-stale-jobs` tick. Bumping past 50
   * requires investigating root cause first (a backlog is a symptom,
   * not a tuning problem). See ARCHITECTURE.md §10.4 + TODO #28.
   */
  pollStaleBatchLimit: 50,

  /**
   * Scheduler tick interval for `billing-sync` (fal exact-cost pull,
   * TODO #40). 5 minutes — completeness comes from the pending→retry
   * loop, not this cadence; the job only syncs requests completed
   * more than its lag buffer (5 min) ago. Only scheduled when
   * `FAL_ADMIN_API_KEY` is set.
   */
  billingSyncIntervalMs: 5 * 60 * 1_000,

  /**
   * Scheduler tick interval for `pika-billing-settle`. 60s, an order of
   * magnitude tighter than `billing-sync` because it exists ONLY to
   * re-read charges Pika reported as not-yet-durable, and Pika documents
   * `pending` as clearing in well under a second. Almost every tick is a
   * no-op skip; only scheduled when `PIKA_API_KEY` is set.
   */
  pikaSettleIntervalMs: 60 * 1_000,
  /** Max rows re-read per `pika-billing-settle` tick. */
  pikaSettleBatchLimit: 50,
  /**
   * Deferred reads before a charge is abandoned as unrecoverable. With
   * the 1s (`pending`) / 30s (`unavailable`) ladder, 20 attempts spans
   * well past the ~10 minutes Pika says `pending` should never exceed.
   */
  pikaSettleMaxAttempts: 20,

  /**
   * Wall-clock cap on the whole shutdown sequence. Per the existing
   * gateway convention (`packages/gateway/src/shutdown.ts`). After
   * this, `process.exit(1)` — accept some pending work being dropped
   * over hanging the process forever.
   */
  shutdownTimeoutMs: 15_000,
  /**
   * Sub-timeout for the statsWriter drain phase of shutdown. Smaller
   * than `shutdownTimeoutMs` so a stuck Redis can't consume the entire
   * budget.
   */
  shutdownDrainTimeoutMs: 5_000,
});

export type WorkerDefaults = typeof WORKER_DEFAULTS;
