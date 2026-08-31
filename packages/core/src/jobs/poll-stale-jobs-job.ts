import { type Clock, ValidationError } from '@ai-gateway/shared';
import type { Logger } from '../observability/logger.js';
import { noopMetricsRecorder } from '../observability/metrics/noop.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { PricingService } from '../pricing/pricing-service.js';
import { type ProviderRegistry, createFalOnlyRegistry } from '../providers/registry.js';
import type { QueueProvider } from '../providers/types.js';
import {
  type RequestEventEmitter,
  type StatsEventProduction,
  emitTerminalMetricsIfFirst,
} from '../queue/terminal-metrics.js';
import { isTerminalStatus } from '../queue/types.js';
import type { RequestsRepo, StaleRequest } from '../repositories/requests-repo.js';
import { WORKER_DEFAULTS } from './defaults.js';
import type { Job, JobResult } from './types.js';

type Outcome = 'polled' | 'terminated' | 'timeout' | 'error';

interface OutcomeCounters {
  polled: number;
  terminated: number;
  timeout: number;
  error: number;
}

export interface PollStaleJobsJobOptions {
  readonly requestsRepo: RequestsRepo;
  /**
   * Multi-provider dispatch table. Preferred over `provider` +
   * `defaultFalApiKey`, which are kept so pre-registry construction (and
   * the existing unit tests) still compile. Exactly one form is required.
   */
  readonly providers?: ProviderRegistry;
  /** @deprecated Supply `providers` instead. */
  readonly provider?: QueueProvider;
  /**
   * @deprecated Supply `providers` instead.
   * Default fal.ai API key from `config.FAL_API_KEY`.
   */
  readonly defaultFalApiKey?: string;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRecorder;
  /**
   * `created_at` cutoff — rows newer than this aren't stale. Default
   * 10 minutes. Tracks ARCHITECTURE.md §10.4 "primary path остаётся
   * route'ом" — the sync-poll path in /v1/queue/status handles fresh
   * rows.
   */
  readonly staleThresholdMs?: number;
  /**
   * `last_polled_at` cutoff — rows polled inside this window are
   * skipped to avoid hammering fal with repeats. Default 5 minutes.
   */
  readonly rePollThresholdMs?: number;
  /**
   * Rows older than this are marked `timeout` WITHOUT calling fal.
   * Default 1 hour. The shortcut saves provider API calls on requests
   * that have effectively given up on (clients have long since moved
   * on; fal may also have evicted the job).
   */
  readonly ancientThresholdMs?: number;
  /**
   * Hard cap on rows processed per tick — ARCHITECTURE.md §10.4. If
   * you ever feel tempted to bump this, see TODO #28 first: a backlog
   * past 50 is usually a symptom, not a tuning problem.
   *
   * **Invariant**: bumping this without understanding root cause
   * AMPLIFIES whatever the actual problem is — the sweeper happily
   * makes 1000 fal calls per tick if you let it, and fal will rate
   * limit you long before the backlog clears.
   */
  readonly batchLimit?: number;
  /**
   * Per-request analytics production (TODO #50). When BOTH are present,
   * the sweeper emits a `RequestEvent` to the stats buffer on terminal
   * transitions it observes — the same producer as the route — so
   * requests a client never polls to completion still land in
   * `request_events`. Optional: unit tests that only assert
   * outcomes/metrics omit them.
   */
  readonly pricingService?: Pick<PricingService, 'getPrice' | 'calculateCost'>;
  readonly statsBuffer?: RequestEventEmitter;
}

