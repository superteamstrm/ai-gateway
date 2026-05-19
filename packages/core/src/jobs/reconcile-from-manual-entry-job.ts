import type { ClickHouseClient } from '@clickhouse/client';
import { Decimal } from 'decimal.js';
import type { Logger } from '../observability/logger.js';
import { noopMetricsRecorder } from '../observability/metrics/noop.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type {
  BillingReconciliationDetails,
  BillingReconciliationHistoryEntry,
  BillingReconciliationRepo,
  DriftLevel,
} from '../repositories/billing-reconciliation-repo.js';
import type { JobResult } from './types.js';

/**
 * Drift threshold defaults — per ARCHITECTURE.md §8.4. Tunable
 * via constructor options for tests + operator override.
 *
 * Note: reconcile ships 3 levels (silent / moderate /
 * significant), not 4 like the original D1 pricing-drift plan.
 * Reasoning preserved in §8.4: reconcile measures CUMULATIVE
 * daily divergence (continuous metric, small rounding noise is
 * normal), so a fourth "critical" level would add operator
 * fatigue without an actionable signal that "significant"
 * doesn't already capture.
 */
const DEFAULT_DRIFT_WARN_PERCENT = 1;
const DEFAULT_DRIFT_ERROR_PERCENT = 5;

export interface ReconcileFromManualEntryJobOptions {
  readonly clickhouse: ClickHouseClient;
  readonly billingReconciliationRepo: BillingReconciliationRepo;
  readonly logger?: Logger;
  readonly metrics?: MetricsRecorder;
  /**
   * Drift level threshold for `moderate`. Default 1% per
   * ARCHITECTURE.md §8.4; env-tunable via
   * `USAGE_RECONCILE_WARN_PERCENT` when wired in Stage 9 C8.
   */
  readonly warnPercent?: number;
  /**
   * Drift level threshold for `significant`. Default 5% per §8.4;
   * env-tunable via `USAGE_RECONCILE_ERROR_PERCENT`.
   */
  readonly errorPercent?: number;
  /** Semver of the calling CLI, recorded in `details.cli_version`. */
  readonly cliVersion?: string;
}

export interface ReconcileFromManualEntryInput {
  /** UTC calendar day in `YYYY-MM-DD` form. */
  readonly periodDate: string;
  /** Decimal string. Positive. */
  readonly falBilledUsd: string;
  /** Optional free-form annotation from CLI `--note` flag. */
  readonly operatorNote?: string;
}

interface JobDetails {
  readonly periodDate: string;
  readonly falBilledUsd: string;
  readonly gatewayRecordedUsd: string;
  readonly driftPercent: string | null;
  readonly driftLevel: DriftLevel;
  /** True when an existing row for this period was overwritten. */
  readonly overwroteExisting: boolean;
  /** Count of events aggregated from ClickHouse for the window. */
  readonly eventCount: number;
}

