import { type Clock, ValidationError, toProjectId, toRequestId } from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import { type ProviderBinding, ProviderRegistry } from '../providers/registry.js';
import type { QueueProvider, QueueStatusResult } from '../providers/types.js';
import type {
  FindStaleInFlightInput,
  RequestsRepo,
  StaleRequest,
} from '../repositories/requests-repo.js';
import { PollStaleJobsJob } from './poll-stale-jobs-job.js';

/**
 * Unit tests for `PollStaleJobsJob`. All collaborators are mocked —
 * the integration test (Stage 8 C6) exercises the real
 * RequestsRepo, real fal mock provider, and real metrics recorder
 * end-to-end.
 *
 * The load-bearing assertion in this file: "race — sweeper and route
 * both observe a terminal transition → exactly one metric emit"
 * (per the C3 review item). That test pins the contract between
 * `emitTerminalMetricsIfFirst` and `acquireMetricEmitLock` and is
 * the regression net for any future refactor of either site.
 */

const PROJECT_ID = toProjectId('aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa');
const REQUEST_ID = toRequestId('bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb');
const TICK_AT = new Date('2026-05-19T12:00:00Z');

function fixedClock(at: Date = TICK_AT): Clock {
  return { now: () => at };
}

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

function makeStaleRow(overrides: Partial<StaleRequest> = {}): StaleRequest {
  return {
    id: REQUEST_ID,
    projectId: PROJECT_ID,
    projectName: 'cleaner',
    projectFalApiKey: null,
    provider: 'fal',
    model: 'fal-ai/flux/dev',
    externalId: 'fal-req-abc',
    statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/abc/status',
    authSource: 'jwt',
    createdAt: new Date('2026-05-19T11:30:00Z'), // 30 min ago — stale, not ancient
    lastPolledAt: null,
    ...overrides,
  };
}

interface MockRepo {
  repo: RequestsRepo;
  findStaleInFlight: ReturnType<typeof vi.fn>;
  updateStatusAndPolled: ReturnType<typeof vi.fn>;
  acquireMetricEmitLock: ReturnType<typeof vi.fn>;
  findById: ReturnType<typeof vi.fn>;
  insert: ReturnType<typeof vi.fn>;
}

function makeRepo(
  opts: {
    staleRows?: StaleRequest[];
    staleThrows?: Error;
    updateApplied?: boolean | boolean[];
    emitLockResults?: boolean | boolean[];
  } = {},
): MockRepo {
  const updateApplied = opts.updateApplied ?? true;
  const emitLockResults = opts.emitLockResults ?? true;
  let updateIdx = 0;
  let lockIdx = 0;

  const findStaleInFlight = vi.fn(async (_input: FindStaleInFlightInput) => {
    if (opts.staleThrows) throw opts.staleThrows;
    return opts.staleRows ?? [];
  });
  const updateStatusAndPolled = vi.fn(async () => {
    if (Array.isArray(updateApplied)) {
      return updateApplied[updateIdx++] ?? true;
    }
    return updateApplied;
  });
  const acquireMetricEmitLock = vi.fn(async () => {
    if (Array.isArray(emitLockResults)) {
      return emitLockResults[lockIdx++] ?? false;
    }
    return emitLockResults;
  });
  const findById = vi.fn();
  const insert = vi.fn();

  return {
    repo: {
      findStaleInFlight,
      updateStatusAndPolled,
      acquireMetricEmitLock,
      findById,
      insert,
    } as unknown as RequestsRepo,
    findStaleInFlight,
    updateStatusAndPolled,
    acquireMetricEmitLock,
    findById,
    insert,
  };
}

function makeProvider(result: QueueStatusResult | Error): {
  provider: QueueProvider;
  pollStatus: ReturnType<typeof vi.fn>;
} {
  const pollStatus = vi.fn(async () => {
    if (result instanceof Error) throw result;
    return result;
  });
  const submit = vi.fn();
  const fetchResult = vi.fn();
  return {
    provider: { pollStatus, submit, fetchResult } as unknown as QueueProvider,
    pollStatus,
  };
}

describe('PollStaleJobsJob — empty / skipped path', () => {
  it('no stale rows → status=skipped reason=nothing_to_do', async () => {
    const { repo, findStaleInFlight } = makeRepo({ staleRows: [] });
    const { provider, pollStatus } = makeProvider({
      status: 'in_progress',
      metrics: {},
    });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
    });
    const result = await job.run();
    expect(result.status).toBe('skipped');
    expect(result.details).toMatchObject({ reason: 'nothing_to_do', scanned: 0 });
    expect(findStaleInFlight).toHaveBeenCalledTimes(1);
    expect(pollStatus).not.toHaveBeenCalled();
  });
});

describe('PollStaleJobsJob — select-failed (fail path)', () => {
  it('findStaleInFlight throws → status=fail reason=select_failed', async () => {
    const logger = makeLogger();
    const { repo } = makeRepo({ staleThrows: new Error('db gone') });
    const { provider } = makeProvider({ status: 'in_progress', metrics: {} });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      logger,
    });
    const result = await job.run();
    expect(result.status).toBe('fail');
    expect(result.details).toMatchObject({ reason: 'select_failed', scanned: 0 });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'poll_stale_jobs_select_failed',
        jobName: 'poll-stale-jobs',
      }),
      expect.stringContaining('findStaleInFlight threw'),
    );
  });
});

