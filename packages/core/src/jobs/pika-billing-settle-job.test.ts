import { type Clock, type ProjectId, type RequestId, ValidationError } from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import { ProviderRegistry, createFalOnlyRegistry } from '../providers/registry.js';
import type { QueueProvider, QueueStatusResult } from '../providers/types.js';
import type {
  RequestBillingRepo,
  RequestBillingRow,
} from '../repositories/request-billing-repo.js';
import type {
  PendingChargeRequest,
  RecordProviderChargeInput,
  RequestsRepo,
} from '../repositories/requests-repo.js';
import { WORKER_DEFAULTS } from './defaults.js';
import { PikaBillingSettleJob } from './pika-billing-settle-job.js';

/**
 * Unit tests for `PikaBillingSettleJob` — the re-read loop for Pika
 * charges that were not durable on the terminal poll.
 *
 * Three assertions here are money-critical rather than merely
 * behavioural, and are the regression net for any refactor:
 *
 * 1. `charge_micro_usd: 0` is a REAL settled charge (failed job,
 *    disabled billing, $0 quote). Treating it as "missing" would defer
 *    it forever and eventually abandon a charge we actually know.
 * 2. The ClickHouse insert happens BEFORE the Postgres mark — a crash
 *    between them must re-sync, and the ReplacingMergeTree dedups.
 * 3. Abandonment writes NO `request_billing` row. We do not know what
 *    the job cost; inventing a number corrupts reconciliation.
 */

const NOW = new Date('2026-06-01T12:00:00.000Z');
const COMPLETED_AT = new Date('2026-06-01T11:59:58.000Z');
const PIKA_ENV_KEY = 'pika-env-key';
const fixedClock: Clock = { now: () => NOW };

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

function pendingRow(n: number, over: Partial<PendingChargeRequest> = {}): PendingChargeRequest {
  return {
    id: `req-id-${n}` as RequestId,
    externalId: `pika-job-${n}`,
    projectId: `proj-${n}` as ProjectId,
    projectName: `Project ${n}`,
    model: 'pika/v2.2/text-to-video',
    provider: 'pika',
    statusUrl: `https://api.pika.art/v1/media/jobs/pika-job-${n}`,
    completedAt: COMPLETED_AT,
    billingAttempts: 0,
    billingState: 'pending',
    chargeMicroUsd: null,
    ...over,
  };
}

/** Terminal poll envelope carrying (or omitting) the inline charge. */
function pollResult(charge?: QueueStatusResult['charge']): QueueStatusResult {
  if (charge === undefined) return { status: 'completed', metrics: {} };
  return { status: 'completed', metrics: {}, charge };
}

function statusUrlOf(n: number): string {
  return pendingRow(n).statusUrl;
}

interface Mocks {
  requestsRepo: {
    findPendingProviderCharges: ReturnType<typeof vi.fn>;
    recordProviderCharge: ReturnType<typeof vi.fn>;
    markBilledSynced: ReturnType<typeof vi.fn>;
  };
  billingRepo: { insertMany: ReturnType<typeof vi.fn> };
  provider: { pollStatus: ReturnType<typeof vi.fn> };
  metrics: ReturnType<typeof makeMetrics>;
  logger: ReturnType<typeof makeLogger>;
  /** Ordered trace of the money-critical writes — see the crash-safety test. */
  order: string[];
}

