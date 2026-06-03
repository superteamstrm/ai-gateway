import { type Clock, type RequestId, ValidationError } from '@ai-gateway/shared';
import { Decimal } from 'decimal.js';
import type { Logger } from '../observability/logger.js';
import type { BillingEvent, FalAccountProvider } from '../providers/fal/fal-account-provider.js';
import type {
  RequestBillingRepo,
  RequestBillingRow,
} from '../repositories/request-billing-repo.js';
import type { RequestsRepo, UnbilledRequest } from '../repositories/requests-repo.js';
import type { Job, JobResult } from './types.js';

const DEFAULT_LAG_MS = 5 * 60 * 1000; // 5 min — give fal time to bill
const DEFAULT_ABANDON_MS = 24 * 60 * 60 * 1000; // 24 h — stop retrying after this
const DEFAULT_WINDOW_BUFFER_MS = 60 * 60 * 1000; // 1 h — widen the query window start
const DEFAULT_BATCH_LIMIT = 50; // fal billing-events id cap

export interface BillingSyncJobOptions {
  readonly requestsRepo: RequestsRepo;
  readonly billingRepo: RequestBillingRepo;
  readonly accountProvider: Pick<FalAccountProvider, 'fetchBillingEvents'>;
  readonly clock: Clock;
  readonly logger?: Logger;
  /** Only sync requests completed before `now - lagMs`. Default 5 min. */
  readonly lagMs?: number;
  /** Give up on requests still unbilled `abandonMs` after creation. Default 24 h. */
  readonly abandonMs?: number;
  /** Buffer subtracted from the oldest pending `completed_at` to widen the
   * billing-events query window start. Default 1 h. */
  readonly windowBufferMs?: number;
  /** Max requests per tick. fal caps `request_id` batches at 50. */
  readonly batchLimit?: number;
}

/**
 * Pulls fal's EXACT per-request cost from the billing-events platform API
 * and stores it in ClickHouse `request_billing` (TODO #40 — fal exposed
 * this API after the Stage 9 C4 pivot). Distinct from the per-request
 * cost ESTIMATE the gateway stamps into `request_events`: this is fal's
 * own number, the ground truth for per-project spend + reconciliation.
 *
 * ## Each tick (cron, ~5 min)
 *
 *   1. Give up on terminal requests still unbilled past the abandon
 *      window (so they stop being re-checked forever).
 *   2. Find a batch (≤50) of terminal requests with a fal `external_id`,
 *      not yet billing-resolved, completed > `lagMs` ago.
 *   3. Query billing-events for those ids within a window covering them
 *      (id-only queries return nothing — start/end are required).
 *   4. Sum fal's cost per `request_id` (a request may have >1 line item),
 *      map to our project via `external_id`, INSERT into ClickHouse.
 *   5. Mark those requests `billed_synced_at = now()`. Requests fal
 *      didn't return (not billed yet) stay pending → retried next tick.
 *
 * Lag is a heuristic, not a guarantee: completeness comes from the
 * pending→retry loop, not from the fixed 5-min buffer. Idempotent:
 * `request_billing` is ReplacingMergeTree by request_id, so a crash
 * between the CH write and the Postgres mark re-syncs without
 * double-counting.
 */
export class BillingSyncJob implements Job {
  readonly name = 'billing-sync';
  private readonly requestsRepo: RequestsRepo;
  private readonly billingRepo: RequestBillingRepo;
  private readonly accountProvider: Pick<FalAccountProvider, 'fetchBillingEvents'>;
  private readonly clock: Clock;
  private readonly logger: Logger | undefined;
  private readonly lagMs: number;
  private readonly abandonMs: number;
  private readonly windowBufferMs: number;
  private readonly batchLimit: number;

  constructor(options: BillingSyncJobOptions) {
    const positive = (name: string, v: number | undefined): void => {
      if (v !== undefined && (!Number.isSafeInteger(v) || v < 1)) {
        throw new ValidationError(`BillingSyncJob: ${name} must be a positive integer, got ${v}`);
      }
    };
    positive('lagMs', options.lagMs);
    positive('abandonMs', options.abandonMs);
    positive('windowBufferMs', options.windowBufferMs);
    positive('batchLimit', options.batchLimit);

    this.requestsRepo = options.requestsRepo;
    this.billingRepo = options.billingRepo;
    this.accountProvider = options.accountProvider;
    this.clock = options.clock;
    this.logger = options.logger;
    this.lagMs = options.lagMs ?? DEFAULT_LAG_MS;
    this.abandonMs = options.abandonMs ?? DEFAULT_ABANDON_MS;
    this.windowBufferMs = options.windowBufferMs ?? DEFAULT_WINDOW_BUFFER_MS;
    this.batchLimit = Math.min(options.batchLimit ?? DEFAULT_BATCH_LIMIT, DEFAULT_BATCH_LIMIT);
  }