describe('PollStaleJobsJob — analytics producer (TODO #50)', () => {
  function makePricing() {
    return {
      getPrice: vi.fn(async () => ({
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        unit: 'second' as const,
        unitPriceUsd: '0.01',
      })),
      calculateCost: vi.fn((_price: unknown, usage: { seconds?: string }) =>
        usage.seconds !== undefined
          ? { costUsd: '0.025', isUnpriced: false as const, errorReason: null }
          : {
              costUsd: null,
              isUnpriced: true as const,
              errorReason: 'missing_metric:second' as const,
            },
      ),
    };
  }

  it('polled terminal → emits a priced RequestEvent to the stats buffer', async () => {
    const row = makeStaleRow();
    const { repo } = makeRepo({ staleRows: [row] });
    const { provider } = makeProvider({
      status: 'completed',
      metrics: { inferenceTimeSec: '2.5' },
    });
    const emit = vi.fn(async () => {});
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock(),
      pricingService: makePricing(),
      statsBuffer: { emit },
    });
    await job.run();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      projectName: 'cleaner',
      model: 'fal-ai/flux/dev',
      provider: 'fal',
      endpoint: '/v1/queue/submit',
      status: 'completed',
      falRequestId: 'fal-req-abc',
      costUsd: '0.025',
      costUnit: 'second',
      isUnpriced: 0,
    });
  });

  it('ancient timeout → emits an is_unpriced RequestEvent without polling fal', async () => {
    const row = makeStaleRow({ createdAt: new Date('2020-01-01T00:00:00Z') });
    const { repo } = makeRepo({ staleRows: [row] });
    const { provider, pollStatus } = makeProvider({ status: 'in_progress', metrics: {} });
    const emit = vi.fn(async () => {});
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock(),
      pricingService: makePricing(),
      statsBuffer: { emit },
    });
    await job.run();
    expect(pollStatus).not.toHaveBeenCalled();
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      status: 'timeout',
      isUnpriced: 1,
      costUsd: null,
    });
  });

  it('no producer wired → no buffer use, no throw (Prometheus-only)', async () => {
    const row = makeStaleRow();
    const { repo } = makeRepo({ staleRows: [row] });
    const { provider } = makeProvider({
      status: 'completed',
      metrics: { inferenceTimeSec: '2.5' },
    });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock(),
    });
    const result = await job.run();
    expect(result.status).toBe('success');
  });
});

describe('PollStaleJobsJob — per-row outcomes', () => {
  it('terminal upstream → updates row + emits metric + outcome=terminated', async () => {
    const metrics = makeMetrics();
    const row = makeStaleRow();
    const { repo, updateStatusAndPolled, acquireMetricEmitLock } = makeRepo({
      staleRows: [row],
    });
    const { provider, pollStatus } = makeProvider({
      status: 'completed',
      metrics: { inferenceTimeSec: '2.5' },
    });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock(),
      metrics,
    });
    const result = await job.run();

    expect(pollStatus).toHaveBeenCalledWith({
      apiKey: 'env-default-key',
      statusUrl: row.statusUrl,
    });
    expect(updateStatusAndPolled).toHaveBeenCalledWith({
      id: row.id,
      status: 'completed',
      lastPolledAt: TICK_AT,
      completedAt: TICK_AT,
    });
    expect(acquireMetricEmitLock).toHaveBeenCalledWith(row.id);
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'fal',
      status: 'completed',
      auth_source: 'jwt',
    });
    expect(metrics.observe).toHaveBeenCalledWith(
      'gateway_request_duration_seconds',
      expect.any(Number),
      { provider: 'fal', status: 'completed' },
    );
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'terminated',
    });
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({
      scanned: 1,
      terminated: 1,
      polled: 0,
      timeout: 0,
      error: 0,
    });
  });

  it('in-flight upstream → bumps last_polled_at only + outcome=polled (no terminal metric)', async () => {
    const metrics = makeMetrics();
    const row = makeStaleRow();
    const { repo, updateStatusAndPolled, acquireMetricEmitLock } = makeRepo({
      staleRows: [row],
    });
    const { provider } = makeProvider({ status: 'in_progress', metrics: {} });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      metrics,
    });
    const result = await job.run();

    expect(updateStatusAndPolled).toHaveBeenCalledWith({
      id: row.id,
      status: 'in_progress',
      lastPolledAt: TICK_AT,
      // completedAt deliberately omitted for non-terminal
    });
    expect(updateStatusAndPolled.mock.calls[0]?.[0]).not.toHaveProperty('completedAt');
    expect(acquireMetricEmitLock).not.toHaveBeenCalled();
    expect(metrics.inc).not.toHaveBeenCalledWith('gateway_requests_total', expect.anything());
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'polled',
    });
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ polled: 1, terminated: 0 });
  });

  it('ancient row (>1h since created_at) → timeout WITHOUT fal call + outcome=timeout', async () => {
    // C7 review item: pin the timeout shortcut at the unit-test
    // layer too, so the live test isn't the only safety net.
    const metrics = makeMetrics();
    const row = makeStaleRow({
      // 2h ago — exceeds the 1h ancient threshold.
      createdAt: new Date(TICK_AT.getTime() - 2 * 60 * 60 * 1000),
    });
    const { repo, updateStatusAndPolled, acquireMetricEmitLock } = makeRepo({
      staleRows: [row],
    });
    const { provider, pollStatus } = makeProvider({
      status: 'completed', // would-be result, must NOT be requested
      metrics: {},
    });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      metrics,
    });
    const result = await job.run();

    expect(pollStatus).not.toHaveBeenCalled();
    expect(updateStatusAndPolled).toHaveBeenCalledWith({
      id: row.id,
      status: 'timeout',
      lastPolledAt: TICK_AT,
      completedAt: TICK_AT,
    });
    expect(acquireMetricEmitLock).toHaveBeenCalledWith(row.id);
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'fal',
      status: 'timeout',
      auth_source: 'jwt',
    });
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'timeout',
    });
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ timeout: 1, terminated: 0, polled: 0 });
  });

  it('per-row error (provider throws) → outcome=error + warn log; other rows still process', async () => {
    // Critical contract: one bad row doesn't fail the whole tick.
    // Two rows in the batch — first poll throws, second succeeds.
    const metrics = makeMetrics();
    const logger = makeLogger();
    const rowA = makeStaleRow({
      id: toRequestId('11111111-1111-4111-1111-111111111111'),
    });
    const rowB = makeStaleRow({
      id: toRequestId('22222222-2222-4222-2222-222222222222'),
    });
    const { repo } = makeRepo({ staleRows: [rowA, rowB] });
    let i = 0;
    const pollStatus = vi.fn(async () => {
      if (i++ === 0) throw new Error('fal timeout');
      return { status: 'in_progress' as const, metrics: {} };
    });
    const provider = {
      pollStatus,
      submit: vi.fn(),
      fetchResult: vi.fn(),
    } as unknown as QueueProvider;
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      logger,
      metrics,
    });
    const result = await job.run();
    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({
      scanned: 2,
      error: 1,
      polled: 1,
      terminated: 0,
      timeout: 0,
    });
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'error',
    });
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'polled',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'poll_stale_jobs_row_error',
        requestId: rowA.id,
      }),
      expect.stringContaining('per-row error'),
    );
  });

  it('terminal-protection no-op (updateApplied=false) → outcome=polled, no emit', async () => {
    // Stage 5 sync-poll observed the same transition first and
    // already wrote the terminal status. Our UPDATE no-op'd.
    // The winning observer is responsible for the metric — we
    // must NOT also emit.
    const metrics = makeMetrics();
    const row = makeStaleRow();
    const { repo, acquireMetricEmitLock } = makeRepo({
      staleRows: [row],
      updateApplied: false,
    });
    const { provider } = makeProvider({ status: 'completed', metrics: {} });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      metrics,
    });
    const result = await job.run();
    expect(acquireMetricEmitLock).not.toHaveBeenCalled();
    expect(metrics.inc).not.toHaveBeenCalledWith('gateway_requests_total', expect.anything());
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'polled',
    });
    expect(result.status).toBe('success');
  });

  it('ancient row + updateApplied=false → outcome=polled (no double-emit on the timeout)', async () => {
    // Defensive twin of the above for the ancient branch.
    const metrics = makeMetrics();
    const row = makeStaleRow({
      createdAt: new Date(TICK_AT.getTime() - 2 * 60 * 60 * 1000),
    });
    const { repo, acquireMetricEmitLock } = makeRepo({
      staleRows: [row],
      updateApplied: false,
    });
    const { provider } = makeProvider({ status: 'completed', metrics: {} });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      metrics,
    });
    const result = await job.run();
    expect(acquireMetricEmitLock).not.toHaveBeenCalled();
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ polled: 1, timeout: 0 });
  });
});

