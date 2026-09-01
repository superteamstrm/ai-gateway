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

describe('PikaBillingSettleJob — the retry ladder across successive ticks', () => {
  /**
   * Replays what `recordProviderCharge` does to the row in Postgres
   * (requests-repo: state overwritten, amount written ONLY when one was
   * reported, `billing_attempts + 1` only under `incrementAttempts`).
   * The repo mock records calls but holds no state, so a multi-tick
   * ladder has to be replayed onto the row exactly as the UPDATE would.
   */
  function applyChargeUpdate(
    row: PendingChargeRequest,
    input: RecordProviderChargeInput,
  ): PendingChargeRequest {
    return {
      ...row,
      billingState: input.state,
      ...(input.microUsd !== undefined ? { chargeMicroUsd: input.microUsd } : {}),
      billingAttempts:
        input.incrementAttempts === true ? row.billingAttempts + 1 : row.billingAttempts,
    };
  }

  it('bumps billing_attempts by exactly one per tick while the read stays `pending`', async () => {
    let row: PendingChargeRequest = pendingRow(1, { billingAttempts: 0 });
    const rows: PendingChargeRequest[] = [row];
    const { job, mocks } = makeJob({
      maxAttempts: 20,
      pending: rows,
      polls: { [statusUrlOf(1)]: pollResult({ state: 'pending' }) },
    });

    for (let tick = 0; tick < 4; tick += 1) {
      const result = await job.run();
      expect(result.details, `tick ${tick}`).toMatchObject({ scanned: 1, deferred: 1, settled: 0 });

      const call = chargeCall(mocks, tick);
      expect(call, `tick ${tick}`).toMatchObject({
        id: 'req-id-1',
        state: 'pending',
        incrementAttempts: true,
      });
      // Fixed clock: the assertion is the OFFSET Pika documents for
      // `pending` (~1s), re-derived from scratch on every tick.
      expect(call.nextAttemptAt?.getTime(), `tick ${tick}`).toBe(NOW.getTime() + 1_000);

      row = applyChargeUpdate(row, call);
      rows[0] = row;
      // Exactly +1. Never +0 (the row would spin until the heat death of
      // the scan) and never +2 (it would burn the attempt budget at
      // double rate and abandon real spend early).
      expect(row.billingAttempts, `tick ${tick}`).toBe(tick + 1);
    }

    expect(mocks.requestsRepo.recordProviderCharge).toHaveBeenCalledTimes(4);
    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(4);
    // Nothing durable was ever observed, so nothing may be written or
    // resolved along the way.
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
    expect(mocks.requestsRepo.markBilledSynced).not.toHaveBeenCalled();
    expect(row.chargeMicroUsd).toBeNull();
  });

  it('uses the cadence of the state observed on THIS tick — pending/unavailable/pending is 1s/30s/1s', async () => {
    let row: PendingChargeRequest = pendingRow(1, { billingAttempts: 0 });
    const rows: PendingChargeRequest[] = [row];
    const polls: Record<string, QueueStatusResult | Error> = {
      [statusUrlOf(1)]: pollResult({ state: 'pending' }),
    };
    const { job, mocks } = makeJob({ maxAttempts: 20, pending: rows, polls });

    const observed = ['pending', 'unavailable', 'pending'] as const;
    const cadenceMs = { pending: 1_000, unavailable: 30_000 } as const;

    for (const [tick, state] of observed.entries()) {
      polls[statusUrlOf(1)] = pollResult({ state });
      await job.run();

      const call = chargeCall(mocks, tick);
      // Both the recorded state and the delay track the CURRENT read.
      // A sticky 30s after one `unavailable` would stretch a sub-second
      // `pending` retry 30x; a sticky 1s would hammer Pika's billing
      // read faster than it documents as safe.
      expect(call.state, `tick ${tick}`).toBe(state);
      expect(call.nextAttemptAt?.getTime(), `tick ${tick}`).toBe(NOW.getTime() + cadenceMs[state]);

      row = applyChargeUpdate(row, call);
      rows[0] = row;
      expect(row.billingAttempts, `tick ${tick}`).toBe(tick + 1);
    }

    // The stored state followed the last read back down to `pending`.
    expect(row.billingState).toBe('pending');
    expect(row.billingAttempts).toBe(3);
    // Every tick re-read: an `unavailable` row never short-circuits.
    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(3);
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
  });

  it('stops the ladder the moment Pika settles, writing the charge exactly once', async () => {
    let row: PendingChargeRequest = pendingRow(1, { billingAttempts: 0 });
    const rows: PendingChargeRequest[] = [row];
    const polls: Record<string, QueueStatusResult | Error> = {
      [statusUrlOf(1)]: pollResult({ state: 'pending' }),
    };
    const { job, mocks } = makeJob({ maxAttempts: 20, pending: rows, polls });

    // Two deferred ticks...
    for (const tick of [0, 1]) {
      await job.run();
      row = applyChargeUpdate(row, chargeCall(mocks, tick));
      rows[0] = row;
    }
    expect(row.billingAttempts).toBe(2);
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();

    // ...then it lands.
    polls[statusUrlOf(1)] = pollResult({ state: 'settled', microUsd: 3_500_000 });
    const result = await job.run();

    expect(result.details).toMatchObject({ scanned: 1, settled: 1, deferred: 0 });
    expect(mocks.billingRepo.insertMany).toHaveBeenCalledTimes(1);
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('3.500000000');
    expect(chargeCall(mocks, 2)).toMatchObject({
      state: 'settled',
      microUsd: 3_500_000,
      nextAttemptAt: null,
    });
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledTimes(1);
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledWith(['req-id-1']);

    row = applyChargeUpdate(row, chargeCall(mocks, 2));
    expect(row.billingState).toBe('settled');
    expect(row.chargeMicroUsd).toBe(3_500_000);
  });
});

