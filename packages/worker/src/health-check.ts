import type { WorkerDeps } from './di.js';

/**
 * Eager connectivity check — pings Postgres, Redis, and ClickHouse
 * in parallel before the entry point starts scheduling jobs.
 *
 * ## Why eager-fail at startup
 *
 * Without this, a misconfigured worker (wrong POSTGRES_URL, Redis
 * password drift, CH unreachable from the new VPC) boots cleanly,
 * starts ticking, and then crashes per-job with infrastructure
 * errors that surface as `worker_jobs_processed_total{status='fail'}
 * + consecutive-fail warn`. Kubernetes / operator sees a "running"
 * pod that never makes progress — confusing and slow to diagnose.
 *
 * With this, a misconfigured worker dies in ~30ms with a single
 * clear log line, deployment loop catches it before traffic shifts,
 * and the symptom-to-root-cause distance is one line of output.
 *
 * Trade-off: 30ms added to every startup. Acceptable — workers
 * restart rarely (deploys, OOMs), and the time is dwarfed by the
 * container scheduling + image pull on the cold path.
 *
 * ## Behavior on failure
 *
 * Throws an `Error` with `cause` set to the first failing client.
 * The caller (worker `main()`) catches, logs, runs best-effort
 * cleanup, and exits 1. Subsequent checks may have ALSO failed —
 * we don't surface every error, the goal is fast-fail with one
 * actionable signal.
 */
export async function pingInfrastructure(
  deps: Pick<WorkerDeps, 'db' | 'redis' | 'clickhouse'>,
): Promise<void> {
  // Run all three in parallel — total wall time = max(db, redis, ch)
  // rather than the sum. With reasonable connection latencies this
  // keeps startup overhead bounded by the slowest single ping.
  // pg pool's `query('SELECT 1')` round-trips through the connection
  // without needing drizzle in the worker package — `DbClient.pool`
  // is the raw pg.Pool. Drizzle would also work via `db.execute`
  // but pulling drizzle-orm as a direct worker dep just for one ping
  // call isn't worth it.
  const results = await Promise.allSettled([
    deps.db.pool.query('SELECT 1').then(() => 'db' as const),
    deps.redis.ping().then(() => 'redis' as const),
    deps.clickhouse.client.ping().then(() => 'clickhouse' as const),
  ]);

  const failures = results
    .map((r, i) => ({ result: r, name: (['db', 'redis', 'clickhouse'] as const)[i] }))
    .filter((r) => r.result.status === 'rejected');

  if (failures.length === 0) return;

  // Throw with `cause` chain so pino's `cause` serializer captures
  // every failed client. AppError isn't used here because this is
  // a startup-internal failure mode, not a runtime error envelope.
  const first = failures[0];
  const err = new Error(
    `Worker startup connectivity check failed: ${failures.map((f) => f.name).join(', ')}`,
    {
      cause:
        first?.result.status === 'rejected' ? (first.result.reason as unknown) : undefined,
    },
  );
  throw err;
}