/**
 * Operator-triggered billing reconciliation for one UTC calendar
 * day. Aggregates gateway-side cost from ClickHouse `request_events`,
 * compares against operator-supplied fal-billed total, classifies
 * drift via 3-level threshold, persists to `billing_reconciliation`.
 *
 * ## Stage 9 C7 — post-pivot manual workflow
 *
 * Original D1 design auto-pulled fal-billed totals from a fal
 * Usage API. C4 discovery proved fal doesn't expose one publicly
 * (see `docs/integration-lessons.md` Lesson 5 / TODO #40). MVP
 * ships this operator-CLI version; the automated job returns
 * when the API does.
 *
 * ## Why a plain class with `run(input)`, not Scheduler `Job`
 *
 * Same rationale as `SyncFalPricingFromCsvJob` (C5): CLI-invoked
 * with input arguments, doesn't fit the scheduled `{ name, run() }`
 * shape. Returns a `JobResult`-shaped value for consistency.
 *
 * ## ClickHouse aggregate (load-bearing SQL)
 *
 * ```sql
 * SELECT sum(cost_usd) AS total_cost_usd, count() AS event_count
 * FROM request_events
 * WHERE ts >= '<startDate>'
 *   AND ts <  '<endDate>'
 *   AND status IN ('completed', 'failed', 'timeout');
 * ```
 *
 * **Status filter rationale**: `completed` + `failed` + `timeout`
 * are the terminal lifecycle statuses where fal billed for the
 * inference work. `queued` and `in_progress` are not billable
 * (no inference happened yet). `failed` IS billable — fal charges
 * for the model invocation regardless of output validity (a model
 * that returned a useless image is still inference time consumed).
 * `timeout` IS billable — our PollStaleJobsJob marks it after 1h,
 * fal still charged for the time before then.
 *
 * **Endpoint coverage (uploads vs queue)**: the query includes ALL
 * `request_events` rows, which means image-upload events
 * (`endpoint='/v1/images/upload'`) are aggregated alongside queue
 * events. Decision per Stage 9 §8.4: uploads are free at fal's
 * storage tier today, so they emit `cost_usd = NULL` / `is_unpriced=1`
 * (Stage 3 stats writer) and contribute zero to the SUM. If fal
 * starts billing for storage later, the events automatically land
 * in the reconciliation aggregate without code change.
 *
 * **UTC window**: `ts >= startDate AND ts < endDate` with
 * `startDate = period + T00:00:00.000Z` and `endDate = (period+1day)
 * + T00:00:00.000Z`. Half-open interval — events at exactly
 * 00:00:00.000Z belong to the NEXT day. Matches the calendar-
 * day-UTC contract from D1 decision G.
 *
 * ## Idempotency-with-history (variant B from C7 review)
 *
 * Re-running for the same `period_date` (operator correction, fal
 * dashboard updated their invoice number) does NOT silently
 * overwrite. Behavior:
 *
 *   1. Read existing row via `findByPeriodDate(periodDate)`.
 *   2. If exists: emit warn-log with previous fal_billed_usd +
 *      drift_level so operator sees what changed. Build the
 *      new row's `details.history[]` by appending the PREVIOUS
 *      snapshot (existing row's fal_billed_usd, gw_recorded_usd,
 *      drift_*, entered_at) to the existing history array.
 *   3. UPSERT — overwrites the parent columns, preserves the
 *      audit trail in `details.history[]`.
 *
 * Operator can see the full re-run history by reading
 * `details.history` of the current row.
 *
 * ## Drift classification (3 levels — unchanged from D1)
 *
 * | % range          | Level         | Action                      |
 * |------------------|---------------|-----------------------------|
 * | `< warnPercent`  | silent        | persist, no alert           |
 * | `warn..error`    | moderate      | persist + warn log          |
 * | `> errorPercent` | significant   | persist + error log         |
 *
 * Special cases:
 * - `fal_billed = 0, gateway_recorded = 0` → drift = 0, level=silent.
 * - `fal_billed = 0, gateway_recorded > 0` → drift_percent = NULL,
 *   level = significant, log event `reconcile_unexpected_gateway_charges`.
 * - `fal_billed > 0, gateway_recorded = 0` → drift = 100%, level
 *   depends on threshold (> errorPercent for any errorPercent < 100,
 *   so practically always significant).
 *
 * ## Status mapping
 *
 * - `fail` — ClickHouse query failed.
 * - `success` — everything completed (regardless of drift level —
 *   drift severity is operator-actionable signal, not job
 *   correctness).
 *
 * No `partial` / `skipped` — the manual entry is a single
 * atomic operation; either it works or it doesn't.
 */
export class ReconcileFromManualEntryJob {
  private readonly clickhouse: ClickHouseClient;
  private readonly billingReconciliationRepo: BillingReconciliationRepo;
  private readonly logger: Logger | undefined;
  private readonly metrics: MetricsRecorder;
  private readonly warnPercent: number;
  private readonly errorPercent: number;
  private readonly cliVersion: string | undefined;