describe('PikaBillingSettleJob — the abandonment boundary', () => {
  it('still polls and can settle at exactly maxAttempts - 1', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 5,
      pending: [pendingRow(1, { billingAttempts: 4 })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 750_000 }) },
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ scanned: 1, settled: 1, abandoned: 0 });
    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(1);
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('0.750000000');
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('abandons at exactly maxAttempts: no poll, no billing row, marked resolved, logged for an operator', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 5,
      pending: [pendingRow(1, { billingAttempts: 5, billingState: 'pending' })],
      // Would settle if it were read — proving the guard fires FIRST.
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 8_000_000 }) },
    });
    const result = await job.run();

    expect(result).toMatchObject({ status: 'success', details: { scanned: 1, abandoned: 1 } });
    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledWith(['req-id-1']);
    expect(mocks.order).toEqual(['record_charge', 'mark_synced']);

    // The operator's only handle on real lost spend is this log line —
    // every id they would grep for has to be on it.
    expect(mocks.logger.error).toHaveBeenCalledTimes(1);
    const [payload, message] = mocks.logger.error.mock.calls[0] ?? [];
    expect(payload).toMatchObject({
      event: 'pika_charge_abandoned',
      requestId: 'req-id-1',
      externalId: 'pika-job-1',
      projectId: 'proj-1',
      attempts: 5,
      lastState: 'pending',
    });
    expect(message).toContain('abandoning');
    expect(mocks.metrics.inc).toHaveBeenCalledWith('worker_pika_settle_outcomes_total', {
      outcome: 'abandoned',
    });
  });

  it('abandons above maxAttempts too, and keeps the log payload complete', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 5,
      pending: [pendingRow(2, { billingAttempts: 41, billingState: 'unavailable' })],
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ scanned: 1, abandoned: 1, settled: 0, error: 0 });
    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledWith(['req-id-2']);
    expect(mocks.logger.error.mock.calls[0]?.[0]).toMatchObject({
      event: 'pika_charge_abandoned',
      requestId: 'req-id-2',
      externalId: 'pika-job-2',
      projectId: 'proj-2',
      attempts: 41,
    });
  });

  it('is exhaustive around the cap: below polls, at-or-above abandons', async () => {
    const maxAttempts = 5;
    const cases: ReadonlyArray<{ attempts: number; outcome: 'settled' | 'abandoned' }> = [
      { attempts: 0, outcome: 'settled' },
      { attempts: 3, outcome: 'settled' },
      { attempts: 4, outcome: 'settled' },
      { attempts: 5, outcome: 'abandoned' },
      { attempts: 6, outcome: 'abandoned' },
      { attempts: 500, outcome: 'abandoned' },
    ];

    for (const { attempts, outcome } of cases) {
      const { job, mocks } = makeJob({
        maxAttempts,
        pending: [pendingRow(1, { billingAttempts: attempts })],
        polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 42 }) },
      });
      const result = await job.run();

      const polled = outcome === 'settled' ? 1 : 0;
      expect(result.details, `attempts=${attempts}`).toMatchObject({ scanned: 1, [outcome]: 1 });
      expect(mocks.provider.pollStatus.mock.calls.length, `attempts=${attempts}`).toBe(polled);
      expect(mocks.billingRepo.insertMany.mock.calls.length, `attempts=${attempts}`).toBe(polled);
      // Either way the row leaves the scan — abandoned rows must not be
      // re-read forever, settled ones are done.
      expect(mocks.requestsRepo.markBilledSynced, `attempts=${attempts}`).toHaveBeenCalledWith([
        'req-id-1',
      ]);
      expect(mocks.logger.error.mock.calls.length, `attempts=${attempts}`).toBe(1 - polled);
    }
  });

  it('applies WORKER_DEFAULTS.pikaSettleMaxAttempts when none is configured', async () => {
    const cap = WORKER_DEFAULTS.pikaSettleMaxAttempts;

    const below = makeJob({
      pending: [pendingRow(1, { billingAttempts: cap - 1 })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 5 }) },
    });
    expect((await below.job.run()).details).toMatchObject({ settled: 1, abandoned: 0 });
    expect(below.mocks.provider.pollStatus).toHaveBeenCalledTimes(1);

    const at = makeJob({
      pending: [pendingRow(1, { billingAttempts: cap })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 5 }) },
    });
    expect((await at.job.run()).details).toMatchObject({ settled: 0, abandoned: 1 });
    expect(at.mocks.provider.pollStatus).not.toHaveBeenCalled();
  });
});

