import type { Clock, ProjectId, RequestId } from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../observability/logger.js';
import type { BillingEvent, FalAccountProvider } from '../providers/fal/fal-account-provider.js';
import type {
  RequestBillingRepo,
  RequestBillingRow,
} from '../repositories/request-billing-repo.js';
import type { RequestsRepo, UnbilledRequest } from '../repositories/requests-repo.js';
import { BillingSyncJob } from './billing-sync-job.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const COMPLETED_AT = new Date('2026-06-01T11:00:00.000Z');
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

function unbilled(
  n: number,
  completedAt = COMPLETED_AT,
  falAdminKey: string | null = null,
): UnbilledRequest {
  return {
    id: `req-id-${n}` as RequestId,
    externalId: `fal-${n}`,
    projectId: `proj-${n}` as ProjectId,
    projectName: `Project ${n}`,
    model: 'fal-ai/flux/dev',
    completedAt,
    falAdminKey,
  };
}

function billingEvent(
  externalId: string,
  costUsd: string,
  over: Partial<BillingEvent> = {},
): BillingEvent {
  return {
    requestId: externalId,
    endpointId: 'fal-ai/flux/dev',
    billedAt: '2026-06-01T11:00:01.000Z',
    outputUnits: 1,
    unitPrice: 0.025,
    percentDiscount: 0,
    costUsd,
    ...over,
  };
}

interface Mocks {
  requestsRepo: {
    findUnbilledTerminal: ReturnType<typeof vi.fn>;
    markBilledSynced: ReturnType<typeof vi.fn>;
    markBillingAbandoned: ReturnType<typeof vi.fn>;
  };
  billingRepo: { insertMany: ReturnType<typeof vi.fn> };
  accountProvider: { fetchBillingEvents: ReturnType<typeof vi.fn> };
}

function makeJob(opts: {
  pending?: UnbilledRequest[];
  events?: BillingEvent[];
  abandoned?: number;
  // Failure injectors.
  selectThrows?: boolean;
  fetchThrows?: boolean;
  insertThrows?: boolean;
  markThrows?: boolean;
  abandonThrows?: boolean;
}): { job: BillingSyncJob; mocks: Mocks } {
  const pending = opts.pending ?? [];
  const events = opts.events ?? [];

  const requestsRepo = {
    findUnbilledTerminal: vi.fn(async () => {
      if (opts.selectThrows) throw new Error('db down');
      return pending;
    }),
    markBilledSynced: vi.fn(async () => {
      if (opts.markThrows) throw new Error('mark failed');
    }),
    markBillingAbandoned: vi.fn(async () => {
      if (opts.abandonThrows) throw new Error('abandon failed');
      return opts.abandoned ?? 0;
    }),
  };
  const billingRepo = {
    insertMany: vi.fn(async () => {
      if (opts.insertThrows) throw new Error('ch down');
    }),
  };
  const accountProvider = {
    // Realistic: fal returns only events for the queried ids. This also
    // makes per-admin-key grouping (multiple calls) non-double-counting.
    fetchBillingEvents: vi.fn(async (input: { requestIds: readonly string[] }) => {
      if (opts.fetchThrows) throw new Error('fal down');
      const wanted = new Set(input.requestIds);
      return events.filter((e) => wanted.has(e.requestId));
    }),
  };

  const job = new BillingSyncJob({
    requestsRepo: requestsRepo as unknown as RequestsRepo,
    billingRepo: billingRepo as unknown as RequestBillingRepo,
    accountProvider: accountProvider as unknown as Pick<FalAccountProvider, 'fetchBillingEvents'>,
    clock: fixedClock,
    logger: makeLogger() as unknown as Logger,
  });
  return { job, mocks: { requestsRepo, billingRepo, accountProvider } };
}

