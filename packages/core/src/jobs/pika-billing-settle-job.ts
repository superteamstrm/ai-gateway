import { type Clock, ValidationError } from '@ai-gateway/shared';
import { Decimal } from 'decimal.js';
import type { Logger } from '../observability/logger.js';
import { noopMetricsRecorder } from '../observability/metrics/noop.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { QueueStatusResult } from '../providers/types.js';
import type {
  RequestBillingRepo,
  RequestBillingRow,
} from '../repositories/request-billing-repo.js';
import type { PendingChargeRequest, RequestsRepo } from '../repositories/requests-repo.js';
import { WORKER_DEFAULTS } from './defaults.js';
import type { Job, JobResult } from './types.js';

/** micro-USD -> USD. The ledger unit is 1e-6 USD; the column is Decimal(18,9). */
const MICRO_PER_USD = new Decimal(1_000_000);

export interface PikaBillingSettleJobOptions {
  readonly requestsRepo: RequestsRepo;
  readonly billingRepo: RequestBillingRepo;
  /** Must contain a `pika` binding — this job polls through it. */
  readonly providers: ProviderRegistry;
  readonly clock: Clock;
  readonly logger?: Logger;
  readonly metrics?: MetricsRecorder;
  /** Max rows per tick. */
  readonly batchLimit?: number;
  /**
   * Give up after this many deferred reads. Pika says `pending` clears
   * in well under a second and asks us to escalate if it persists past
   * ~10 minutes; `unavailable` retries no sooner than 30s. With the
   * 1s/30s ladder, 20 attempts covers both comfortably.
   */
  readonly maxAttempts?: number;
}

/**
 * Settles Pika charges that were not durable when we first observed the
 * job go terminal.
 *
 * ## Why this job is so much smaller than `BillingSyncJob`
 *
 * fal exposes its exact cost only through a separate account API, so
 * `BillingSyncJob` needs an admin key per fal account, a 5-minute settle
 * lag, a 1-hour query window, 50-id batching and a pending→retry loop.
 * Pika reports `billing.charge_micro_usd` INLINE on the terminal
 * `GET /v1/media/jobs/{id}` that the gateway (or the stale-jobs sweeper)
 * already makes — so the common case needs no job at all: the charge is
 * captured on that poll and written straight to `requests`.
 *
 * What remains is only the uncommon case. Pika documents three billing
 * states, and two of them are not final:
 *
 * - `settled`     — durable. Captured inline; this job never sees it.
 * - `pending`     — terminal job, charge not durable yet. Retry ~1s.
 * - `unavailable` — Pika's own billing read failed. Says NOTHING about
 *                   the charge. Retry no sooner than 30s.
 *
 * This job is what actually moves a Pika charge into ClickHouse
 * `request_billing`, in two shapes:
 *
 * - **Already settled** (the common case): the charge was captured inline
 *   on the terminal poll and stored on the `requests` row. The job writes
 *   it to ClickHouse WITHOUT re-polling Pika.
 * - **Not durable yet** (`pending` / `unavailable`, or a charge write that
 *   never landed): re-read from Pika on the documented cadence until it
 *   settles.
 *
 * Either way the request is then marked billing-resolved.
 *
 * ## Why the ClickHouse write lives HERE and not in the gateway
 *
 * The gateway has no ClickHouse writer — its CH client is a readiness
 * probe, and `request_events` reaches ClickHouse via Redis buffer →
 * worker drain precisely so a client-facing path never blocks on a second
 * datastore. Putting the authoritative billing INSERT on
 * `/v1/queue/status` would invert that, and would place a money-critical
 * write inside `emitTerminalMetricsIfFirst`, whose analytics block is
 * best-effort and swallows its own failures. A swallowed ClickHouse error
 * there would lose the charge permanently, with no retry path.
 *
 * ## Idempotency
 *
 * `request_billing` is a ReplacingMergeTree keyed on
 * `(project_id, fal_request_id)`, so a crash between the ClickHouse write
 * and the Postgres mark re-syncs without double-counting — the same
 * guarantee `BillingSyncJob` relies on.
 *
 * ## Abandonment
 *
 * A row that never settles within `maxAttempts` is marked
 * billing-resolved so it stops being re-read forever, and counted on
 * `worker_pika_settle_outcomes_total{outcome="abandoned"}`. That counter
 * is real lost spend — it should alert, not sit on a dashboard.
 */
