import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  type ClickHouseConnection,
  connectTestClickHouse,
  truncateAllClickHouseTables,
} from '../clickhouse/index.js';
import { billingReconciliation } from '../db/schema/billing-reconciliation.js';
import { requests } from '../db/schema/requests.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import { createBillingReconciliationRepo } from '../repositories/billing-reconciliation-repo.js';
import { createStatsRepo } from '../repositories/stats-repo.js';
import { ReconcileFromManualEntryJob } from './reconcile-from-manual-entry-job.js';

const CLICKHOUSE_TEST_URL = process.env.CLICKHOUSE_TEST_URL;
const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;
const skip = !CLICKHOUSE_TEST_URL || !POSTGRES_TEST_URL;

/**
 * Integration tests for `ReconcileFromManualEntryJob`. Real
 * Postgres + real ClickHouse — the job's whole point is to
 * cross-aggregate them, mocking either side would defeat the
 * test.
 *
 * Test events are inserted via raw ClickHouse INSERT with
 * specific `ts` values to exercise the UTC-window contract.
 */

function makeLogger() {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn() as ReturnType<typeof vi.fn>,
  };
  logger.child.mockImplementation(() => logger);
  return logger;
}

function makeMetrics() {
  return { inc: vi.fn(), observe: vi.fn() };
}

/**
 * Inserts a single `request_events` row directly to ClickHouse.
 * `ts` is ISO-8601 UTC; the rest defaults to realistic values
 * (status='completed', endpoint=submit, etc).
 */
interface EventOverrides {
  ts: string;
  /** Distinguish "explicit null" from "use default" via `undefined`. */
  cost_usd?: string | null;
  status?: 'completed' | 'failed' | 'timeout' | 'queued' | 'in_progress';
  endpoint?: string;
}

function buildEventRow(overrides: EventOverrides): Record<string, unknown> {
  // Explicit-undefined branch — `?? '0.025'` would collapse null
  // into the default (a real bug surfaced by the upload-events
  // test). Distinguish "operator omitted" from "operator passed null."
  const costUsd: string | null = 'cost_usd' in overrides ? (overrides.cost_usd ?? null) : '0.025';
  return {
    ts: overrides.ts.replace('T', ' ').replace(/Z$/, ''),
    project_id: '11111111-1111-1111-1111-111111111111',
    project_name: 'test',
    provider: 'fal',
    model: 'fal-ai/flux/dev',
    endpoint: overrides.endpoint ?? '/v1/queue/submit',
    status: overrides.status ?? 'completed',
    http_status: 200,
    latency_ms: 1500,
    request_bytes: 0,
    response_bytes: 0,
    num_images_input: 0,
    num_images_output: 1,
    cost_usd: costUsd,
    cost_unit: 'image',
    is_unpriced: costUsd === null ? 1 : 0,
    auth_source: 'jwt',
    fal_request_id: `fal-req-${Math.random().toString(36).slice(2)}`,
    error_code: '',
    error_message: '',
  };
}

async function insertEvent(ch: ClickHouseConnection, overrides: EventOverrides): Promise<void> {
  await ch.client.insert({
    table: 'request_events',
    values: [buildEventRow(overrides)],
    format: 'JSONEachRow',
  });
}

/**
 * Batch-insert N identical events (with shared `ts`). Avoids the
 * memory blow-up that comes from 100 separate INSERTs creating
 * 100 unmerged MergeTree parts.
 */
async function insertManyEvents(
  ch: ClickHouseConnection,
  count: number,
  base: EventOverrides,
): Promise<void> {
  const rows = Array.from({ length: count }, () => buildEventRow(base));
  await ch.client.insert({
    table: 'request_events',
    values: rows,
    format: 'JSONEachRow',
  });
}