describe('PollStaleJobsJob — apiKey resolution', () => {
  it('uses project.fal_api_key override when present', async () => {
    const row = makeStaleRow({ projectFalApiKey: 'project-A-key' });
    const { repo } = makeRepo({ staleRows: [row] });
    const { provider, pollStatus } = makeProvider({
      status: 'in_progress',
      metrics: {},
    });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'env-default',
      clock: fixedClock(),
    });
    await job.run();
    expect(pollStatus.mock.calls[0]?.[0]?.apiKey).toBe('project-A-key');
  });

  it('falls back to defaultFalApiKey when project override is null', async () => {
    const row = makeStaleRow({ projectFalApiKey: null });
    const { repo } = makeRepo({ staleRows: [row] });
    const { provider, pollStatus } = makeProvider({
      status: 'in_progress',
      metrics: {},
    });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'env-default',
      clock: fixedClock(),
    });
    await job.run();
    expect(pollStatus.mock.calls[0]?.[0]?.apiKey).toBe('env-default');
  });
});

describe('PollStaleJobsJob — race with /v1/queue/status route (load-bearing)', () => {
  it('sweeper and route both observe transition → exactly one metric emit', async () => {
    // The C3 review item, pinned at the unit-test layer.
    //
    // Scenario: both the sweeper and the route observe the same
    // request transition from 'in_progress' → 'completed'. Both
    // attempt updateStatusAndPolled (sweeper second — DB rejects
    // with applied=false) AND both call emitTerminalMetricsIfFirst
    // (sweeper would lose, but in this test we exercise the
    // ORDERING the helper itself imposes via acquireMetricEmitLock).
    //
    // We simulate by having the SAME mock repo back two parallel
    // attempts: the repo's acquireMetricEmitLock returns [true,
    // false] across consecutive calls, modeling the DB-level
    // single-writer pattern. The two callers (route + sweeper)
    // both go through emitTerminalMetricsIfFirst; exactly ONE
    // should emit, regardless of which arrives first.
    const metrics = makeMetrics();
    const row = makeStaleRow();
    const { repo } = makeRepo({
      staleRows: [row],
      // Sweeper's UPDATE wins (true) — route arrived first but
      // metric-emit-lock is the contention point, not UPDATE.
      updateApplied: true,
      // First emit-lock acquirer wins, second loses.
      emitLockResults: [true, false],
    });
    const { provider } = makeProvider({ status: 'completed', metrics: {} });

    // Sweeper run — emits via lock-win.
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      metrics,
    });
    await job.run();

    // Simulate the route's second emit attempt by calling the helper
    // directly with the SAME repo + metrics. The mock repo's lock
    // now returns false, so emit must NOT fire a second time.
    const { emitTerminalMetricsIfFirst } = await import('../queue/terminal-metrics.js');
    const wonAgain = await emitTerminalMetricsIfFirst({
      repo,
      metrics,
      requestId: row.id,
      provider: 'fal',
      status: 'completed',
      authSource: 'jwt',
      createdAt: row.createdAt,
      completedAt: TICK_AT,
    });
    expect(wonAgain).toBe(false);

    // Count terminal emits: must be EXACTLY ONE despite two attempts.
    const terminalEmits = metrics.inc.mock.calls.filter(
      ([name]: [string]) => name === 'gateway_requests_total',
    );
    expect(terminalEmits).toHaveLength(1);

    const durationEmits = metrics.observe.mock.calls.filter(
      ([name]: [string]) => name === 'gateway_request_duration_seconds',
    );
    expect(durationEmits).toHaveLength(1);
  });

  it('label set is identical to /v1/queue/status route (provider + status + auth_source)', async () => {
    // Label-drift pin: if anyone adds / removes a label in either
    // call site without updating the shared helper, this test
    // would still pass — but the OTHER test ("exactly one emit")
    // would still hold. So this assertion captures the SHAPE of
    // the labels the sweeper emits, and the helper guarantees
    // identity across sites by construction.
    const metrics = makeMetrics();
    const row = makeStaleRow({ authSource: 'api_key' });
    const { repo } = makeRepo({ staleRows: [row] });
    const { provider } = makeProvider({ status: 'completed', metrics: {} });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      metrics,
    });
    await job.run();

    const counter = metrics.inc.mock.calls.find(
      ([name]: [string]) => name === 'gateway_requests_total',
    );
    expect(counter?.[1]).toEqual({
      provider: 'fal',
      status: 'completed',
      auth_source: 'api_key',
    });
    const histo = metrics.observe.mock.calls.find(
      ([name]: [string]) => name === 'gateway_request_duration_seconds',
    );
    // Histogram: no auth_source label (would bloat bucket count
    // without distribution insight — Stage 5 emit pattern).
    expect(histo?.[2]).toEqual({ provider: 'fal', status: 'completed' });
  });
});