function makeJob(
  opts: {
    pending?: PendingChargeRequest[];
    /** Poll outcome keyed by statusUrl; an `Error` is thrown from pollStatus. */
    polls?: Record<string, QueueStatusResult | Error>;
    selectThrows?: boolean;
    batchLimit?: number;
    maxAttempts?: number;
    /** Override to exercise the "no `pika` binding" constructor guard. */
    registry?: ProviderRegistry;
  } = {},
): { job: PikaBillingSettleJob; mocks: Mocks } {
  const pending = opts.pending ?? [];
  const polls = opts.polls ?? {};
  const order: string[] = [];

  const requestsRepo = {
    findPendingProviderCharges: vi.fn(async () => {
      if (opts.selectThrows) throw new Error('db down');
      return pending;
    }),
    recordProviderCharge: vi.fn(async (_input: RecordProviderChargeInput) => {
      order.push('record_charge');
    }),
    markBilledSynced: vi.fn(async () => {
      order.push('mark_synced');
    }),
  };
  const billingRepo = {
    insertMany: vi.fn(async () => {
      order.push('clickhouse_insert');
    }),
  };
  const provider = {
    // Realistic: the job re-reads one job at a time by its status URL.
    // Unlisted URLs default to `pending` — the state a row is in when it
    // reached this job at all.
    pollStatus: vi.fn(async (input: { apiKey: string; statusUrl: string }) => {
      const outcome = polls[input.statusUrl] ?? pollResult({ state: 'pending' });
      if (outcome instanceof Error) throw outcome;
      return outcome;
    }),
    submit: vi.fn(),
    fetchResult: vi.fn(),
  };
  const metrics = makeMetrics();
  const logger = makeLogger();

  const registry =
    opts.registry ??
    new ProviderRegistry(
      new Map([
        [
          'pika',
          {
            provider: provider as unknown as QueueProvider,
            defaultApiKey: PIKA_ENV_KEY,
          },
        ],
      ]),
    );

  const job = new PikaBillingSettleJob({
    requestsRepo: requestsRepo as unknown as RequestsRepo,
    billingRepo: billingRepo as unknown as RequestBillingRepo,
    providers: registry,
    clock: fixedClock,
    logger: logger as unknown as Logger,
    metrics: metrics as unknown as MetricsRecorder,
    batchLimit: opts.batchLimit,
    maxAttempts: opts.maxAttempts,
  });

  return { job, mocks: { requestsRepo, billingRepo, provider, metrics, logger, order } };
}

function insertedRows(mocks: Mocks, call = 0): RequestBillingRow[] {
  return mocks.billingRepo.insertMany.mock.calls[call]?.[0] as RequestBillingRow[];
}

function chargeCall(mocks: Mocks, call = 0): RecordProviderChargeInput {
  return mocks.requestsRepo.recordProviderCharge.mock.calls[call]?.[0] as RecordProviderChargeInput;
}

describe('PikaBillingSettleJob — charge already settled inline (the common case)', () => {
  it('writes ClickHouse from the stored amount WITHOUT re-polling Pika', async () => {
    // A charge that came back `settled` on the very first terminal poll is
    // stored on the requests row with nextAttemptAt = NULL. It still owes
    // the ClickHouse write — and re-reading it from Pika would be a wasted
    // API call on every completed request.
    const { job, mocks } = makeJob({
      pending: [
        pendingRow(1, {
          billingState: 'settled',
          chargeMicroUsd: 1_234_567,
          billingAttempts: 0,
        }),
      ],
    });

    const result = await job.run();

    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    expect(insertedRows(mocks)[0]).toMatchObject({
      falCostUsd: '1.234567000',
      falRequestId: 'pika-job-1',
      provider: 'pika',
      chargeSource: 'pika_inline',
    });
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledWith(['req-id-1']);
    expect(result).toMatchObject({ status: 'success', details: { settled: 1 } });
  });

  it('treats a stored 0 as a real settled charge, not a missing one', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: 'settled', chargeMicroUsd: 0 })],
    });

    await job.run();

    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('0.000000000');
  });

  it('re-polls when the state is settled but no amount was stored', async () => {
    // Defensive: `settled` without an amount is not usable, so the job must
    // fall back to reading it rather than writing a NULL cost.
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: 'settled', chargeMicroUsd: null })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 99 }) },
    });

    await job.run();

    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(1);
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('0.000099000');
  });

  it('re-polls a terminal row whose charge was never recorded at all', async () => {
    // state NULL + nextAttempt NULL — the route died (or its best-effort
    // charge write failed) between the terminal poll and recordProviderCharge.
    // This row is why the scan includes NULL next-attempt: without it the
    // spend would be lost silently.
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: null, chargeMicroUsd: null })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 2_000_000 }) },
    });

    const result = await job.run();

    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(1);
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('2.000000000');
    expect(result).toMatchObject({ status: 'success', details: { settled: 1 } });
  });
});