export class PikaBillingSettleJob implements Job {
  readonly name = 'pika-billing-settle';
  private readonly requestsRepo: RequestsRepo;
  private readonly billingRepo: RequestBillingRepo;
  private readonly providers: ProviderRegistry;
  private readonly clock: Clock;
  private readonly logger: Logger | undefined;
  private readonly metrics: MetricsRecorder;
  private readonly batchLimit: number;
  private readonly maxAttempts: number;

  constructor(options: PikaBillingSettleJobOptions) {
    const positive = (name: string, value: number | undefined): void => {
      if (value === undefined) return;
      if (!Number.isSafeInteger(value) || value < 1) {
        throw new ValidationError(
          `PikaBillingSettleJob: ${name} must be a positive integer, got ${String(value)}`,
        );
      }
    };
    positive('batchLimit', options.batchLimit);
    positive('maxAttempts', options.maxAttempts);
    if (!options.providers.has('pika')) {
      throw new ValidationError('PikaBillingSettleJob: providers must contain a `pika` binding');
    }

    this.requestsRepo = options.requestsRepo;
    this.billingRepo = options.billingRepo;
    this.providers = options.providers;
    this.clock = options.clock;
    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.batchLimit = options.batchLimit ?? WORKER_DEFAULTS.pikaSettleBatchLimit;
    this.maxAttempts = options.maxAttempts ?? WORKER_DEFAULTS.pikaSettleMaxAttempts;
  }

  async run(): Promise<JobResult> {
    const now = this.clock.now();

    let pending: readonly PendingChargeRequest[];
    try {
      pending = await this.requestsRepo.findPendingProviderCharges({
        provider: 'pika',
        dueBefore: now,
        limit: this.batchLimit,
      });
    } catch (err) {
      this.logger?.error(
        { event: 'pika_settle_select_failed', err, cause: err },
        'pika-billing-settle: findPendingProviderCharges threw',
      );
      return { status: 'fail', details: { reason: 'select_failed', scanned: 0 } };
    }

    if (pending.length === 0) {
      return { status: 'skipped', details: { reason: 'nothing_to_do', scanned: 0 } };
    }

    const counters = { settled: 0, deferred: 0, abandoned: 0, error: 0 };
    for (const row of pending) {
      const outcome = await this.settleRow(row, now);
      counters[outcome] += 1;
      this.metrics.inc('worker_pika_settle_outcomes_total', { outcome });
    }

    const details = { scanned: pending.length, ...counters };
    if (counters.error > 0) return { status: 'partial', details };
    return { status: 'success', details };
  }