describe('PikaBillingSettleJob — Decimal(18,9) rendering of micro-USD', () => {
  // The ClickHouse column is Decimal(18,9). A value with fewer than nine
  // decimals, or one in scientific notation, is not a Decimal literal —
  // ClickHouse would reject the insert or coerce it, and either way the
  // charge is wrong. Both paths (stored amount, freshly polled amount)
  // must render identically.
  const cases: ReadonlyArray<readonly [number, string]> = [
    [1, '0.000001000'],
    [123, '0.000123000'],
    [999_999, '0.999999000'],
    [1_000_000, '1.000000000'],
    [9_000_000_000, '9000.000000000'],
  ];

  it('renders the stored-charge path with exactly nine decimals and no exponent', async () => {
    for (const [microUsd, expected] of cases) {
      const { job, mocks } = makeJob({
        pending: [pendingRow(1, { billingState: 'settled', chargeMicroUsd: microUsd })],
      });
      await job.run();

      const value = insertedRows(mocks)[0]?.falCostUsd;
      expect(value, `${microUsd} micro-USD`).toBe(expected);
      expect(value, `${microUsd} micro-USD`).toMatch(/^\d+\.\d{9}$/);
      expect(value, `${microUsd} micro-USD`).not.toMatch(/e/i);
      expect(value?.split('.')[1], `${microUsd} micro-USD`).toHaveLength(9);
    }
  });

  it('renders the polled-charge path identically', async () => {
    for (const [microUsd, expected] of cases) {
      const { job, mocks } = makeJob({
        pending: [pendingRow(1)],
        polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd }) },
      });
      await job.run();

      const value = insertedRows(mocks)[0]?.falCostUsd;
      expect(value, `${microUsd} micro-USD`).toBe(expected);
      expect(value, `${microUsd} micro-USD`).not.toMatch(/e/i);
    }
  });

  it('keeps nine decimals at the top of the safe-integer range', async () => {
    const { job, mocks } = makeJob({
      pending: [
        pendingRow(1, { billingState: 'settled', chargeMicroUsd: Number.MAX_SAFE_INTEGER }),
      ],
    });
    await job.run();

    const value = insertedRows(mocks)[0]?.falCostUsd;
    expect(value).toBe('9007199254.740991000');
    expect(value).toMatch(/^\d+\.\d{9}$/);
    expect(value).not.toMatch(/e/i);
  });
});

