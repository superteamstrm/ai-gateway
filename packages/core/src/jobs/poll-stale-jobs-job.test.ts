import { type Clock, ValidationError, toProjectId, toRequestId } from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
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