describe('PollStaleJobsJob — validation', () => {
  it.each([0, -1, 1.5, Number.NaN])('rejects staleThresholdMs=%s', async (bad) => {
    const { repo } = makeRepo();
    const { provider } = makeProvider({ status: 'in_progress', metrics: {} });
    expect(
      () =>
        new PollStaleJobsJob({
          requestsRepo: repo,
          provider,
          defaultFalApiKey: 'key',
          clock: fixedClock(),
          staleThresholdMs: bad,
        }),
    ).toThrow(ValidationError);
  });

  it('rejects empty defaultFalApiKey', () => {
    const { repo } = makeRepo();
    const { provider } = makeProvider({ status: 'in_progress', metrics: {} });
    expect(
      () =>
        new PollStaleJobsJob({
          requestsRepo: repo,
          provider,
          defaultFalApiKey: '',
          clock: fixedClock(),
        }),
    ).toThrow(ValidationError);
  });
});

describe('PollStaleJobsJob — bounded outcome label cardinality', () => {
  it('worker_poll_stale_outcomes_total only fires with the 4 documented outcome values', async () => {
    // Cardinality pin: ARCHITECTURE.md §11.2 declares the bounded
    // enum {polled|terminated|timeout|error}. Any future code path
    // that adds a 5th outcome breaks Stage 11 dashboard queries.
    const metrics = makeMetrics();
    const rowAncient = makeStaleRow({
      id: toRequestId('11111111-1111-4111-1111-111111111111'),
      createdAt: new Date(TICK_AT.getTime() - 2 * 60 * 60 * 1000),
    });
    const rowFresh = makeStaleRow({
      id: toRequestId('22222222-2222-4222-2222-222222222222'),
    });
    const { repo } = makeRepo({ staleRows: [rowAncient, rowFresh] });
    const { provider } = makeProvider({ status: 'in_progress', metrics: {} });
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'key',
      clock: fixedClock(),
      metrics,
    });
    await job.run();

    const outcomes = metrics.inc.mock.calls
      .filter(([name]: [string]) => name === 'worker_poll_stale_outcomes_total')
      .map(([, labels]: [string, Record<string, string>]) => labels.outcome);
    const allowed = new Set(['polled', 'terminated', 'timeout', 'error']);
    for (const o of outcomes) {
      expect(allowed.has(String(o))).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Worker-side multi-provider dispatch (ProviderRegistry).
//
// Every describe above constructs the job through the pre-registry
// `{ provider, defaultFalApiKey }` shorthand, so the back-compat block below
// is what keeps them honest — and the mixed-batch test is the whole point of
// moving dispatch into the sweeper: one tick's stale rows can belong to
// different providers.
// ---------------------------------------------------------------------------

const PIKA_STATUS_URL = 'https://api.pika.art/generate/pika-req-1/status';
const FAL_ROW_ID = toRequestId('11111111-1111-4111-1111-111111111111');
const PIKA_ROW_ID = toRequestId('22222222-2222-4222-2222-222222222222');

/**
 * Two binding shapes: fal carries a per-project key override, Pika
 * deliberately does not (registry.ts — env-only until a project needs its own
 * Pika account).
 */
function makeSweeperRegistry(bindings: {
  fal?: QueueProvider;
  pika?: QueueProvider;
}): ProviderRegistry {
  const map = new Map<string, ProviderBinding>();
  if (bindings.fal) {
    map.set('fal', {
      provider: bindings.fal,
      defaultApiKey: 'env-fal-key',
      resolveProjectKey: (project) => project.falApiKey,
    });
  }
  if (bindings.pika) {
    map.set('pika', { provider: bindings.pika, defaultApiKey: 'env-pika-key' });
  }
  return new ProviderRegistry(map);
}

/** `makeRepo()` plus the charge writer the inline-charge path calls. */
function makeChargeRepo(opts: Parameters<typeof makeRepo>[0] = {}) {
  const base = makeRepo(opts);
  const recordProviderCharge = vi.fn(async () => {});
  (base.repo as unknown as Record<string, unknown>).recordProviderCharge = recordProviderCharge;
  return { ...base, recordProviderCharge };
}

/** Minimal pricing stub — enough for the RequestEvent producer to run. */
function makeSweeperPricing() {
  return {
    getPrice: vi.fn(async () => ({
      provider: 'pika',
      model: 'pika-2.2',
      unit: 'second' as const,
      unitPriceUsd: '0.01',
    })),
    calculateCost: vi.fn(() => ({
      costUsd: '0.05',
      isUnpriced: false as const,
      errorReason: null,
    })),
  };
}

describe('PollStaleJobsJob — constructor forms', () => {
  it('back-compat: {provider, defaultFalApiKey} still builds a working fal-only sweeper', async () => {
    // Both halves of the old key resolution in one tick: env default for a
    // project with no override, the override for the one that has it.
    const plainRow = makeStaleRow({ id: FAL_ROW_ID, projectFalApiKey: null });
    const overrideRow = makeStaleRow({ id: PIKA_ROW_ID, projectFalApiKey: 'project-A-key' });
    const { repo } = makeRepo({ staleRows: [plainRow, overrideRow] });
    const { provider, pollStatus } = makeProvider({ status: 'in_progress', metrics: {} });

    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock(),
    });
    const result = await job.run();

    expect(pollStatus).toHaveBeenCalledTimes(2);
    expect(pollStatus.mock.calls[0]?.[0]?.apiKey).toBe('env-default-key');
    expect(pollStatus.mock.calls[1]?.[0]?.apiKey).toBe('project-A-key');
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 2, polled: 2, error: 0 });
  });

  it('throws ValidationError when neither `providers` nor the {provider, defaultFalApiKey} pair is supplied', () => {
    const { repo } = makeRepo();
    const { provider } = makeProvider({ status: 'in_progress', metrics: {} });
    expect(() => new PollStaleJobsJob({ requestsRepo: repo, clock: fixedClock() })).toThrow(
      ValidationError,
    );
    // Half a pair is not a pair — fail at construction, not on the first
    // unauthenticated poll of a production tick.
    expect(
      () => new PollStaleJobsJob({ requestsRepo: repo, provider, clock: fixedClock() }),
    ).toThrow(ValidationError);
  });
});

