/**
 * Stage 12 C3 — readiness probe.
 *
 * Aggregates Postgres, Redis, and ClickHouse health probes into a
 * single `ready` answer for `GET /health/ready`. Replaces the Stage 11
 * no-op stub (deleted in D1.1) per ARCHITECTURE.md §14 Stage 12 C3.
 *
 * ## Design
 *
 *   - **Decoupled from clients**: callers pass three `() => Promise<void>`
 *     probe functions. The probe service doesn't import pg / ioredis /
 *     `@clickhouse/client` — DI wires the actual ping calls. Keeps the
 *     service trivially testable (mock async fns) AND independent of
 *     specific client versions / driver swaps.
 *   - **Parallel execution**: all three probes run via `Promise.allSettled`
 *     so total wall time tracks the SLOWEST probe, not the sum. Caddy's
 *     active health check fires every 5s, so any optimization here is
 *     wasted at pilot load — but the parallel-vs-serial difference IS
 *     observable in the Compose healthcheck (which has `timeout: 3s`).
 *   - **Per-probe timeout**: default 100ms (§14 C3 spec). A slow probe
 *     can't hang the readiness response; it's marked `fail` and the
 *     route returns 503. Operators see a degraded gateway in Caddy's
 *     health checks within ~5s.
 *   - **Aggregation**: `ready = all probes ok`. Body lists every probe's
 *     status so a 503 response tells the operator EXACTLY which dep is
 *     down.
 *
 * ## What this is NOT
 *
 *   - Not a circuit breaker. The probe doesn't memoize or back off; every
 *     `/health/ready` request runs all three probes. Operators may want
 *     to add a 1-2s cache once we see real `/health/ready` traffic.
 *     Deferred to a TODO if `gateway_readiness_probe_duration_seconds`
 *     exceeds 50ms p95.
 *   - Not a startup probe. The Compose healthcheck has `start_period: 30s`
 *     to handle boot-time grace; `/health/ready` itself doesn't
 *     distinguish boot-up from steady-state failure.
 *   - Not auth-gated. Same exemption as `/health` and `/metrics`
 *     (§11.6) — Caddy + load balancers need it without credentials.
 */

const DEFAULT_TIMEOUT_MS = 100;

/**
 * Async probe function. Resolves if the dependency is reachable;
 * rejects (with any error) if it's not. The probe service doesn't
 * inspect the error message — only the resolved/rejected outcome
 * matters for the readiness verdict.
 */
export type ProbeFn = () => Promise<void>;

export interface ReadinessProbeDeps {
  readonly postgres: ProbeFn;
  readonly redis: ProbeFn;
  readonly clickhouse: ProbeFn;
  /** Per-probe timeout in ms. Default 100. */
  readonly timeoutMs?: number;
}

export type CheckOutcome = 'ok' | 'fail';

export interface ReadinessResult {
  readonly ready: boolean;
  readonly checks: {
    readonly postgres: CheckOutcome;
    readonly redis: CheckOutcome;
    readonly clickhouse: CheckOutcome;
  };
}

export interface ReadinessProbe {
  check(): Promise<ReadinessResult>;
}

export function createReadinessProbe(deps: ReadinessProbeDeps): ReadinessProbe {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  return {
    async check(): Promise<ReadinessResult> {
      const [pg, redis, ch] = await Promise.allSettled([
        runWithTimeout(deps.postgres, timeoutMs),
        runWithTimeout(deps.redis, timeoutMs),
        runWithTimeout(deps.clickhouse, timeoutMs),
      ]);

      const checks = {
        postgres: outcome(pg),
        redis: outcome(redis),
        clickhouse: outcome(ch),
      } as const;

      const ready = checks.postgres === 'ok' && checks.redis === 'ok' && checks.clickhouse === 'ok';

      return { ready, checks };
    },
  };
}

async function runWithTimeout(probe: ProbeFn, timeoutMs: number): Promise<void> {
  // Race the probe against an AbortSignal-driven setTimeout. The
  // probe itself doesn't see the signal (we don't pass it through —
  // probes are simple ping functions). The orchestrator handles the
  // cutoff and discards a late-arriving resolve from the probe.
  let timeoutHandle: NodeJS.Timeout | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeoutHandle = setTimeout(
      () => reject(new Error(`probe timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });

  // Capture the probe promise so a LATE rejection — the probe loses
  // the race against the timeout, then rejects after `Promise.race`
  // already settled — doesn't surface as an unhandledRejection. The
  // race verdict already stands; this `.catch` only orphans the
  // settled rejection.
  const probePromise = probe();
  probePromise.catch(() => {});

  try {
    await Promise.race([probePromise, timeoutPromise]);
  } finally {
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
  }
}

function outcome(result: PromiseSettledResult<void>): CheckOutcome {
  return result.status === 'fulfilled' ? 'ok' : 'fail';
}

// ---- Per-driver probe-fn builders ---------------------------------------
//
// These exist because the underlying drivers have inconsistent "is this
// connection healthy?" APIs:
//   - pg.Pool#query throws on failure (canonical Node async).
//   - ioredis Client#ping throws on failure (canonical Node async).
//   - @clickhouse/client Client#ping does NOT throw — it returns
//     `{ success: true } | { success: false; error: Error }`.
//
// Each builder normalizes its driver's idiom to a ProbeFn (throws on
// failure, resolves on success). They live in core because they're tested
// here AND used by di.ts at the gateway layer — keeping them in core
// prevents the "operator forgets to check `.success`" foot-gun (Stage 12
// C3.1 review pass 7 B-1: the inline `await client.ping()` in di.ts
// silently passed regardless of CH health). New per-driver wrappers
// belong in this file too.

/**
 * Subset of `@clickhouse/client`'s ClickHouseClient surface that the
 * readiness probe needs. Avoids importing the full client type into
 * core just for the probe.
 */
export interface ClickHousePingClient {
  ping(): Promise<{ success: true } | { success: false; error: Error }>;
}

/**
 * Build a ProbeFn that probes a ClickHouse client. Unwraps the
 * discriminated-union return of `client.ping()` — on `{success: false}`
 * it throws the embedded `error` so the readiness probe orchestrator
 * sees a normal rejection.
 *
 * Without this wrapper, callers writing `async () => { await client.ping(); }`
 * silently treat a failed CH as ok (the await resolves either way) —
 * exactly the bug review pass 7 caught in the C3 ship.
 */
export function clickhouseProbe(client: ClickHousePingClient): ProbeFn {
  return async () => {
    const result = await client.ping();
    if (!result.success) throw result.error;
  };
}