describe('PikaBillingSettleJob — construction', () => {
  it('refuses to construct when the registry has no `pika` binding', () => {
    const falOnly = createFalOnlyRegistry(
      { submit: vi.fn(), pollStatus: vi.fn(), fetchResult: vi.fn() } as unknown as QueueProvider,
      'fal-key',
    );
    expect(() => makeJob({ registry: falOnly })).toThrow(ValidationError);
    expect(() => makeJob({ registry: falOnly })).toThrow(/`pika` binding/);
  });

  it('rejects a non-positive or non-integer batchLimit', () => {
    expect(() => makeJob({ batchLimit: 0 })).toThrow(ValidationError);
    expect(() => makeJob({ batchLimit: -1 })).toThrow(ValidationError);
    expect(() => makeJob({ batchLimit: 1.5 })).toThrow(/batchLimit must be a positive integer/);
  });

  it('rejects a non-positive or non-integer maxAttempts', () => {
    expect(() => makeJob({ maxAttempts: 0 })).toThrow(ValidationError);
    expect(() => makeJob({ maxAttempts: -3 })).toThrow(ValidationError);
    expect(() => makeJob({ maxAttempts: 2.5 })).toThrow(/maxAttempts must be a positive integer/);
  });

  it('accepts the defaults and uses them for the scan', async () => {
    const { job, mocks } = makeJob({ pending: [] });
    await job.run();
    expect(mocks.requestsRepo.findPendingProviderCharges).toHaveBeenCalledWith({
      provider: 'pika',
      dueBefore: NOW,
      limit: WORKER_DEFAULTS.pikaSettleBatchLimit,
    });
  });
});

describe('PikaBillingSettleJob — scan outcomes', () => {
  it('skips when nothing is due, and never touches the provider', async () => {
    const { job, mocks } = makeJob({ pending: [] });
    const result = await job.run();

    expect(result.status).toBe('skipped');
    expect(result.details).toMatchObject({ reason: 'nothing_to_do', scanned: 0 });
    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
    expect(mocks.requestsRepo.markBilledSynced).not.toHaveBeenCalled();
    expect(mocks.metrics.inc).not.toHaveBeenCalled();
  });

  it('fails (select_failed) when findPendingProviderCharges throws', async () => {
    const { job, mocks } = makeJob({ selectThrows: true });
    const result = await job.run();

    expect(result.status).toBe('fail');
    expect(result.details).toMatchObject({ reason: 'select_failed', scanned: 0 });
    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'pika_settle_select_failed' }),
      expect.stringContaining('findPendingProviderCharges threw'),
    );
  });
});