describe('PollStaleJobsJob — mixed-provider batch (worker-side dispatch)', () => {
  it('polls each stale row through the binding for ITS OWN provider', async () => {
    const falRow = makeStaleRow({ id: FAL_ROW_ID });
    const pikaRow = makeStaleRow({
      id: PIKA_ROW_ID,
      provider: 'pika',
      model: 'pika-2.2',
      statusUrl: PIKA_STATUS_URL,
    });
    const { repo } = makeRepo({ staleRows: [falRow, pikaRow] });
    const fal = makeProvider({ status: 'in_progress', metrics: {} });
    const pika = makeProvider({ status: 'in_progress', metrics: {} });

    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ fal: fal.provider, pika: pika.provider }),
      clock: fixedClock(),
    });
    const result = await job.run();

    expect(fal.pollStatus).toHaveBeenCalledTimes(1);
    expect(fal.pollStatus).toHaveBeenCalledWith({
      apiKey: 'env-fal-key',
      statusUrl: falRow.statusUrl,
    });
    expect(pika.pollStatus).toHaveBeenCalledTimes(1);
    expect(pika.pollStatus).toHaveBeenCalledWith({
      apiKey: 'env-pika-key',
      statusUrl: PIKA_STATUS_URL,
    });
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 2, polled: 2, error: 0 });
  });

  it('resolves each row key through its own binding — a fal project key never reaches pika', async () => {
    // Both rows belong to a project carrying a fal override. Only the fal
    // binding has a resolveProjectKey hook, so Pika must still get its env
    // credential — leaking the fal key across providers would send a live
    // secret to a third party.
    const falRow = makeStaleRow({ id: FAL_ROW_ID, projectFalApiKey: 'project-A-fal-key' });
    const pikaRow = makeStaleRow({
      id: PIKA_ROW_ID,
      provider: 'pika',
      statusUrl: PIKA_STATUS_URL,
      projectFalApiKey: 'project-A-fal-key',
    });
    const { repo } = makeRepo({ staleRows: [falRow, pikaRow] });
    const fal = makeProvider({ status: 'in_progress', metrics: {} });
    const pika = makeProvider({ status: 'in_progress', metrics: {} });

    await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ fal: fal.provider, pika: pika.provider }),
      clock: fixedClock(),
    }).run();

    expect(fal.pollStatus.mock.calls[0]?.[0]?.apiKey).toBe('project-A-fal-key');
    expect(pika.pollStatus.mock.calls[0]?.[0]?.apiKey).toBe('env-pika-key');
  });

  it('a row whose provider is not enabled here is a per-row error, not a dead tick', async () => {
    // Rows outlive config: a request submitted while Pika was enabled can
    // still be stale after Pika is switched off. The registry 400s on the
    // lookup — that must stay contained to the row.
    const falRow = makeStaleRow({ id: FAL_ROW_ID });
    const pikaRow = makeStaleRow({
      id: PIKA_ROW_ID,
      provider: 'pika',
      statusUrl: PIKA_STATUS_URL,
    });
    const { repo } = makeRepo({ staleRows: [pikaRow, falRow] });
    const fal = makeProvider({ status: 'in_progress', metrics: {} });

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ fal: fal.provider }),
      clock: fixedClock(),
    }).run();

    expect(fal.pollStatus).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({ scanned: 2, error: 1, polled: 1 });
  });
});

describe('PollStaleJobsJob — provider failureCode threading (analytics)', () => {
  it('terminal failed with a failure code → RequestEvent.errorCode carries it, errorMessage stays EMPTY', async () => {
    const row = makeStaleRow({
      provider: 'pika',
      model: 'pika-2.2',
      statusUrl: PIKA_STATUS_URL,
      externalId: 'pika-req-1',
    });
    const { repo } = makeRepo({ staleRows: [row] });
    const pika = makeProvider({
      status: 'failed',
      metrics: {},
      failure: { code: 'content_moderation', message: 'blocked prompt: "a cat wearing a crown"' },
    });
    const emit = vi.fn(async (_event: Record<string, unknown>) => {});

    await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
      pricingService: makeSweeperPricing(),
      statsBuffer: { emit },
    }).run();

    expect(emit).toHaveBeenCalledTimes(1);
    const event = emit.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      status: 'failed',
      provider: 'pika',
      falRequestId: 'pika-req-1',
      errorCode: 'content_moderation',
    });
    // The sweeper is the other observer of the same transition, so it owes
    // the same contract as the route: the code is diagnostic and persisted,
    // the provider's human text can echo the prompt and never is (§6.3).
    expect(event?.errorMessage).toBe('');
    expect(JSON.stringify(event)).not.toContain('a cat wearing a crown');
  });
});

