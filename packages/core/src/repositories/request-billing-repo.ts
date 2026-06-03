import { ProviderError } from '@ai-gateway/shared';
import type { ClickHouseClient } from '@clickhouse/client';
import { toClickHouseTimestamp } from '../clickhouse/timestamp.js';

/**
 * One row for the ClickHouse `request_billing` table — fal's exact
 * per-request cost (TODO #40). `synced_at` is omitted: the column
 * DEFAULTs to `now64(3)` and doubles as the ReplacingMergeTree version,
 * so a re-sync of the same request overwrites rather than double-counts.
 */
export interface RequestBillingRow {
  readonly falRequestId: string;
  readonly projectId: string;
  readonly projectName: string;
  readonly endpoint: string;
  /** Decimal string — fal's exact USD cost (`nano / 1e9`). */
  readonly falCostUsd: string;
  readonly outputUnits: number | null;
  readonly unitPrice: number | null;
  readonly percentDiscount: number | null;
  /** ISO timestamp fal recorded the billing event at. */
  readonly billedAt: string;
}

export interface RequestBillingRepo {
  insertMany(rows: readonly RequestBillingRow[]): Promise<void>;
}

export interface RequestBillingRepoOptions {
  readonly clickhouse: ClickHouseClient;
}

export function createRequestBillingRepo(options: RequestBillingRepoOptions): RequestBillingRepo {
  const ch = options.clickhouse;
  return {
    async insertMany(rows) {
      if (rows.length === 0) return;
      try {
        await ch.insert({
          table: 'request_billing',
          values: rows.map((r) => ({
            fal_request_id: r.falRequestId,
            project_id: r.projectId,
            project_name: r.projectName,
            endpoint: r.endpoint,
            fal_cost_usd: r.falCostUsd,
            output_units: r.outputUnits,
            unit_price: r.unitPrice,
            percent_discount: r.percentDiscount,
            billed_ts: toClickHouseTimestamp(r.billedAt),
          })),
          format: 'JSONEachRow',
        });
      } catch (err) {
        throw new ProviderError('request_billing insert failed', { cause: err });
      }
    },
  };
}