  constructor(options: ReconcileFromManualEntryJobOptions) {
    this.clickhouse = options.clickhouse;
    this.billingReconciliationRepo = options.billingReconciliationRepo;
    this.logger = options.logger;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.warnPercent = options.warnPercent ?? DEFAULT_DRIFT_WARN_PERCENT;
    this.errorPercent = options.errorPercent ?? DEFAULT_DRIFT_ERROR_PERCENT;
    this.cliVersion = options.cliVersion;
  }

  async run(input: ReconcileFromManualEntryInput): Promise<JobResult & { details: JobDetails }> {
    const startDate = `${input.periodDate} 00:00:00.000`;
    const endDate = `${nextUtcDay(input.periodDate)} 00:00:00.000`;
    const falBilled = new Decimal(input.falBilledUsd);

    // ClickHouse aggregate. ts comparisons use the
    // String overload of >= / < which CH parses against the
    // DateTime64(3) column natively (no explicit toDateTime64).
    let gatewayRecorded: Decimal;
    let eventCount: number;
    try {
      const rs = await this.clickhouse.query({
        query: `
          SELECT
            toString(coalesce(sum(cost_usd), toDecimal128(0, 6))) AS total_cost_usd,
            count() AS event_count
          FROM request_events
          WHERE ts >= {startDate:DateTime64(3)}
            AND ts <  {endDate:DateTime64(3)}
            AND status IN ('completed', 'failed', 'timeout')
        `,
        query_params: { startDate, endDate },
        format: 'JSONEachRow',
      });
      const rows = (await rs.json()) as Array<{
        total_cost_usd: string;
        event_count: string;
      }>;
      const row = rows[0];
      if (!row) {
        // CH always returns 1 row for SUM() — empty result is a
        // protocol-level issue, surface as fail.
        throw new Error('ClickHouse returned no rows for SUM aggregate');
      }
      gatewayRecorded = new Decimal(row.total_cost_usd);
      eventCount = Number.parseInt(row.event_count, 10);
    } catch (err) {
      this.logger?.error(
        {
          event: 'reconcile_clickhouse_query_failed',
          periodDate: input.periodDate,
          err,
        },
        'reconcile-from-manual-entry: ClickHouse aggregate failed',
      );
      return {
        status: 'fail',
        details: {
          periodDate: input.periodDate,
          falBilledUsd: input.falBilledUsd,
          gatewayRecordedUsd: '0',
          driftPercent: null,
          driftLevel: 'silent',
          overwroteExisting: false,
          eventCount: 0,
        },
      };
    }

    // Drift computation with the three special-case branches
    // documented in JSDoc.
    let driftPercent: string | null;
    let driftLevel: DriftLevel;
    if (falBilled.isZero()) {
      if (gatewayRecorded.isZero()) {
        // No charges either side — drift is 0, silent.
        driftPercent = '0';
        driftLevel = 'silent';
      } else {
        // fal=0 + gw>0 — drift undefined, classify significant.
        driftPercent = null;
        driftLevel = 'significant';
        this.logger?.error(
          {
            event: 'reconcile_unexpected_gateway_charges',
            periodDate: input.periodDate,
            gatewayRecordedUsd: gatewayRecorded.toString(),
          },
          'reconcile: fal billed $0 but gateway recorded non-zero — investigate',
        );
      }
    } else {
      // Normal path: drift = (fal - gw) / fal × 100.
      const drift = falBilled.minus(gatewayRecorded).div(falBilled).times(100);
      driftPercent = drift.toFixed(4);
      const absDrift = drift.abs().toNumber();
      driftLevel =
        absDrift < this.warnPercent
          ? 'silent'
          : absDrift < this.errorPercent
            ? 'moderate'
            : 'significant';
    }

    // Idempotency-with-history (variant B). Read existing first;
    // if present, build history entry from the old values BEFORE
    // upserting.
    const existing = await this.billingReconciliationRepo.findByPeriodDate(input.periodDate);
    const enteredAt = new Date().toISOString();

    const historyChain: BillingReconciliationHistoryEntry[] = existing
      ? [
          ...(existing.details.history ?? []),
          {
            fal_billed_usd: existing.falBilledUsd,
            gateway_recorded_usd: existing.gatewayRecordedUsd,
            drift_percent: existing.driftPercent,
            drift_level: existing.driftLevel,
            entered_at: existing.details.entered_at ?? existing.createdAt.toISOString(),
            ...(existing.details.cli_version ? { cli_version: existing.details.cli_version } : {}),
            ...(existing.details.operator_note
              ? { operator_note: existing.details.operator_note }
              : {}),
          },
        ]
      : [];

    if (existing) {
      this.logger?.warn(
        {
          event: 'reconcile_overwrite',
          periodDate: input.periodDate,
          previousFalBilledUsd: existing.falBilledUsd,
          previousDriftLevel: existing.driftLevel,
          newFalBilledUsd: input.falBilledUsd,
          newDriftLevel: driftLevel,
          historyDepth: historyChain.length,
        },
        'reconcile: overwriting existing row for period_date; previous snapshot pushed to details.history',
      );
    }

    const newDetails: BillingReconciliationDetails = {
      source: 'manual_cli',
      entered_at: enteredAt,
      ...(this.cliVersion ? { cli_version: this.cliVersion } : {}),
      ...(input.operatorNote ? { operator_note: input.operatorNote } : {}),
      ...(historyChain.length > 0 ? { history: historyChain } : {}),
    };

    await this.billingReconciliationRepo.upsertByPeriod({
      periodDate: input.periodDate,
      falBilledUsd: input.falBilledUsd,
      gatewayRecordedUsd: gatewayRecorded.toString(),
      driftPercent,
      driftLevel,
      orphanCount: 0,
      details: newDetails,
    });

    // Emit per-level metric + structured log alert.
    this.metrics.inc('worker_reconcile_drift_total', { level: driftLevel });
    this.emitDriftAlert(driftLevel, {
      periodDate: input.periodDate,
      falBilledUsd: input.falBilledUsd,
      gatewayRecordedUsd: gatewayRecorded.toString(),
      driftPercent,
    });

    return {
      status: 'success',
      details: {
        periodDate: input.periodDate,
        falBilledUsd: input.falBilledUsd,
        gatewayRecordedUsd: gatewayRecorded.toString(),
        driftPercent,
        driftLevel,
        overwroteExisting: existing !== null,
        eventCount,
      },
    };
  }