describe('PollStaleJobsJob — inline provider charge (Pika)', () => {
  function pikaRow() {
    return makeStaleRow({ provider: 'pika', model: 'pika-2.2', statusUrl: PIKA_STATUS_URL });
  }

  it('terminal transition with a settled charge → persisted with no retry; outcome stays terminated', async () => {
    const row = pikaRow();
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [row] });
    const pika = makeProvider({
      status: 'completed',
      metrics: {},
      charge: { state: 'settled', microUsd: 42 },
    });

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
    }).run();

    expect(recordProviderCharge).toHaveBeenCalledWith({
      id: row.id,
      state: 'settled',
      microUsd: 42,
      nextAttemptAt: null,
    });
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ terminated: 1, error: 0 });
  });

  it('pending charge → retried ~1s out', async () => {
    const row = pikaRow();
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [row] });
    const pika = makeProvider({
      status: 'completed',
      metrics: {},
      charge: { state: 'pending' },
    });

    await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
    }).run();

    expect(recordProviderCharge).toHaveBeenCalledWith({
      id: row.id,
      state: 'pending',
      nextAttemptAt: new Date(TICK_AT.getTime() + 1_000),
    });
  });

  it('provider reports no charge (fal) → recordProviderCharge is NOT called', async () => {
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [makeStaleRow()] });
    const fal = makeProvider({ status: 'completed', metrics: {} });

    await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ fal: fal.provider }),
      clock: fixedClock(),
    }).run();

    expect(recordProviderCharge).not.toHaveBeenCalled();
  });

  it('a throwing recordProviderCharge is swallowed — the row still counts as terminated, not error', async () => {
    // Charge persistence is best-effort: the settle job re-reads it. A
    // Postgres hiccup on the billing side-write must not demote a genuinely
    // terminated row to an `error` outcome and flip the tick to `partial`.
    const metrics = makeMetrics();
    const logger = makeLogger();
    const row = pikaRow();
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [row] });
    recordProviderCharge.mockRejectedValue(new Error('Postgres pool exhausted'));
    const pika = makeProvider({
      status: 'completed',
      metrics: {},
      charge: { state: 'settled', microUsd: 7 },
    });

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
      logger,
      metrics,
    }).run();

    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ terminated: 1, error: 0 });
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'terminated',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'poll_stale_jobs_charge_record_failed',
        requestId: row.id,
        chargeState: 'settled',
      }),
      expect.stringContaining('provider charge'),
    );
  });
});

// ---------------------------------------------------------------------------
// Sweeper x Pika.
//
// The route path has real coverage for Pika; the sweeper does not — it has
// never run against a live Pika row. Every branch below is reachable the
// moment one Pika job goes quiet for ten minutes: mixed dispatch, worker/gateway
// config skew, inline charge capture, failure-code threading, the ancient
// timeout shortcut, and the terminal-protection race.
// ---------------------------------------------------------------------------

const FAL_ROW_ID_2 = toRequestId('33333333-3333-4333-3333-333333333333');
const PIKA_ROW_ID_2 = toRequestId('44444444-4444-4444-4444-444444444444');
const FAL_STATUS_URL_2 = 'https://queue.fal.run/fal-ai/flux/requests/def/status';
const PIKA_STATUS_URL_2 = 'https://api.pika.art/generate/pika-req-2/status';

/** A stale row that belongs to Pika — the sweeper's least-travelled shape. */
function pikaStaleRow(overrides: Partial<StaleRequest> = {}): StaleRequest {
  return makeStaleRow({
    provider: 'pika',
    model: 'pika-2.2',
    statusUrl: PIKA_STATUS_URL,
    externalId: 'pika-req-1',
    ...overrides,
  });
}

describe('PollStaleJobsJob — mixed batch of four (2 fal + 2 pika)', () => {
  it('polls each row through its own binding, with that provider key, in row order', async () => {
    // The interleaving is deliberate: fal, pika, fal, pika. A dispatch that
    // latched onto the first row's provider (or resolved the key once per
    // tick) would still pass a two-row test where the split is clean.
    const falA = makeStaleRow({ id: FAL_ROW_ID, projectFalApiKey: null });
    const pikaA = pikaStaleRow({ id: PIKA_ROW_ID, projectFalApiKey: null });
    const falB = makeStaleRow({
      id: FAL_ROW_ID_2,
      statusUrl: FAL_STATUS_URL_2,
      projectFalApiKey: 'project-B-fal-key',
    });
    const pikaB = pikaStaleRow({
      id: PIKA_ROW_ID_2,
      statusUrl: PIKA_STATUS_URL_2,
      externalId: 'pika-req-2',
      projectFalApiKey: 'project-B-fal-key',
    });
    const { repo, updateStatusAndPolled } = makeRepo({
      staleRows: [falA, pikaA, falB, pikaB],
    });
    const fal = makeProvider({ status: 'in_progress', metrics: {} });
    const pika = makeProvider({ status: 'in_progress', metrics: {} });

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ fal: fal.provider, pika: pika.provider }),
      clock: fixedClock(),
    }).run();

    expect(fal.pollStatus).toHaveBeenCalledTimes(2);
    expect(fal.pollStatus.mock.calls[0]?.[0]).toEqual({
      apiKey: 'env-fal-key',
      statusUrl: falA.statusUrl,
    });
    expect(fal.pollStatus.mock.calls[1]?.[0]).toEqual({
      apiKey: 'project-B-fal-key',
      statusUrl: FAL_STATUS_URL_2,
    });
    expect(pika.pollStatus).toHaveBeenCalledTimes(2);
    expect(pika.pollStatus.mock.calls[0]?.[0]).toEqual({
      apiKey: 'env-pika-key',
      statusUrl: PIKA_STATUS_URL,
    });
    expect(pika.pollStatus.mock.calls[1]?.[0]).toEqual({
      apiKey: 'env-pika-key',
      statusUrl: PIKA_STATUS_URL_2,
    });

    // Stated as its own assertion because a crossed status URL is the
    // failure that would actually hurt: one vendor's opaque URL handed to
    // another vendor's client, together with a live credential.
    const falSeen = fal.pollStatus.mock.calls.map((call) => String(call[0].statusUrl));
    const pikaSeen = pika.pollStatus.mock.calls.map((call) => String(call[0].statusUrl));
    expect(falSeen.every((url) => url.startsWith('https://queue.fal.run/'))).toBe(true);
    expect(pikaSeen.every((url) => url.startsWith('https://api.pika.art/'))).toBe(true);
    expect(falSeen).not.toContain(PIKA_STATUS_URL);
    expect(pikaSeen).not.toContain(falA.statusUrl);

    // Per-row ordering: findStaleInFlight sorts oldest-first and the sweeper
    // must not reorder (grouping by provider would be a plausible
    // "optimisation" that silently deprioritises the most-stuck rows).
    const touchedIds = updateStatusAndPolled.mock.calls.map((call) => call[0].id);
    expect(touchedIds).toEqual([falA.id, pikaA.id, falB.id, pikaB.id]);

    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 4, polled: 4, error: 0 });
  });
});