describe('BillingSyncJob', () => {
  it('skips when nothing is pending, but still abandons ancient unbilled', async () => {
    const { job, mocks } = makeJob({ pending: [], abandoned: 3 });
    const result = await job.run();

    expect(result.status).toBe('skipped');
    expect(result.details).toMatchObject({ reason: 'nothing_to_do', scanned: 0, abandoned: 3 });
    expect(mocks.requestsRepo.markBillingAbandoned).toHaveBeenCalledTimes(1);
    expect(mocks.accountProvider.fetchBillingEvents).not.toHaveBeenCalled();
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
  });

  it('queries fal with the request ids and a window covering the oldest completion', async () => {
    const { job, mocks } = makeJob({
      pending: [unbilled(1), unbilled(2)],
      events: [billingEvent('fal-1', '1.5'), billingEvent('fal-2', '0.25')],
    });
    await job.run();

    expect(mocks.accountProvider.fetchBillingEvents).toHaveBeenCalledTimes(1);
    const arg = mocks.accountProvider.fetchBillingEvents.mock.calls[0]?.[0];
    expect(arg.requestIds).toEqual(['fal-1', 'fal-2']);
    // start = oldest completedAt (11:00) − 1h window buffer; end = now.
    expect(arg.start).toBe('2026-06-01T10:00:00.000Z');
    expect(arg.end).toBe(NOW.toISOString());

    // abandon cutoff = now − 24h.
    const abandonArg = mocks.requestsRepo.markBillingAbandoned.mock.calls[0]?.[0];
    expect(abandonArg.olderThan.toISOString()).toBe('2026-05-31T12:00:00.000Z');
  });

  it('happy path: inserts billing rows and marks them synced', async () => {
    const { job, mocks } = makeJob({
      pending: [unbilled(1), unbilled(2)],
      events: [billingEvent('fal-1', '1.5'), billingEvent('fal-2', '0.25')],
    });
    const result = await job.run();

    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 2, synced: 2, pending: 0 });

    const rows = mocks.billingRepo.insertMany.mock.calls[0]?.[0] as RequestBillingRow[];
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.falRequestId).sort()).toEqual(['fal-1', 'fal-2']);
    expect(rows.find((r) => r.falRequestId === 'fal-1')).toMatchObject({
      projectId: 'proj-1',
      projectName: 'Project 1',
      endpoint: 'fal-ai/flux/dev',
      falCostUsd: '1.5',
    });

    const marked = mocks.requestsRepo.markBilledSynced.mock.calls[0]?.[0] as RequestId[];
    expect([...marked].sort()).toEqual(['req-id-1', 'req-id-2']);
  });

  it('leaves not-yet-billed requests pending (only marks the ones fal returned)', async () => {
    const { job, mocks } = makeJob({
      pending: [unbilled(1), unbilled(2)],
      events: [billingEvent('fal-1', '1.5')], // fal has no record for fal-2 yet
    });
    const result = await job.run();

    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 2, synced: 1, pending: 1 });
    const marked = mocks.requestsRepo.markBilledSynced.mock.calls[0]?.[0] as RequestId[];
    expect(marked).toEqual(['req-id-1']);
  });

  it('sums multiple line items for one request into a single row', async () => {
    const { job, mocks } = makeJob({
      pending: [unbilled(1)],
      events: [
        billingEvent('fal-1', '1.2', { unitPrice: 0.01 }),
        billingEvent('fal-1', '0.3', { unitPrice: 0.99 }),
      ],
    });
    const result = await job.run();

    expect(result.status).toBe('success');
    const rows = mocks.billingRepo.insertMany.mock.calls[0]?.[0] as RequestBillingRow[];
    expect(rows).toHaveLength(1);
    expect(rows[0]?.falCostUsd).toBe('1.5');
    // Ambiguous per-unit fields are nulled when a request has >1 line item.
    expect(rows[0]?.unitPrice).toBeNull();
    expect(rows[0]?.percentDiscount).toBeNull();
  });

  it('ignores fal events for ids outside the current batch', async () => {
    const { job, mocks } = makeJob({
      pending: [unbilled(1)],
      events: [billingEvent('fal-1', '1.0'), billingEvent('fal-999', '9.0')],
    });
    await job.run();
    const rows = mocks.billingRepo.insertMany.mock.calls[0]?.[0] as RequestBillingRow[];
    expect(rows.map((r) => r.falRequestId)).toEqual(['fal-1']);
  });

  it('groups pending by fal_admin_key — each fal account queried with its own key', async () => {
    const { job, mocks } = makeJob({
      pending: [
        unbilled(1, COMPLETED_AT, null), // → env default key
        unbilled(2, COMPLETED_AT, 'admin-A'), // → project A's own account
        unbilled(3, COMPLETED_AT, 'admin-A'), // → same group as #2
      ],
      events: [
        billingEvent('fal-1', '1.0'),
        billingEvent('fal-2', '2.0'),
        billingEvent('fal-3', '3.0'),
      ],
    });
    const result = await job.run();

    // One fetch per distinct admin key (default + admin-A), not one big batch.
    const calls = mocks.accountProvider.fetchBillingEvents.mock.calls.map((c) => c[0]);
    expect(calls).toHaveLength(2);

    const def = calls.find((a) => a.adminApiKey === undefined);
    expect(def?.requestIds).toEqual(['fal-1']); // null → undefined → env default

    const a = calls.find((a) => a.adminApiKey === 'admin-A');
    expect([...(a?.requestIds ?? [])].sort()).toEqual(['fal-2', 'fal-3']);

    // All three still get synced (cost merged across the two account queries).
    expect(result.details).toMatchObject({ scanned: 3, synced: 3 });
    const marked = mocks.requestsRepo.markBilledSynced.mock.calls[0]?.[0] as RequestId[];
    expect([...marked].sort()).toEqual(['req-id-1', 'req-id-2', 'req-id-3']);
  });

  it('fails (select_failed) when findUnbilledTerminal throws', async () => {
    const { job, mocks } = makeJob({ selectThrows: true });
    const result = await job.run();
    expect(result.status).toBe('fail');
    expect(result.details).toMatchObject({ reason: 'select_failed' });
    expect(mocks.accountProvider.fetchBillingEvents).not.toHaveBeenCalled();
  });

  it('fails (fetch_failed) when fal fetch throws — does not insert', async () => {
    const { job, mocks } = makeJob({ pending: [unbilled(1)], fetchThrows: true });
    const result = await job.run();
    expect(result.status).toBe('fail');
    expect(result.details).toMatchObject({ reason: 'fetch_failed' });
    expect(mocks.billingRepo.insertMany).not.toHaveBeenCalled();
  });

  it('fails (insert_failed) when the ClickHouse insert throws — does not mark synced', async () => {
    const { job, mocks } = makeJob({
      pending: [unbilled(1)],
      events: [billingEvent('fal-1', '1.0')],
      insertThrows: true,
    });
    const result = await job.run();
    expect(result.status).toBe('fail');
    expect(result.details).toMatchObject({ reason: 'insert_failed' });
    expect(mocks.requestsRepo.markBilledSynced).not.toHaveBeenCalled();
  });

  it('reports partial (will re-sync) when the Postgres mark fails after a successful CH write', async () => {
    const { job } = makeJob({
      pending: [unbilled(1)],
      events: [billingEvent('fal-1', '1.0')],
      markThrows: true,
    });
    const result = await job.run();
    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({ synced: 1, markFailed: true });
  });

  it('treats a failing abandon step as non-fatal and continues the sync', async () => {
    const { job, mocks } = makeJob({
      pending: [unbilled(1)],
      events: [billingEvent('fal-1', '1.0')],
      abandonThrows: true,
    });
    const result = await job.run();
    expect(result.status).toBe('success');
    expect(mocks.billingRepo.insertMany).toHaveBeenCalledTimes(1);
  });
});