describe('PikaBillingSettleJob — partial failure isolation inside one batch', () => {
  /** Makes the ClickHouse insert fail for exactly one row of the batch. */
  function failInsertFor(mocks: Mocks, falRequestId: string): void {
    mocks.billingRepo.insertMany.mockImplementation(async (...args: unknown[]) => {
      const [batch] = args as [readonly RequestBillingRow[]];
      if (batch[0]?.falRequestId === falRequestId) {
        throw new Error(`clickhouse insert failed for ${falRequestId}`);
      }
      mocks.order.push('clickhouse_insert');
    });
  }

  it('settles the good rows, counts the bad ones, and never marks a failed row resolved', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1), pendingRow(2), pendingRow(3), pendingRow(4)],
      polls: {
        [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 1_500_000 }),
        [statusUrlOf(2)]: new Error('pika 503'),
        [statusUrlOf(3)]: pollResult({ state: 'settled', microUsd: 250_000 }),
        // 0 is a real charge — the last good row also proves the $0 case
        // survives being sandwiched between two failures.
        [statusUrlOf(4)]: pollResult({ state: 'settled', microUsd: 0 }),
      },
    });
    failInsertFor(mocks, 'pika-job-3');

    const result = await job.run();

    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({
      scanned: 4,
      settled: 2,
      deferred: 0,
      abandoned: 0,
      error: 2,
    });

    // Every row was attempted — a throw on row 2 did not abort rows 3-4.
    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(4);

    // Only rows 1 and 4 reached ClickHouse successfully; row 3's insert
    // was attempted and threw, row 2 never got that far.
    expect(mocks.billingRepo.insertMany).toHaveBeenCalledTimes(3);
    expect(insertedRows(mocks, 0)[0]?.falCostUsd).toBe('1.500000000');
    expect(insertedRows(mocks, 1)[0]?.falRequestId).toBe('pika-job-3');
    expect(insertedRows(mocks, 2)[0]?.falCostUsd).toBe('0.000000000');

    // THE money assertion: the two failed rows are not marked resolved,
    // so they come back on the next tick instead of vanishing unbilled.
    const marked = mocks.requestsRepo.markBilledSynced.mock.calls.flatMap(
      (c) => c[0] as RequestId[],
    );
    expect(marked).toEqual(['req-id-1', 'req-id-4']);
    expect(marked).not.toContain('req-id-2');
    expect(marked).not.toContain('req-id-3');

    // Nor is their billing state or schedule touched — a `settled` mark
    // on row 3 would strand a charge ClickHouse never received.
    const recorded = mocks.requestsRepo.recordProviderCharge.mock.calls.map(
      (c) => (c[0] as RecordProviderChargeInput).id,
    );
    expect(recorded).toEqual(['req-id-1', 'req-id-4']);

    expect(mocks.logger.warn).toHaveBeenCalledTimes(2);
    expect(mocks.logger.warn.mock.calls.map((c) => c[0]?.requestId)).toEqual([
      'req-id-2',
      'req-id-3',
    ]);
    for (const call of mocks.logger.warn.mock.calls) {
      expect(call[0]).toMatchObject({ event: 'pika_settle_row_error' });
    }
    expect(mocks.logger.error).not.toHaveBeenCalled();
  });

  it('reports partial even when only the LAST row of the batch fails', async () => {
    // Ordering matters: a counter incremented before the loop finishes
    // must still be visible in the returned details.
    const { job, mocks } = makeJob({
      pending: [pendingRow(1), pendingRow(2)],
      polls: {
        [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 10 }),
        [statusUrlOf(2)]: new Error('pika unreachable'),
      },
    });
    const result = await job.run();

    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({ scanned: 2, settled: 1, error: 1 });
    expect(mocks.requestsRepo.markBilledSynced).toHaveBeenCalledTimes(1);
  });
});