describe('PollStaleJobsJob — provider missing from the worker registry (deploy skew)', () => {
  it('pika row with no binding → outcome=error, tick survives, later rows still process', async () => {
    // Real deployment skew, not a hypothetical: the gateway got PIKA_API_KEY
    // and started accepting pika submits while the worker replica booted
    // without it. The worker's registry has no pika binding, so `get` throws
    // ValidationError on EVERY such row — for as long as those rows stay
    // stale. That must stay a per-row error; an escape would mean one
    // mis-set env var stops the sweeper for fal rows too.
    const metrics = makeMetrics();
    const logger = makeLogger();
    const pikaRow = pikaStaleRow({ id: PIKA_ROW_ID });
    const falA = makeStaleRow({ id: FAL_ROW_ID });
    const falB = makeStaleRow({ id: FAL_ROW_ID_2, statusUrl: FAL_STATUS_URL_2 });
    // Unresolvable row FIRST: if it aborted the tick, the two fal rows behind
    // it would never be polled and the assertion below would catch it.
    const { repo, updateStatusAndPolled } = makeRepo({ staleRows: [pikaRow, falA, falB] });
    const fal = makeProvider({ status: 'in_progress', metrics: {} });

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ fal: fal.provider }),
      clock: fixedClock(),
      logger,
      metrics,
    }).run();

    expect(result.status).toBe('partial');
    expect(result.details).toMatchObject({ scanned: 3, error: 1, polled: 2, terminated: 0 });
    expect(fal.pollStatus).toHaveBeenCalledTimes(2);
    // The unresolvable row is never written — no status, no lastPolledAt bump.
    const touchedIds = updateStatusAndPolled.mock.calls.map((call) => call[0].id);
    expect(touchedIds).toEqual([falA.id, falB.id]);
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'error',
    });
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'poll_stale_jobs_row_error',
        requestId: pikaRow.id,
        provider: 'pika',
      }),
      expect.stringContaining('per-row error'),
    );
  });
});

describe('PollStaleJobsJob — inline charge retry windows (sweeper path)', () => {
  it('unavailable charge → retried ~30s out, with no microUsd claimed', async () => {
    // `unavailable` means the provider's own billing read failed and says
    // NOTHING about the amount — so the write must carry no microUsd at all,
    // and back off further than `pending` (which is merely not-durable-yet).
    const row = pikaStaleRow();
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [row] });
    const pika = makeProvider({
      status: 'completed',
      metrics: {},
      charge: { state: 'unavailable' },
    });

    await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
    }).run();

    expect(recordProviderCharge).toHaveBeenCalledWith({
      id: row.id,
      state: 'unavailable',
      nextAttemptAt: new Date(TICK_AT.getTime() + 30_000),
    });
  });

  it('pika terminal poll with no charge block → recordProviderCharge is NOT called', async () => {
    // Absent is not the same as zero: a poll that carries no charge block
    // leaves billing untouched so the settle job's "state IS NULL" branch can
    // still pick the row up later.
    const row = pikaStaleRow();
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [row] });
    const pika = makeProvider({ status: 'completed', metrics: { inferenceTimeSec: '4' } });

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
    }).run();

    expect(recordProviderCharge).not.toHaveBeenCalled();
    expect(result.details).toMatchObject({ terminated: 1, error: 0 });
  });
});

describe('PollStaleJobsJob — a lost charge must not cost the terminal metric', () => {
  it('recordProviderCharge throws → counter AND RequestEvent were already emitted', async () => {
    // Ordering contract, not just error swallowing: the emit happens BEFORE
    // the billing side-write, so a Postgres hiccup on the charge can only lose
    // the charge (recoverable by the settle job) and never the terminal
    // metric or the analytics row (both single-shot behind the emit lock).
    const metrics = makeMetrics();
    const row = pikaStaleRow();
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [row] });
    recordProviderCharge.mockRejectedValue(new Error('Postgres pool exhausted'));
    const pika = makeProvider({
      status: 'completed',
      metrics: { inferenceTimeSec: '5' },
      charge: { state: 'settled', microUsd: 1_250 },
    });
    const emit = vi.fn(async (_event: Record<string, unknown>) => {});

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
      pricingService: makeSweeperPricing(),
      statsBuffer: { emit },
      metrics,
    }).run();

    expect(recordProviderCharge).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ terminated: 1, error: 0 });
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'pika',
      status: 'completed',
      auth_source: 'jwt',
    });
    expect(metrics.observe).toHaveBeenCalledWith(
      'gateway_request_duration_seconds',
      expect.any(Number),
      { provider: 'pika', status: 'completed' },
    );
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({ provider: 'pika', status: 'completed' });
  });
});