describe('BillingSyncJob — provider scoping (regression)', () => {
  /**
   * This job reconciles against fal's billing-events API and understands
   * no other provider's ids. Before the provider filter existed it would
   * hand Pika job ids to fal, get nothing back, and let the abandon window
   * silently write real spend off as unbilled.
   *
   * The filter is a REQUIRED argument, so it cannot be forgotten — but a
   * required argument can still hold the WRONG value, and nothing else
   * would notice. These two assertions pin it.
   */

  it('scopes the unbilled scan to fal', async () => {
    const { job, mocks } = makeJob({ pending: [] });

    await job.run();

    expect(mocks.requestsRepo.findUnbilledTerminal).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'fal' }),
    );
  });

  it('scopes the abandon sweep to fal', async () => {
    const { job, mocks } = makeJob({ pending: [] });

    await job.run();

    expect(mocks.requestsRepo.markBillingAbandoned).toHaveBeenCalledWith(
      expect.objectContaining({ provider: 'fal' }),
    );
    // Pika rows carry their charge inline and are settled by
    // PikaBillingSettleJob — this job must never touch them.
    const abandonArg = mocks.requestsRepo.markBillingAbandoned.mock.calls[0]?.[0];
    expect(abandonArg?.provider).not.toBe('pika');
  });
});