  async run(): Promise<JobResult> {
    const now = this.clock.now();

    // 1. Abandon ancient unbilled (non-fatal — log + continue).
    let abandoned = 0;
    try {
      abandoned = await this.requestsRepo.markBillingAbandoned({
        olderThan: new Date(now.getTime() - this.abandonMs),
      });
    } catch (err) {
      this.logger?.warn(
        { event: 'billing_sync_abandon_failed', err },
        'billing-sync: markBillingAbandoned threw — continuing',
      );
    }

    // 2. Find a batch of unbilled terminal requests past the lag buffer.
    let pending: UnbilledRequest[];
    try {
      pending = await this.requestsRepo.findUnbilledTerminal({
        completedBefore: new Date(now.getTime() - this.lagMs),
        limit: this.batchLimit,
      });
    } catch (err) {
      this.logger?.error(
        { event: 'billing_sync_select_failed', err },
        'billing-sync: findUnbilledTerminal threw',
      );
      return { status: 'fail', details: { reason: 'select_failed', abandoned } };
    }

    if (pending.length === 0) {
      return { status: 'skipped', details: { reason: 'nothing_to_do', scanned: 0, abandoned } };
    }

    // 3. Query fal billing-events for these ids within a covering window.
    const requestIds = pending.map((r) => r.externalId);
    const oldest = pending.reduce(
      (min, r) => (r.completedAt.getTime() < min ? r.completedAt.getTime() : min),
      pending[0]?.completedAt.getTime() ?? now.getTime(),
    );
    let events: BillingEvent[];
    try {
      events = await this.accountProvider.fetchBillingEvents({
        requestIds,
        start: new Date(oldest - this.windowBufferMs).toISOString(),
        end: now.toISOString(),
      });
    } catch (err) {
      this.logger?.error(
        { event: 'billing_sync_fetch_failed', err, cause: err },
        'billing-sync: fal billing-events fetch failed — retrying next tick',
      );
      return {
        status: 'fail',
        details: { reason: 'fetch_failed', scanned: pending.length, abandoned },
      };
    }

    // 4. Sum cost per request_id (a request may carry multiple line items),
    //    map to our project via external_id.
    const byExternalId = new Map(pending.map((r) => [r.externalId, r]));
    const grouped = new Map<string, BillingEvent[]>();
    for (const e of events) {
      const g = grouped.get(e.requestId);
      if (g) g.push(e);
      else grouped.set(e.requestId, [e]);
    }

    const rows: RequestBillingRow[] = [];
    const billedIds: RequestId[] = [];
    for (const [externalId, lineItems] of grouped) {
      const req = byExternalId.get(externalId);
      if (!req || lineItems.length === 0) continue; // event for an id not in our batch
      const first = lineItems[0];
      if (!first) continue;
      const total = lineItems.reduce((s, e) => s.plus(new Decimal(e.costUsd)), new Decimal(0));
      rows.push({
        falRequestId: externalId,
        projectId: req.projectId,
        projectName: req.projectName,
        endpoint: first.endpointId,
        falCostUsd: total.toFixed(),
        outputUnits: first.outputUnits,
        unitPrice: lineItems.length === 1 ? first.unitPrice : null,
        percentDiscount: lineItems.length === 1 ? first.percentDiscount : null,
        billedAt: first.billedAt,
      });
      billedIds.push(req.id);
    }

    // 5. Write to ClickHouse, then mark synced in Postgres.
    if (rows.length > 0) {
      try {
        await this.billingRepo.insertMany(rows);
      } catch (err) {
        this.logger?.error(
          { event: 'billing_sync_insert_failed', err },
          'billing-sync: ClickHouse insert failed — retrying next tick',
        );
        return {
          status: 'fail',
          details: { reason: 'insert_failed', scanned: pending.length, abandoned },
        };
      }
      try {
        await this.requestsRepo.markBilledSynced(billedIds);
      } catch (err) {
        // CH write succeeded but the Postgres mark failed → next tick
        // re-syncs (ReplacingMergeTree dedups). Surface as partial.
        this.logger?.warn(
          { event: 'billing_sync_mark_failed', err, billed: billedIds.length },
          'billing-sync: wrote billing but failed to mark synced — will re-sync',
        );
        return {
          status: 'partial',
          details: {
            scanned: pending.length,
            synced: billedIds.length,
            abandoned,
            markFailed: true,
          },
        };
      }
    }

    return {
      status: 'success',
      details: {
        scanned: pending.length,
        synced: billedIds.length,
        pending: pending.length - billedIds.length,
        abandoned,
      },
    };
  }
}