describe('PikaBillingSettleJob — crash safety on the stored-charge path', () => {
  it('writes ClickHouse BEFORE the Postgres mark even though Pika is never polled', async () => {
    // The no-poll branch takes a different route into the same writes, so
    // it needs its own ordering proof: a crash between the two must leave
    // the row re-scannable, and the ReplacingMergeTree dedups the repeat.
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: 'settled', chargeMicroUsd: 640_000 })],
    });
    await job.run();

    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    expect(mocks.order).toEqual(['clickhouse_insert', 'record_charge', 'mark_synced']);
    expect(mocks.order.indexOf('clickhouse_insert')).toBeLessThan(
      mocks.order.indexOf('mark_synced'),
    );
  });

  it('leaves the stored-charge row unmarked when the ClickHouse write fails', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: 'settled', chargeMicroUsd: 640_000 })],
    });
    mocks.billingRepo.insertMany.mockRejectedValueOnce(new Error('ch down'));

    const result = await job.run();

    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({ scanned: 1, settled: 0, error: 1 });
    // No mark, and no state write either — the row is exactly as it was.
    expect(mocks.order).toEqual([]);
    expect(mocks.requestsRepo.markBilledSynced).not.toHaveBeenCalled();
    expect(mocks.requestsRepo.recordProviderCharge).not.toHaveBeenCalled();
  });

  it('preserves the same ordering for every row of a multi-row batch', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: 'settled', chargeMicroUsd: 1 }), pendingRow(2)],
      polls: { [statusUrlOf(2)]: pollResult({ state: 'settled', microUsd: 2 }) },
    });
    await job.run();

    expect(mocks.order).toEqual([
      'clickhouse_insert',
      'record_charge',
      'mark_synced',
      'clickhouse_insert',
      'record_charge',
      'mark_synced',
    ]);
  });
});

describe('PikaBillingSettleJob — a stored amount is authoritative only under `settled`', () => {
  it('re-polls an `unavailable` row that already carries an amount', async () => {
    // `unavailable` means Pika's own billing read failed — it says
    // NOTHING about the charge, so an amount sitting under it is stale
    // guesswork, not a value to bill. Only `settled` + amount may
    // short-circuit the poll.
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: 'unavailable', chargeMicroUsd: 4_242_424 })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 7_000_000 }) },
    });
    await job.run();

    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(1);
    // The FRESH amount is billed, not the stale stored one.
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('7.000000000');
    expect(insertedRows(mocks)[0]?.falCostUsd).not.toBe('4.242424000');
    expect(chargeCall(mocks)).toMatchObject({
      state: 'settled',
      microUsd: 7_000_000,
      nextAttemptAt: null,
    });
  });

  it('re-polls a `pending` row that already carries an amount', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: 'pending', chargeMicroUsd: 111 })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'settled', microUsd: 222 }) },
    });
    await job.run();

    expect(mocks.provider.pollStatus).toHaveBeenCalledTimes(1);
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('0.000222000');
  });

  it('defers an `unavailable` row with an amount WITHOUT overwriting that amount', async () => {
    // recordProviderCharge only writes the amount when one is present in
    // the input (requests-repo), so a deferral must omit it entirely —
    // otherwise a later non-durable read could erase a real charge.
    const { job, mocks } = makeJob({
      pending: [pendingRow(1, { billingState: 'unavailable', chargeMicroUsd: 4_242_424 })],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'unavailable' }) },
    });
    const result = await job.run();

    expect(result.details).toMatchObject({ scanned: 1, settled: 0, deferred: 1 });
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
    const call = chargeCall(mocks);
    expect(call.microUsd).toBeUndefined();
    expect(call).toMatchObject({ state: 'unavailable', incrementAttempts: true });
    expect(call.nextAttemptAt?.getTime()).toBe(NOW.getTime() + 30_000);
  });
});