  /**
   * Structured log emit per drift level. Stage 11 Sentry transport
   * picks up `level: 'error'` for significant; `'warn'` for
   * moderate; silent is debug-only.
   */
  private emitDriftAlert(
    level: DriftLevel,
    fields: {
      periodDate: string;
      falBilledUsd: string;
      gatewayRecordedUsd: string;
      driftPercent: string | null;
    },
  ): void {
    const payload = {
      event: `reconcile_drift_${level}`,
      tag: 'reconcile_drift',
      ...fields,
    };
    switch (level) {
      case 'significant':
        this.logger?.error(payload, 'reconcile: drift > error threshold — investigate');
        break;
      case 'moderate':
        this.logger?.warn(payload, 'reconcile: drift in warn range');
        break;
      case 'silent':
        this.logger?.debug(payload, 'reconcile: drift within tolerance');
        break;
      case 'critical':
        // 3-level threshold for reconcile (not 4); critical never
        // reached via the computation path above. Defensive:
        // if a future code path produces 'critical' (e.g. tunable
        // threshold change), log as error.
        this.logger?.error(payload, 'reconcile: drift critical');
        break;
    }
  }
}

/**
 * Next UTC day for `YYYY-MM-DD`. Uses Date constructor with
 * explicit UTC components to avoid local-timezone drift.
 */
function nextUtcDay(periodDate: string): string {
  const [y, m, d] = periodDate.split('-').map(Number);
  const date = new Date(Date.UTC(y as number, (m as number) - 1, d as number));
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}