describe('PikaBillingSettleJob — settled charges', () => {
  it('writes the exact micro-USD charge to ClickHouse and resolves the row', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 1_234_567 }) },
    });
    const result = await job.run();

    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({
      scanned: 1,
      settled: 1,
      deferred: 0,
      abandoned: 0,
      error: 0,
    });

    const rows = insertedRows(mocks);
    expect(mocks.billingRepo.insertMany).toHaveBeenCalledTimes(1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      // micro-USD / 1e6, rendered for a Decimal(18,9) column.
      falCostUsd: '1.234567000',
      falRequestId: 'pika-job-1',
      projectId: 'proj-1',
      projectName: 'Project 1',
      // fal writes the MODEL id into request_billing.endpoint
      // (BillingEvent.endpointId, e.g. `fal-ai/flux/dev`), so pika must
      // too — an HTTP route here would make the column mean two different
      // things per provider and break any GROUP BY endpoint.
      endpoint: 'pika/v2.2/text-to-video',
      provider: 'pika',
      chargeSource: 'pika_inline',
      billedAt: COMPLETED_AT.toISOString(),
    });
    // Pika reports one lump charge — no per-unit breakdown to record.
    expect(rows[0]?.outputUnits).toBeNull();
    expect(rows[0]?.unitPrice).toBeNull();
    expect(rows[0]?.percentDiscount).toBeNull();

    expect(chargeCall(mocks)).toMatchObject({
      id: 'req-id-1',
      state: 'settled',
      microUsd: 1_234_567,
      nextAttemptAt: null,
    });
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledWith(['req-id-1']);
    expect(mocks.metrics.inc).toHaveBeenCalledWith('worker_pika_settle_outcomes_total', {
      outcome: 'settled',
    });
  });

  it('treats a 0 micro-USD charge as REAL — writes 0.000000000 and settles', async () => {
    // A failed job collects nothing; a completed one reads 0 when billing
    // is disabled or the quote was $0. Deferring this would abandon a
    // charge we actually know.
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 0 }) },
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ scanned: 1, settled: 1, deferred: 0 });
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('0.000000000');
    expect(chargeCall(mocks)).toMatchObject({ state: 'settled', microUsd: 0, nextAttemptAt: null });
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledWith(['req-id-1']);
    expect(mocks.metrics.inc).toHaveBeenCalledWith('worker_pika_settle_outcomes_total', {
      outcome: 'settled',
    });
  });

  it('writes ClickHouse BEFORE the Postgres mark (crash between them re-syncs)', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 500_000 }) },
    });
    await job.run();

    expect(mocks.order).toEqual(['clickhouse_insert', 'record_charge', 'mark_synced']);
    expect(mocks.order.indexOf('clickhouse_insert')).toBeLessThan(
      mocks.order.indexOf('mark_synced'),
    );
  });

  it('polls through the `pika` binding with the registry env key and the row status URL', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 1 }) },
    });
    await job.run();

    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(1);
    expect(mocks.provider.pollStatus).toHaveBeenCalledWith({
      apiKey: PIKA_ENV_KEY,
      statusUrl: statusUrlOf(1),
    });
  });
});

describe('PikaBillingSettleJob — deferred charges', () => {
  it('defers a `pending` charge ~1s out without writing ClickHouse', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'pending' }) },
    });
    const result = await job.run();

    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 1, settled: 0, deferred: 1 });
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
    expect(mocks.requestsRepo.markBilledSynced).not.toHaveBeenCalled();

    const call = chargeCall(mocks);
    expect(call).toMatchObject({ id: 'req-id-1', state: 'pending', incrementAttempts: true });
    expect(call.nextAttemptAt?.toISOString()).toBe('2026-06-01T12:00:01.000Z');
    expect(call.microUsd).toBeUndefined();
    expect(mocks.metrics.inc).toHaveBeenCalledWith('worker_pika_settle_outcomes_total', {
      outcome: 'deferred',
    });
  });

  it('defers an `unavailable` charge ~30s out (Pika retries no sooner)', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'unavailable' }) },
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ scanned: 1, deferred: 1 });
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();

    const call = chargeCall(mocks);
    expect(call).toMatchObject({ state: 'unavailable', incrementAttempts: true });
    expect(call.nextAttemptAt?.toISOString()).toBe('2026-06-01T12:00:30.000Z');
  });

  it('defers as `pending` when the poll carries no billing block at all', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult(undefined) },
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ scanned: 1, deferred: 1 });
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();

    const call = chargeCall(mocks);
    expect(call).toMatchObject({ state: 'pending', incrementAttempts: true });
    expect(call.nextAttemptAt?.toISOString()).toBe('2026-06-01T12:00:01.000Z');
  });

  it('defers a `settled` state that carries no amount (nothing to write)', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled' }) },
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ scanned: 1, settled: 0, deferred: 1 });
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
    expect(chargeCall(mocks).nextAttemptAt?.toISOString()).toBe('2026-06-01T12:00:01.000Z');
  });
});