/**
 * Worker job that scans for in-flight requests that have gone quiet
 * and either polls fal for an update or marks them timeout if they're
 * past the ancient threshold.
 *
 * ## SINGLE-PROCESS INVARIANT (inherited from Scheduler)
 *
 * Two workers running this job concurrently would each see the same
 * stale rows and double-call fal. TODO #27 (distributed lock) — until
 * then, deploy exactly one worker replica.
 *
 * ## Per-row outcomes (ARCHITECTURE.md §10.4)
 *
 * | Condition                          | Action                                       | Outcome      |
 * |------------------------------------|----------------------------------------------|--------------|
 * | `created_at` older than ancient    | UPDATE `status='timeout'`, no fal call       | `timeout`    |
 * | fal returns terminal status        | `updateStatusAndPolled` + emit-lock metric   | `terminated` |
 * | fal returns in-flight status       | `updateStatusAndPolled` (bumps lastPolled)   | `polled`     |
 * | terminal-protection no-op'd        | (race with route — row already terminal)     | `polled`     |
 * | per-row error (fal, DB, network)   | log warn + skip this row, continue iteration | `error`      |
 *
 * Per-row errors do NOT abort the tick — one stuck row shouldn't
 * starve 49 other rows that the sweeper could be making progress on.
 *
 * ## Job-level result mapping
 *
 * - `skipped`  — `findStaleInFlight` returned 0 rows (`reason: 'nothing_to_do'`).
 * - `success`  — all rows processed cleanly (no `error` outcomes).
 * - `partial`  — ≥1 row produced an `error` outcome.
 * - `fail`     — `findStaleInFlight` itself threw (DB down).
 *
 * ## Metric emission
 *
 * - `worker_poll_stale_outcomes_total{outcome}` — per-row outcome
 *   counter, bounded enum (`polled` / `terminated` / `timeout` /
 *   `error`).
 * - `gateway_requests_total` + `gateway_request_duration_seconds`
 *   on terminal transitions — via `emitTerminalMetricsIfFirst`. The
 *   route and the sweeper share the helper so labels stay aligned
 *   (regression-pinned in `poll-stale-jobs-job.test.ts`).
 *
 * ## Race semantics with /v1/queue/status route
 *
 * Both observers can land on the same row in the same window:
 *
 * 1. Both read row as in-flight (route: findById, sweeper: findStaleInFlight).
 * 2. Both call fal in parallel.
 * 3. Both attempt `updateStatusAndPolled`. The first writes;
 *    second is no-op'd by terminal-protection (`applied === false`).
 * 4. Whichever writer succeeded calls `emitTerminalMetricsIfFirst`,
 *    wins the emit-lock, emits counter + histogram. The other
 *    observer's call (if it gets that far) finds the lock taken
 *    and silently skips.
 *
 * Net effect: exactly one DB write, exactly one metric emit, both
 * observers see the right terminal status on subsequent reads.
 */
export class PollStaleJobsJob implements Job {
  readonly name = 'poll-stale-jobs';
  private readonly requestsRepo: RequestsRepo;
  private readonly providers: ProviderRegistry;
  private readonly clock: Clock;
  private readonly logger: Logger | undefined;
  private readonly metrics: MetricsRecorder;
  private readonly staleThresholdMs: number;
  private readonly rePollThresholdMs: number;
  private readonly ancientThresholdMs: number;
  private readonly batchLimit: number;
  private readonly pricingService: Pick<PricingService, 'getPrice' | 'calculateCost'> | undefined;
  private readonly statsBuffer: RequestEventEmitter | undefined;

  constructor(options: PollStaleJobsJobOptions) {
    const validate = (name: string, value: number | undefined): void => {
      if (value === undefined) return;
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new ValidationError(
          `PollStaleJobsJob: ${name} must be a positive integer, got ${String(value)}`,
        );
      }
    };
    validate('staleThresholdMs', options.staleThresholdMs);
    validate('rePollThresholdMs', options.rePollThresholdMs);
    validate('ancientThresholdMs', options.ancientThresholdMs);
    validate('batchLimit', options.batchLimit);
    if (options.providers) {
      this.providers = options.providers;
    } else if (options.provider && options.defaultFalApiKey !== undefined) {
      if (options.defaultFalApiKey.length === 0) {
        throw new ValidationError('PollStaleJobsJob: defaultFalApiKey must be non-empty');
      }
      this.providers = createFalOnlyRegistry(options.provider, options.defaultFalApiKey);
    } else {
      throw new ValidationError(
        'PollStaleJobsJob: supply either `providers` or both `provider` and `defaultFalApiKey`',
      );
    }