  /**
   * Re-reads one row's charge. Never throws — a single unreachable job
   * must not abort the tick.
   */
  private async settleRow(
    row: PendingChargeRequest,
    now: Date,
  ): Promise<'settled' | 'deferred' | 'abandoned' | 'error'> {
    try {
      // COMMON CASE, and it MUST be evaluated before the attempt cap: the
      // charge was already captured inline on the terminal poll and is
      // final, so it only needs the ClickHouse write — re-polling would be
      // a wasted API call per completed request.
      //
      // Order is load-bearing. The cap exists to stop re-reading a charge
      // we do NOT know; abandoning one we DO know would throw away real,
      // recorded money. That is reachable: the settled path bumps
      // `billing_attempts` before `markBilledSynced`, so a row settling on
      // its last allowed attempt lands exactly at the cap — and if the
      // process dies in that window, the next tick would have abandoned a
      // charge sitting right there on the row.
      const storedCharge =
        row.billingState === 'settled' && row.chargeMicroUsd !== null
          ? ({ state: 'settled', microUsd: row.chargeMicroUsd } as const)
          : null;

      if (!storedCharge && row.billingAttempts >= this.maxAttempts) {
        return await this.abandon(row);
      }

      const charge = storedCharge ?? (await this.rereadCharge(row));
      if (!charge || charge.state !== 'settled' || charge.microUsd === undefined) {
        // Still not durable — bump attempts and schedule the next read at
        // the cadence Pika documents for the state we actually observed.
        const delayMs = charge?.state === 'unavailable' ? 30_000 : 1_000;
        await this.requestsRepo.recordProviderCharge({
          id: row.id,
          // A `settled` with no amount (defensive — Pika always sends one)
          // is recorded as `pending`, never as `settled`: the state column
          // must never claim the charge is durable while the amount is NULL.
          state: charge?.state === 'unavailable' ? 'unavailable' : 'pending',
          nextAttemptAt: new Date(now.getTime() + delayMs),
          incrementAttempts: true,
        });
        return 'deferred';
      }

      // `0` is a real settled charge (failed job, disabled billing, $0
      // quote) — it must be written, not skipped.
      const costUsd = new Decimal(charge.microUsd).div(MICRO_PER_USD).toFixed(9);
      const billingRow: RequestBillingRow = {
        falRequestId: row.externalId,
        projectId: row.projectId,
        projectName: row.projectName,
        // fal writes the MODEL id here (BillingEvent.endpointId, e.g.
        // `fal-ai/flux/dev`), so pika must too — writing an HTTP route
        // would make the column mean two different things per provider
        // and silently break any GROUP BY endpoint.
        endpoint: row.model,
        falCostUsd: costUsd,
        outputUnits: null,
        unitPrice: null,
        percentDiscount: null,
        billedAt: row.completedAt.toISOString(),
        provider: 'pika',
        chargeSource: 'pika_inline',
      };

      await this.billingRepo.insertMany([billingRow]);
      await this.requestsRepo.recordProviderCharge({
        id: row.id,
        state: 'settled',
        microUsd: charge.microUsd,
        nextAttemptAt: null,
        incrementAttempts: true,
      });
      // Postgres mark LAST: a crash before it re-syncs next tick, and the
      // ReplacingMergeTree dedups the repeat.
      await this.requestsRepo.markBilledSynced([row.id]);
      return 'settled';
    } catch (err) {
      this.logger?.warn(
        {
          event: 'pika_settle_row_error',
          requestId: row.id,
          attempts: row.billingAttempts,
          err,
        },
        'pika-billing-settle: per-row error — will retry next tick',
      );
      return 'error';
    }
  }

  /**
   * Re-reads a charge that was not durable (or never recorded) when the
   * terminal transition was observed.
   */
  private async rereadCharge(row: PendingChargeRequest): Promise<QueueStatusResult['charge']> {
    const binding = this.providers.get('pika');
    // Pika's charge is env-keyed; no per-project override exists yet.
    const apiKey = this.providers.resolveApiKey('pika', { falApiKey: null });
    const upstream = await binding.provider.pollStatus({
      apiKey,
      statusUrl: row.statusUrl,
    });
    return upstream.charge;
  }

  /**
   * Stops re-reading a charge that never became durable. The row is
   * marked billing-resolved so it leaves the scan, but NO
   * `request_billing` row is written — we genuinely do not know what it
   * cost, and inventing a number would corrupt reconciliation.
   */
  private async abandon(row: PendingChargeRequest): Promise<'abandoned'> {
    await this.requestsRepo.recordProviderCharge({
      id: row.id,
      // NEVER persist `settled` here. We only reach abandonment when no
      // durable amount is known (the caller short-circuits when one is),
      // so recording `settled` would leave the state column claiming the
      // charge is final while the amount is NULL — the exact invariant
      // the deferral branch protects. `unavailable` is the honest label
      // for "we could not establish what this cost".
      state: 'unavailable',
      nextAttemptAt: null,
    });
    await this.requestsRepo.markBilledSynced([row.id]);
    this.logger?.error(
      {
        event: 'pika_charge_abandoned',
        requestId: row.id,
        externalId: row.externalId,
        projectId: row.projectId,
        attempts: row.billingAttempts,
        lastState: row.billingState,
      },
      'pika-billing-settle: charge never settled — abandoning (spend is unrecorded)',
    );
    return 'abandoned';
  }
}