describe('PikaBillingSettleJob — batch sizing', () => {
  it('passes the configured batchLimit through to the repo query verbatim', async () => {
    for (const limit of [1, 13, 50, 500]) {
      const { job, mocks } = makeJob({ batchLimit: limit, pending: [] });
      await job.run();

      expect(mocks.requestsRepo.findPendingProviderCharges, `limit=${limit}`).toHaveBeenCalledTimes(
        1,
      );
      expect(mocks.requestsRepo.findPendingProviderCharges, `limit=${limit}`).toHaveBeenCalledWith({
        provider: 'pika',
        dueBefore: NOW,
        limit,
      });
    }
  });

  it('returns success for a FULL batch of `limit` rows that all settle', async () => {
    const limit = 5;
    const rows = Array.from({ length: limit }, (_, i) =>
      pendingRow(i + 1, { billingState: 'settled', chargeMicroUsd: (i + 1) * 1_000 }),
    );
    const { job, mocks } = makeJob({ batchLimit: limit, pending: rows });

    const result = await job.run();

    // A saturated batch is a backlog signal, not a failure signal — it
    // must still report success so the scheduler's alerting stays quiet.
    expect(result).toMatchObject({
      status: 'success',
      details: { scanned: limit, settled: limit, deferred: 0, abandoned: 0, error: 0 },
    });
    expect(mocks.billingRepo.insertMany).toHaveBeenCalledTimes(limit);
    // One insert per row — never coalesced, so one bad row cannot poison
    // four good ones.
    for (let i = 0; i < limit; i += 1) {
      expect(insertedRows(mocks, i), `row ${i + 1}`).toHaveLength(1);
      expect(insertedRows(mocks, i)[0]?.falRequestId, `row ${i + 1}`).toBe(`pika-job-${i + 1}`);
    }
    expect(insertedRows(mocks, 0)[0]?.falCostUsd).toBe('0.001000000');
    expect(insertedRows(mocks, 4)[0]?.falCostUsd).toBe('0.005000000');
    expect(mocks.requestsRepo.markBilledSynced.mock.calls.map((c) => c[0])).toEqual([
      ['req-id-1'],
      ['req-id-2'],
      ['req-id-3'],
      ['req-id-4'],
      ['req-id-5'],
    ]);
  });

  it('processes a single-row batch under batchLimit 1', async () => {
    const { job, mocks } = makeJob({
      batchLimit: 1,
      pending: [pendingRow(1, { billingState: 'settled', chargeMicroUsd: 1_000_000 })],
    });
    const result = await job.run();

    expect(result).toMatchObject({ status: 'success', details: { scanned: 1, settled: 1 } });
    expect(mocks.requestsRepo.findPendingProviderCharges).toHaveBeenCalledWith(
      expect.objectContaining({ limit: 1 }),
    );
  });
});

describe('PikaBillingSettleJob — outcome metric sequence', () => {
  it('emits exactly one counter per row, in ROW order, for a 4-row mixed batch', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 6,
      pending: [
        pendingRow(1), // deferred — Pika reports `unavailable`
        pendingRow(2, { billingState: 'settled', chargeMicroUsd: 12 }), // settled from store
        pendingRow(3, { billingState: 'settled', chargeMicroUsd: 34 }), // error — CH insert throws
        pendingRow(4, { billingAttempts: 6 }), // abandoned — at the cap
      ],
      polls: { [statusUrlOf(1)]: pollResult({ state: 'unavailable' }) },
    });
    mocks.billingRepo.insertMany.mockImplementation(async (...args: unknown[]) => {
      const [batch] = args as [readonly RequestBillingRow[]];
      if (batch[0]?.falRequestId === 'pika-job-3') throw new Error('ch down');
      mocks.order.push('clickhouse_insert');
    });

    const result = await job.run();

    expect(result.details).toMatchObject({
      scanned: 4,
      settled: 1,
      deferred: 1,
      abandoned: 1,
      error: 1,
    });

    // Exact, ordered, two-argument calls: one counter per row, labelled
    // with that row's own outcome, in the order the rows were scanned.
    // Any extra emit double-counts abandoned spend on the alert.
    expect(mocks.metrics.inc.mock.calls).toEqual([
      ['worker_pika_settle_outcomes_total', { outcome: 'deferred' }],
      ['worker_pika_settle_outcomes_total', { outcome: 'settled' }],
      ['worker_pika_settle_outcomes_total', { outcome: 'error' }],
      ['worker_pika_settle_outcomes_total', { outcome: 'abandoned' }],
    ]);
    expect(mocks.metrics.inc).toHaveBeenCalledTimes(4);
    expect(mocks.metrics.observe).not.toHaveBeenCalled();
  });

  it('emits one counter per row when every row shares the same outcome', async () => {
    const { job, mocks } = makeJob({
      pending: [pendingRow(1), pendingRow(2), pendingRow(3)],
      polls: {
        [statusUrlOf(1)]: pollResult({ state: 'pending' }),
        [statusUrlOf(2)]: pollResult({ state: 'pending' }),
        [statusUrlOf(3)]: pollResult({ state: 'pending' }),
      },
    });
    await job.run();

    expect(mocks.metrics.inc.mock.calls).toEqual([
      ['worker_pika_settle_outcomes_total', { outcome: 'deferred' }],
      ['worker_pika_settle_outcomes_total', { outcome: 'deferred' }],
      ['worker_pika_settle_outcomes_total', { outcome: 'deferred' }],
    ]);
  });
});