describe('PollStaleJobsJob — pika terminal failure (code threading + charge)', () => {
  it('failed with a code → errorCode persisted, errorMessage empty, charge still captured', async () => {
    const row = pikaStaleRow();
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [row] });
    const pika = makeProvider({
      status: 'failed',
      metrics: {},
      failure: { code: 'content_moderation', message: 'blocked prompt: "a cat wearing a crown"' },
      // A moderation rejection can still settle at zero — the provider
      // answered, it just collected nothing.
      charge: { state: 'settled', microUsd: 0 },
    });
    const emit = vi.fn(async (_event: Record<string, unknown>) => {});

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
      pricingService: makeSweeperPricing(),
      statsBuffer: { emit },
    }).run();

    const event = emit.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      status: 'failed',
      provider: 'pika',
      falRequestId: 'pika-req-1',
      errorCode: 'content_moderation',
    });
    // BOTH halves matter: the machine code is what makes a failure
    // diagnosable, and the human message is provider-influenced text that can
    // echo the prompt, so it must never be persisted (CLAUDE.md 6.3).
    expect(event?.errorMessage).toBe('');
    expect(JSON.stringify(event)).not.toContain('a cat wearing a crown');
    // microUsd 0 on a settled charge is a REAL amount (providers/types.ts) —
    // forwarded, not dropped as falsy.
    expect(recordProviderCharge).toHaveBeenCalledWith({
      id: row.id,
      state: 'settled',
      microUsd: 0,
      nextAttemptAt: null,
    });
    expect(result.details).toMatchObject({ terminated: 1, error: 0 });
  });
});

describe('PollStaleJobsJob — ancient pika row (timeout shortcut)', () => {
  it('marks timeout WITHOUT polling pika, so no charge is ever captured for it', async () => {
    const metrics = makeMetrics();
    const row = pikaStaleRow({
      // 2h ago — past the 1h ancient threshold.
      createdAt: new Date(TICK_AT.getTime() - 2 * 60 * 60 * 1000),
    });
    const { repo, recordProviderCharge, updateStatusAndPolled } = makeChargeRepo({
      staleRows: [row],
    });
    // A charge the sweeper will never see, because it never asks.
    const pika = makeProvider({
      status: 'completed',
      metrics: {},
      charge: { state: 'settled', microUsd: 900_000 },
    });

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
      metrics,
    }).run();

    expect(pika.pollStatus).not.toHaveBeenCalled();
    expect(recordProviderCharge).not.toHaveBeenCalled();
    expect(updateStatusAndPolled).toHaveBeenCalledWith({
      id: row.id,
      status: 'timeout',
      lastPolledAt: TICK_AT,
      completedAt: TICK_AT,
    });
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'pika',
      status: 'timeout',
      auth_source: 'jwt',
    });
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ timeout: 1, terminated: 0, error: 0 });

    // NOTE — pinning today's behaviour, not endorsing it. The shortcut was
    // reasoned about for fal, where an evicted job has nothing left to read.
    // Pika jobs stay readable by id after we mark them timeout, so the charge
    // above is recoverable spend: we write the row off locally while pika may
    // well have billed for it, and the only thing that can still pick it up is
    // the settle job's "state IS NULL" branch. Deliberately NOT changed here —
    // this test exists so any future fix shows up as a visible diff.
  });
});

describe('PollStaleJobsJob — terminal-protection race on a pika row', () => {
  it('updateStatusAndPolled no-op → outcome=polled, no metric emit, no charge recorded', async () => {
    // The route observed the same transition first and wrote the terminal
    // status. Everything downstream of the write belongs to the winner:
    // the metric, the RequestEvent, AND the charge. The sweeper recording the
    // charge here would be a second billing write for one transition.
    const metrics = makeMetrics();
    const row = pikaStaleRow();
    const { repo, recordProviderCharge, acquireMetricEmitLock } = makeChargeRepo({
      staleRows: [row],
      updateApplied: false,
    });
    const pika = makeProvider({
      status: 'completed',
      metrics: { inferenceTimeSec: '3' },
      charge: { state: 'settled', microUsd: 500 },
    });
    const emit = vi.fn(async (_event: Record<string, unknown>) => {});

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
      pricingService: makeSweeperPricing(),
      statsBuffer: { emit },
      metrics,
    }).run();

    expect(pika.pollStatus).toHaveBeenCalledTimes(1);
    expect(acquireMetricEmitLock).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
    expect(recordProviderCharge).not.toHaveBeenCalled();
    expect(metrics.inc).not.toHaveBeenCalledWith('gateway_requests_total', expect.anything());
    expect(metrics.inc).toHaveBeenCalledWith('worker_poll_stale_outcomes_total', {
      outcome: 'polled',
    });
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ polled: 1, terminated: 0, error: 0 });
  });
});

describe('PollStaleJobsJob — pika row with a NULL external_id', () => {
  it('sweeps to terminal without throwing; RequestEvent carries an empty falRequestId', async () => {
    // external_id is nullable (submit crashed between the provider call and
    // the UPDATE, or the provider never returned one). The sweeper keys
    // everything off OUR request id, so the row must still complete — the
    // analytics row just loses the provider-side correlation id.
    const row = pikaStaleRow({ externalId: null });
    const { repo, recordProviderCharge } = makeChargeRepo({ staleRows: [row] });
    const pika = makeProvider({
      status: 'completed',
      metrics: { inferenceTimeSec: '2' },
      charge: { state: 'settled', microUsd: 12 },
    });
    const emit = vi.fn(async (_event: Record<string, unknown>) => {});

    const result = await new PollStaleJobsJob({
      requestsRepo: repo,
      providers: makeSweeperRegistry({ pika: pika.provider }),
      clock: fixedClock(),
      pricingService: makeSweeperPricing(),
      statsBuffer: { emit },
    }).run();

    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 1, terminated: 1, error: 0 });
    expect(emit).toHaveBeenCalledTimes(1);
    expect(emit.mock.calls[0]?.[0]).toMatchObject({
      provider: 'pika',
      status: 'completed',
      falRequestId: '',
      requestId: row.id,
    });
    // Billing is keyed by our id, so a missing external id costs nothing here.
    expect(recordProviderCharge).toHaveBeenCalledWith({
      id: row.id,
      state: 'settled',
      microUsd: 12,
      nextAttemptAt: null,
    });
  });
});