    this.requestsRepo = options.requestsRepo;
    this.clock = options.clock;
    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.staleThresholdMs = options.staleThresholdMs ?? WORKER_DEFAULTS.pollStaleStaleThresholdMs;
    this.rePollThresholdMs =
      options.rePollThresholdMs ?? WORKER_DEFAULTS.pollStaleRePollThresholdMs;
    this.ancientThresholdMs =
      options.ancientThresholdMs ?? WORKER_DEFAULTS.pollStaleAncientThresholdMs;
    this.batchLimit = options.batchLimit ?? WORKER_DEFAULTS.pollStaleBatchLimit;
    this.pricingService = options.pricingService;
    this.statsBuffer = options.statsBuffer;
  }

  /**
   * Builds the analytics `statsEvent` block for `emitTerminalMetricsIfFirst`,
   * or `undefined` when the producer isn't wired (unit tests). The
   * sweeper records the same per-project `request_events` row the route
   * does — `inferenceTimeSec` is present only on the poll branch
   * (ancient-timeout rows are marked without a fal call → `is_unpriced`).
   */
  private buildStatsEvent(
    row: StaleRequest,
    inferenceTimeSec: string | undefined,
    failureCode?: string,
  ): StatsEventProduction | undefined {
    if (!this.pricingService || !this.statsBuffer) return undefined;
    return {
      statsBuffer: this.statsBuffer,
      pricingService: this.pricingService,
      projectId: row.projectId,
      projectName: row.projectName,
      model: row.model,
      endpoint: '/v1/queue/submit',
      falRequestId: row.externalId ?? '',
      inferenceTimeSec,
      failureCode,
      logger: this.logger,
    };
  }

  async run(): Promise<JobResult> {
    const startedAt = this.clock.now();

    let rows: readonly StaleRequest[];
    try {
      rows = await this.requestsRepo.findStaleInFlight({
        createdBefore: new Date(startedAt.getTime() - this.staleThresholdMs),
        lastPolledBefore: new Date(startedAt.getTime() - this.rePollThresholdMs),
        limit: this.batchLimit,
      });
    } catch (err) {
      // Initial SELECT failed → upstream/infrastructure issue. The
      // scheduler logs at error level and emits status='fail'.
      this.logger?.error(
        {
          event: 'poll_stale_jobs_select_failed',
          jobName: this.name,
          err,
        },
        'poll-stale-jobs: findStaleInFlight threw',
      );
      return {
        status: 'fail',
        details: { reason: 'select_failed', scanned: 0 },
      };
    }

    if (rows.length === 0) {
      return {
        status: 'skipped',
        details: { reason: 'nothing_to_do', scanned: 0 },
      };
    }

    const counters: OutcomeCounters = { polled: 0, terminated: 0, timeout: 0, error: 0 };

    for (const row of rows) {
      const outcome = await this.processRow(row, startedAt);
      counters[outcome] += 1;
      this.metrics.inc('worker_poll_stale_outcomes_total', { outcome });
    }

    const baseDetails = {
      scanned: rows.length,
      ...counters,
    };

    if (counters.error > 0) {
      return { status: 'partial', details: baseDetails };
    }
    return { status: 'success', details: baseDetails };
  }

  /**
   * Processes one row and returns the bounded outcome label. Never
   * throws — all errors are caught and mapped to `'error'`. One bad
   * row in a batch of 50 must not abort the tick.
   */
  private async processRow(row: StaleRequest, tickStartedAt: Date): Promise<Outcome> {
    try {
      const ancient = tickStartedAt.getTime() - row.createdAt.getTime() >= this.ancientThresholdMs;
      if (ancient) {
        return await this.markTimeout(row, tickStartedAt);
      }
      return await this.pollAndUpdate(row, tickStartedAt);
    } catch (err) {
      this.logger?.warn(
        {
          event: 'poll_stale_jobs_row_error',
          jobName: this.name,
          requestId: row.id,
          provider: row.provider,
          err,
        },
        'poll-stale-jobs: per-row error — skipping',
      );
      return 'error';
    }
  }

  /**
   * Persists an inline provider charge seen on this poll, mirroring
   * `QueueService.recordProviderCharge` — the sweeper is the other
   * observer of the same terminal transition, and a request nobody polls
   * to completion must still get its charge recorded.
   */
  private async recordProviderCharge(
    row: StaleRequest,
    charge: Awaited<ReturnType<QueueProvider['pollStatus']>>['charge'],
  ): Promise<void> {
    if (!charge) return;
    try {
      const now = this.clock.now();
      const nextAttemptAt =
        charge.state === 'settled'
          ? null
          : new Date(now.getTime() + (charge.state === 'pending' ? 1_000 : 30_000));
      await this.requestsRepo.recordProviderCharge({
        id: row.id,
        state: charge.state,
        ...(charge.microUsd !== undefined ? { microUsd: charge.microUsd } : {}),
        nextAttemptAt,
      });
    } catch (err) {
      this.logger?.warn(
        {
          event: 'poll_stale_jobs_charge_record_failed',
          requestId: row.id,
          chargeState: charge.state,
          err,
        },
        'poll-stale-jobs: failed to persist provider charge (settle job will retry)',
      );
    }
  }

  /**
   * Ancient row branch — older than `ancientThresholdMs` since
   * `created_at`. We mark it `timeout` directly without calling fal:
   *
   * - fal may have evicted the job (their TTLs aren't documented).
   * - The client almost certainly stopped polling long ago.
   * - We'd be paying an API call to discover what we already know.
   *
   * Still emit the terminal metric so dashboards see the timeout
   * even though we short-circuited the provider hop.
   */
  private async markTimeout(row: StaleRequest, now: Date): Promise<Outcome> {
    const applied = await this.requestsRepo.updateStatusAndPolled({
      id: row.id,
      status: 'timeout',
      lastPolledAt: now,
      completedAt: now,
    });
    if (!applied) {
      // Terminal-protection no-op — another observer already wrote a
      // terminal status. Don't emit the timeout metric; the winning
      // observer is responsible for the metric for the status they
      // observed.
      return 'polled';
    }
    await emitTerminalMetricsIfFirst({
      repo: this.requestsRepo,
      metrics: this.metrics,
      requestId: row.id,
      provider: row.provider,
      status: 'timeout',
      authSource: row.authSource,
      createdAt: row.createdAt,
      completedAt: now,
      // Ancient row marked without a fal poll → no inference time → the
      // recorded RequestEvent is is_unpriced (when the producer is wired).
      statsEvent: this.buildStatsEvent(row, undefined),
    });
    return 'timeout';
  }

  /**
   * Normal-stale branch — call fal to learn the current status, write
   * the result, emit the terminal metric (only) if we observed a
   * fresh transition.
   */
  private async pollAndUpdate(row: StaleRequest, now: Date): Promise<Outcome> {
    // Dispatch on the ROW's provider — a sweeper tick mixes providers.
    const binding = this.providers.get(row.provider);
    const apiKey = this.providers.resolveApiKey(row.provider, {
      falApiKey: row.projectFalApiKey,
    });
    const upstream = await binding.provider.pollStatus({
      apiKey,
      statusUrl: row.statusUrl,
    });

    const becameTerminal = isTerminalStatus(upstream.status);
    const applied = await this.requestsRepo.updateStatusAndPolled({
      id: row.id,
      status: upstream.status,
      lastPolledAt: now,
      ...(becameTerminal ? { completedAt: now } : {}),
    });

    if (!applied) {
      // Terminal-protection: another observer wrote a terminal
      // status between our SELECT and our UPDATE. Count as polled
      // (we DID successfully observe + dispatch) — the winning
      // observer is responsible for its own metric emission.
      return 'polled';
    }

    if (becameTerminal) {
      await emitTerminalMetricsIfFirst({
        repo: this.requestsRepo,
        metrics: this.metrics,
        requestId: row.id,
        provider: row.provider,
        // upstream.status narrows to terminal subset via isTerminalStatus
        // — but ProviderStatus excludes 'timeout' from fal directly, so
        // here the effective type is 'completed' | 'failed'.
        status: upstream.status,
        authSource: row.authSource,
        createdAt: row.createdAt,
        completedAt: now,
        statsEvent: this.buildStatsEvent(
          row,
          upstream.metrics.inferenceTimeSec,
          upstream.failure?.code,
        ),
      });
      await this.recordProviderCharge(row, upstream.charge);
      return 'terminated';
    }

    return 'polled';
  }
}