describe('PikaBillingSettleJob — a KNOWN charge is never abandoned (regression)', () => {
  /**
   * Both cases below were live bugs, found by adversarial review of this
   * job and fixed on 2026-09-01. They are money bugs, not tidiness ones.
   */

  it('settles a row that is at the attempt cap but already carries a durable amount', () => {
    // BUG 1. The cap guard used to run BEFORE the stored-charge
    // short-circuit, so a row whose exact charge was sitting right there
    // on it got written off as unrecoverable spend the moment it hit the
    // cap. Reachable through the crash window this job's own JSDoc
    // promises to survive: the settled path bumps billing_attempts before
    // markBilledSynced, so a row settling on its last allowed attempt
    // lands exactly at the cap — a crash in that gap and the next tick
    // threw the money away.
    return (async () => {
      const { job, mocks } = makeJob({
        maxAttempts: 20,
        pending: [
          pendingRow(1, {
            billingState: 'settled',
            chargeMicroUsd: 1_234_567,
            billingAttempts: 20,
          }),
        ],
      });

      const result = await job.run();

      expect(result).toMatchObject({ status: 'success', details: { settled: 1, abandoned: 0 } });
      expect(insertedRows(mocks)[0]).toMatchObject({
        falCostUsd: '1.234567000',
        provider: 'pika',
        chargeSource: 'pika_inline',
      });
      // Not re-polled: we already had the number.
      expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
      expect(mocks.logger.error).not.toHaveBeenCalled();
    })();
  });

  it('still settles a capped row whose stored amount is 0 (0 is a real charge)', async () => {
    const { job, mocks } = makeJob({
      maxAttempts: 5,
      pending: [pendingRow(1, { billingState: 'settled', chargeMicroUsd: 0, billingAttempts: 99 })],
    });

    const result = await job.run();

    expect(result).toMatchObject({ details: { settled: 1, abandoned: 0 } });
    expect(insertedRows(mocks)[0]?.falCostUsd).toBe('0.000000000');
  });

  it('still abandons a capped row when NO durable amount is known', async () => {
    // The cap must keep working for its actual purpose.
    const { job, mocks } = makeJob({
      maxAttempts: 5,
      pending: [
        pendingRow(1, { billingState: 'pending', chargeMicroUsd: null, billingAttempts: 5 }),
      ],
    });

    const result = await job.run();

    expect(result).toMatchObject({ details: { abandoned: 1, settled: 0 } });
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
    expect(mocks.provider.pollStatus).not.toHaveBeenCalled();
    expect(mocks.logger.error).toHaveBeenCalled();
  });

  it('abandonment never persists state=settled with a NULL amount', async () => {
    // BUG 2. abandon() passed the stored state through verbatim, so a row
    // abandoned while stored as `settled` with no amount kept
    // provider_billing_state='settled' next to a NULL charge — the exact
    // invariant the deferral branch goes out of its way to protect. Any
    // reconciliation reading the state column alone would count that row
    // as "we have the money".
    const { job, mocks } = makeJob({
      maxAttempts: 3,
      pending: [
        pendingRow(1, { billingState: 'settled', chargeMicroUsd: null, billingAttempts: 3 }),
      ],
    });

    const result = await job.run();

    expect(result).toMatchObject({ details: { abandoned: 1 } });
    const call = chargeCall(mocks);
    expect(call.state).toBe('unavailable');
    expect(call.state).not.toBe('settled');
    expect(call.microUsd).toBeUndefined();
    expect(call.nextAttemptAt).toBeNull();
  });

  it.each(['pending', 'unavailable', null] as const)(
    'abandonment normalises a stored state of %j to `unavailable`',
    async (state) => {
      const { job, mocks } = makeJob({
        maxAttempts: 2,
        pending: [pendingRow(1, { billingState: state, chargeMicroUsd: null, billingAttempts: 2 })],
      });

      await job.run();

      expect(chargeCall(mocks).state).toBe('unavailable');
    },
  );
});