describe('PikaBillingSettleJob — abandonment', () => {
  it('abandons a row at maxAttempts WITHOUT polling and WITHOUT a billing row', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 3,
      pending: [pendingRow(1, { billingAttempts: 3, billingState: 'unavailable' })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 999 }) },
    });
    const result = await job.run();

    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 1, settled: 0, deferred: 0, abandoned: 1 });

    // Never asked Pika again...
    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    // ...and never invented a cost.
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();

    expect(chargeCall(mocks)).toMatchObject({
      id: 'req-id-1',
      state: 'unavailable',
      nextAttemptAt: null,
    });
    expect(chargeCall(mocks).incrementAttempts).toBeUndefined();
    // Still marked billing-resolved so it leaves the scan forever.
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledWith(['req-id-1']);
    expect(mocks.order).toEqual(['record_charge', 'mark_synced']);

    // Real lost spend — must be error level, not a quiet counter bump.
    expect(mocks.logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'pika_charge_abandoned', requestId: 'req-id-1' }),
      expect.stringContaining('abandoning'),
    );
    expect(mocks.metrics.inc).toHaveBeenCalledWith('worker_pika_settle_outcomes_total', {
      outcome: 'abandoned',
    });
  });

  it('abandons past maxAttempts and falls back to `unavailable` with no last state', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 2,
      pending: [pendingRow(1, { billingAttempts: 7, billingState: null })],
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ abandoned: 1 });
    expect(chargeCall(mocks)).toMatchObject({ state: 'unavailable', nextAttemptAt: null });
  });

  it('still processes a row one attempt short of the cap', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 3,
      pending: [pendingRow(1, { billingAttempts: 2 })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 2_000_000 }) },
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ settled: 1, abandoned: 0 });
    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(1);
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('2.000000000');
  });
});

describe('PikaBillingSettleJob — per-row isolation', () => {
  it('catches a row error, keeps going, and reports partial', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1), pendingRow(2), pendingRow(3)],
      polls: {
        [statusUrlOf(1)]: new Error('pika unreachable'),
        [statusUrlOf(2)]: pollResult({ state: 'settled', microUsd: 3_000_000 }),
        [statusUrlOf(3)]: pollResult({ state: 'unavailable' }),
      },
    });
    const result = await job.run();

    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({
      scanned: 3,
      settled: 1,
      deferred: 1,
      abandoned: 0,
      error: 1,
    });

    // The failing row did not abort the tick — rows 2 and 3 still ran.
    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(3);
    expect(insertedRows(mocks)).toHaveLength(1);
    expect(insertedRows(mocks)[0]?.falRequestId).toBe('pika-job-2');
    // The errored row keeps its schedule untouched — retried next tick.
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledTimes(1);
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledWith(['req-id-2']);

    expect(mocks.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'pika_settle_row_error', requestId: 'req-id-1' }),
      expect.stringContaining('per-row error'),
    );
  });

  it('counts a ClickHouse-insert failure as a row error, not a lost settle', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1)],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 10 }) },
    });
    mocks.billingRepo.insertMany.mockRejectedValueOnce(new Error('ch down'));
    const result = await job.run();

    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({ scanned: 1, settled: 0, error: 1 });
    // Not marked resolved — the row comes back on the next tick.
    expect(mocks.requestsRepo.markBilledSynced).not.toHaveBeenCalled();
  });

  it('emits exactly one outcome counter per scanned row, with the row-specific label', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 4,
      pending: [pendingRow(1), pendingRow(2), pendingRow(3, { billingAttempts: 4 }), pendingRow(4)],
      polls: {
        [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 1 }),
        [statusUrlOf(2)]: pollResult({ state: 'pending' }),
        [statusUrlOf(4)]: new Error('boom'),
      },
    });
    await job.run();

    const outcomes = mocks.metrics.inc.mock.calls.map((c) => [c[0], c[1]]);
    expect(outcomes).toEqual([
      ['worker_pika_settle_outcomes_total', { outcome: 'settled' }],
      ['worker_pika_settle_outcomes_total', { outcome: 'deferred' }],
      ['worker_pika_settle_outcomes_total', { outcome: 'abandoned' }],
      ['worker_pika_settle_outcomes_total', { outcome: 'error' }],
    ]);
  });

  it('honours an explicit batchLimit on the scan query', async () => {
    const { job, mocks } = makeJob({ batchLimit: 7, pending: [] });
    await job.run();
    expect(mocks.requestsRepo.findPendingProviderCharges).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'pika', limit: 7 }),
    );
  });
});