describe.skipIf(skip)('ReconcileFromManualEntryJob (integration)', () => {
  let db: TestDbClient;
  let ch: ClickHouseConnection;
  let job: ReconcileFromManualEntryJob;
  let metrics: ReturnType<typeof makeMetrics>;
  let logger: ReturnType<typeof makeLogger>;

  beforeAll(() => {
    db = connectTestDb();
    ch = connectTestClickHouse();
  });

  afterAll(async () => {
    await db.close();
    await ch.close();
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    await truncateAllClickHouseTables(ch);
    metrics = makeMetrics();
    logger = makeLogger();
    job = new ReconcileFromManualEntryJob({
      statsRepo: createStatsRepo({ clickhouse: ch.client }),
      billingReconciliationRepo: createBillingReconciliationRepo(db),
      logger,
      metrics,
      cliVersion: '1.0.0-test',
    });
  });

  afterEach(async () => {
    // Defensive: requests table doesn't carry over but the
    // tests above mutate billing_reconciliation. truncateAllTables
    // in beforeEach handles next run.
    void requests;
  });

  describe('drift level classification', () => {
    it('drift < 1% → silent', async () => {
      // 100 events @ $0.025 = $2.50. Fal billed $2.51 → drift = 0.398%.
      const ts = '2026-05-18T10:00:00.000Z';
      await insertManyEvents(ch, 100, { ts });
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '2.51' });
      expect(result.status).toBe('success');
      expect(result.details.driftLevel).toBe('silent');
      // metric label is bounded enum 'silent'.
      expect(metrics.inc).toHaveBeenCalledWith('worker_reconcile_drift_total', {
        level: 'silent',
      });
    });

    it('1% <= drift < 5% → moderate', async () => {
      // 100 events × $0.025 = $2.50. Fal billed $2.60 → drift = 3.846%.
      const ts = '2026-05-18T10:00:00.000Z';
      await insertManyEvents(ch, 100, { ts });
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '2.60' });
      expect(result.details.driftLevel).toBe('moderate');
      // warn-log fired.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'reconcile_drift_moderate' }),
        expect.any(String),
      );
    });

    it('drift >= 5% → significant', async () => {
      // 100 × $0.025 = $2.50. Fal billed $3.00 → drift = 16.67%.
      const ts = '2026-05-18T10:00:00.000Z';
      await insertManyEvents(ch, 100, { ts });
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '3.00' });
      expect(result.details.driftLevel).toBe('significant');
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'reconcile_drift_significant' }),
        expect.any(String),
      );
    });
  });

  describe('special cases', () => {
    it('fal=0 + gateway=0 → silent, drift=0', async () => {
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '0' });
      expect(result.details.driftLevel).toBe('silent');
      expect(result.details.driftPercent).toBe('0');
      expect(result.details.gatewayRecordedUsd).toBe('0');
      expect(result.details.eventCount).toBe(0);
    });

    it('fal=0 + gateway>0 → drift=NULL, level=significant, dedicated event tag', async () => {
      await insertEvent(ch, { ts: '2026-05-18T10:00:00.000Z' });
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '0' });
      expect(result.details.driftLevel).toBe('significant');
      expect(result.details.driftPercent).toBeNull();
      // Distinct event tag for ops to grep on.
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'reconcile_unexpected_gateway_charges' }),
        expect.any(String),
      );
    });

    it('fal>0 + gateway=0 (pre-gateway period or zero CH writes) → drift=100%, significant', async () => {
      // No events inserted into CH.
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '5.00' });
      expect(result.details.gatewayRecordedUsd).toBe('0');
      expect(result.details.eventCount).toBe(0);
      // drift = (5 - 0) / 5 × 100 = 100% → significant.
      expect(result.details.driftLevel).toBe('significant');
      expect(result.details.driftPercent).toBe('100.0000');
    });
  });

  describe('ClickHouse window contract', () => {
    it('excludes events OUTSIDE the UTC calendar day', async () => {
      // 1 event at the end of May 17 (excluded), 2 events on May
      // 18 (included), 1 event at start of May 19 (excluded — the
      // half-open [00:00:00, next 00:00:00) interval).
      await insertEvent(ch, { ts: '2026-05-17T23:59:59.999Z' });
      await insertEvent(ch, { ts: '2026-05-18T00:00:00.000Z' });
      await insertEvent(ch, { ts: '2026-05-18T23:59:59.999Z' });
      await insertEvent(ch, { ts: '2026-05-19T00:00:00.000Z' });

      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '0.050' });
      // Only 2 of the 4 events counted (May 18 ones).
      expect(result.details.eventCount).toBe(2);
      expect(result.details.gatewayRecordedUsd).toBe('0.05');
    });

    it('excludes non-billable statuses (queued, in_progress)', async () => {
      // 1 completed (counted) + 1 queued (excluded) + 1 in_progress (excluded).
      await insertEvent(ch, { ts: '2026-05-18T10:00:00.000Z', status: 'completed' });
      await insertEvent(ch, { ts: '2026-05-18T11:00:00.000Z', status: 'queued' });
      await insertEvent(ch, { ts: '2026-05-18T12:00:00.000Z', status: 'in_progress' });
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '0.025' });
      expect(result.details.eventCount).toBe(1);
      expect(result.details.gatewayRecordedUsd).toBe('0.025');
    });

    it('INCLUDES failed + timeout statuses (billable per §8.4)', async () => {
      // failed/timeout still consumed inference time at fal —
      // they ARE billable, gateway aggregate must count them.
      await insertEvent(ch, { ts: '2026-05-18T10:00:00.000Z', status: 'completed' });
      await insertEvent(ch, { ts: '2026-05-18T11:00:00.000Z', status: 'failed' });
      await insertEvent(ch, { ts: '2026-05-18T12:00:00.000Z', status: 'timeout' });
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '0.075' });
      expect(result.details.eventCount).toBe(3);
      expect(result.details.gatewayRecordedUsd).toBe('0.075');
    });

    it('includes upload events (endpoint=/v1/images/upload) — they contribute 0 today, naturally', async () => {
      // Upload events emit cost_usd=NULL today (free at fal's
      // storage tier). The query SUMs them as 0. If fal starts
      // billing for uploads, this row's cost_usd flips to a
      // value and gets aggregated without code change.
      await insertEvent(ch, { ts: '2026-05-18T10:00:00.000Z', status: 'completed' });
      await insertEvent(ch, {
        ts: '2026-05-18T11:00:00.000Z',
        endpoint: '/v1/images/upload',
        cost_usd: null,
      });
      const result = await job.run({ periodDate: '2026-05-18', falBilledUsd: '0.025' });
      // 2 events in window, sum is just the priced one.
      expect(result.details.eventCount).toBe(2);
      expect(result.details.gatewayRecordedUsd).toBe('0.025');
    });
  });

  describe('idempotency-with-history (re-run scenario)', () => {
    it('re-run overwrites parent columns, preserves previous in details.history[]', async () => {
      const ts = '2026-05-18T10:00:00.000Z';
      await insertEvent(ch, { ts });
      // First run: fal-billed $2.50, drift small.
      const first = await job.run({
        periodDate: '2026-05-18',
        falBilledUsd: '0.025',
        operatorNote: 'initial entry',
      });
      expect(first.details.overwroteExisting).toBe(false);
      expect(first.details.driftLevel).toBe('silent');

      // Re-run with CORRECTED value (operator fix). Same period.
      const second = await job.run({
        periodDate: '2026-05-18',
        falBilledUsd: '0.030',
        operatorNote: 'after fal support ticket #1234',
      });
      expect(second.details.overwroteExisting).toBe(true);
      // overwrite log fired with previous values for ops visibility.
      expect(logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'reconcile_overwrite',
          previousFalBilledUsd: '0.0250',
          newFalBilledUsd: '0.030',
        }),
        expect.any(String),
      );

      // Inspect persisted row: parent columns reflect the new
      // value; history[] has the previous snapshot.
      const row = await createBillingReconciliationRepo(db).findByPeriodDate('2026-05-18');
      expect(row?.falBilledUsd).toBe('0.0300');
      const history = row?.details.history;
      expect(history).toHaveLength(1);
      expect(history?.[0]).toMatchObject({
        fal_billed_usd: '0.0250',
        operator_note: 'initial entry',
      });

      // Third run — history grows by one more entry.
      await job.run({ periodDate: '2026-05-18', falBilledUsd: '0.035' });
      const finalRow = await createBillingReconciliationRepo(db).findByPeriodDate('2026-05-18');
      expect(finalRow?.details.history).toHaveLength(2);
    });
  });

  describe('ClickHouse failure (status=fail)', () => {
    it('returns status=fail when ClickHouse query throws', async () => {
      // Wire a mock ClickHouse client that throws on query() —
      // closing the real connection doesn't reliably error
      // subsequent queries because @clickhouse/client transparently
      // reconnects. The mock makes the failure path explicit.
      const throwingCh = {
        query: vi.fn(async () => {
          throw new Error('connection lost');
        }),
      } as unknown as typeof ch.client;
      const failJob = new ReconcileFromManualEntryJob({
        // Repo wraps the throwing CH client → ProviderError → the
        // job's catch returns status='fail'.
        statsRepo: createStatsRepo({ clickhouse: throwingCh }),
        billingReconciliationRepo: createBillingReconciliationRepo(db),
        logger,
        metrics,
      });
      const result = await failJob.run({ periodDate: '2026-05-18', falBilledUsd: '1.00' });
      expect(result.status).toBe('fail');
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'reconcile_clickhouse_query_failed' }),
        expect.any(String),
      );
    });
  });

  describe('details payload audit trail', () => {
    it('records source / entered_at / cli_version / operator_note', async () => {
      await insertEvent(ch, { ts: '2026-05-18T10:00:00.000Z' });
      await job.run({
        periodDate: '2026-05-18',
        falBilledUsd: '0.025',
        operatorNote: 'monthly close',
      });
      const row = await createBillingReconciliationRepo(db).findByPeriodDate('2026-05-18');
      expect(row?.details.source).toBe('manual_cli');
      expect(row?.details.cli_version).toBe('1.0.0-test');
      expect(row?.details.operator_note).toBe('monthly close');
      // ISO-8601 with millisecond precision.
      expect(row?.details.entered_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });
  });

  describe('persisted row shape', () => {
    it('upserts the row with all expected columns populated', async () => {
      await insertEvent(ch, { ts: '2026-05-18T10:00:00.000Z' });
      await job.run({ periodDate: '2026-05-18', falBilledUsd: '0.030' });

      const [row] = await db.db.select().from(billingReconciliation);
      expect(row?.periodDate).toBe('2026-05-18');
      expect(row?.falBilledUsd).toBe('0.0300');
      expect(row?.gatewayRecordedUsd).toBe('0.0250');
      expect(row?.driftLevel).toBe('significant'); // 16.67% > 5%
      expect(row?.orphanCount).toBe(0);
      expect(row?.createdAt).toBeInstanceOf(Date);
    });
  });
});
