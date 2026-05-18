import {
  type Clock,
  NotFoundError,
  type ProjectId,
  ProviderError,
  RequestFailedError,
  type RequestId,
  RequestTimedOutError,
  TooEarlyError,
  toProjectId,
  toRequestId,
} from '@ai-gateway/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSummary } from '../auth/types.js';
import type { RequestRow } from '../db/schema/requests.js';
import type { QueueProvider } from '../providers/types.js';
import type { RequestsRepo } from '../repositories/requests-repo.js';
import { QueueService } from './queue-service.js';

const PROJECT_A_ID = '11111111-1111-1111-1111-111111111111';
const PROJECT_B_ID = '22222222-2222-2222-2222-222222222222';
const PROJECT_A: ProjectId = toProjectId(PROJECT_A_ID);
const PROJECT_B: ProjectId = toProjectId(PROJECT_B_ID);
const REQUEST_ID = '33333333-3333-3333-3333-333333333333';
const REQUEST_ID_BRANDED: RequestId = toRequestId(REQUEST_ID);

const STATUS_URL = 'https://queue.fal.run/fal-ai/flux/requests/abc/status';
const RESPONSE_URL = 'https://queue.fal.run/fal-ai/flux/requests/abc';

const FIXED_NOW = new Date('2026-05-15T12:00:00.000Z');

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: PROJECT_A,
    name: 'Project A',
    firebaseAud: null,
    status: 'active',
    falApiKey: null,
    rateLimitRpm: null,
    ...overrides,
  };
}

function makeRow(overrides: Partial<RequestRow> = {}): RequestRow {
  return {
    id: REQUEST_ID,
    projectId: PROJECT_A_ID,
    provider: 'fal',
    model: 'fal-ai/flux/dev',
    externalId: 'fal-req-abc',
    status: 'queued',
    authSource: 'jwt',
    statusUrl: STATUS_URL,
    responseUrl: RESPONSE_URL,
    providerMetadata: {},
    metricEmittedAt: null,
    createdAt: new Date('2026-05-15T11:59:00Z'),
    completedAt: null,
    lastPolledAt: null,
    ...overrides,
  };
}

function makeProvider(): QueueProvider & {
  submit: ReturnType<typeof vi.fn>;
  pollStatus: ReturnType<typeof vi.fn>;
  fetchResult: ReturnType<typeof vi.fn>;
} {
  return {
    submit: vi.fn(),
    pollStatus: vi.fn(),
    fetchResult: vi.fn(),
  };
}

function makeRepo(): RequestsRepo & {
  insert: ReturnType<typeof vi.fn>;
  findById: ReturnType<typeof vi.fn>;
  updateStatusAndPolled: ReturnType<typeof vi.fn>;
  acquireMetricEmitLock: ReturnType<typeof vi.fn>;
} {
  return {
    insert: vi.fn(),
    findById: vi.fn(),
    updateStatusAndPolled: vi.fn(),
    acquireMetricEmitLock: vi.fn(),
  };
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

const fixedClock: Clock = { now: () => FIXED_NOW };

describe('QueueService.submit', () => {
  let provider: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeRepo>;
  let service: QueueService;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    provider = makeProvider();
    repo = makeRepo();
    logger = makeLogger();
    service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      logger,
    });
  });

  it('happy path: calls provider.submit, persists row, returns DTO with our request_id', async () => {
    provider.submit.mockResolvedValue({
      requestId: 'fal-req-abc',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow());

    const result = await service.submit({
      project: makeProject(),
      authSource: 'jwt',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: { prompt: 'a cat' },
    });

    expect(provider.submit).toHaveBeenCalledWith({
      apiKey: 'env-default-key',
      model: 'fal-ai/flux/dev',
      input: { prompt: 'a cat' },
      signal: undefined,
    });
    expect(repo.insert).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_A_ID,
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        externalId: 'fal-req-abc',
        status: 'queued',
        authSource: 'jwt',
        statusUrl: STATUS_URL,
        responseUrl: RESPONSE_URL,
      }),
    );
    expect(result).toEqual({
      requestId: REQUEST_ID_BRANDED,
      status: 'queued',
      statusUrl: `/v1/queue/status/${REQUEST_ID}`,
      resultUrl: `/v1/queue/result/${REQUEST_ID}`,
    });
  });

  it('uses project.falApiKey override when present (per-project key)', async () => {
    provider.submit.mockResolvedValue({
      requestId: 'x',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow());

    await service.submit({
      project: makeProject({ falApiKey: 'project-specific-key' }),
      authSource: 'api_key',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
    });

    expect(provider.submit).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'project-specific-key' }),
    );
  });

  it('forwards the AbortSignal to provider.submit', async () => {
    const signal = new AbortController().signal;
    provider.submit.mockResolvedValue({
      requestId: 'x',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow());

    await service.submit({
      project: makeProject(),
      authSource: 'jwt',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
      signal,
    });

    expect(provider.submit).toHaveBeenCalledWith(expect.objectContaining({ signal }));
  });

  it('propagates provider.submit error WITHOUT touching the DB (no orphan row)', async () => {
    // Order-of-operations contract: provider call first; if it throws,
    // we never write a row. The opposite would create rows pointing at
    // jobs that don't exist on fal — worse than no row at all.
    const providerErr = new ProviderError('fal returned 503');
    provider.submit.mockRejectedValue(providerErr);

    await expect(
      service.submit({
        project: makeProject(),
        authSource: 'jwt',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        input: {},
      }),
    ).rejects.toBe(providerErr);
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it('logs error AND throws ProviderError on DB insert failure after successful submit (orphan path)', async () => {
    // This is the rare-but-real failure mode from D1 decision #1:
    // provider acknowledged the job, but our INSERT failed. We must
    // (a) log loud enough for orphan-detection (TODO #15) to pick up,
    // (b) surface as 5xx to the client so they don't think the
    // submission succeeded.
    provider.submit.mockResolvedValue({
      requestId: 'fal-req-orphan',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    const dbErr = new Error('Postgres pool exhausted');
    repo.insert.mockRejectedValue(dbErr);

    await expect(
      service.submit({
        project: makeProject(),
        authSource: 'jwt',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        input: {},
      }),
    ).rejects.toBeInstanceOf(ProviderError);

    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        // event tag is the grep/Sentry-grouping key (S5 review item 1).
        // Pinned here so a careless future refactor that drops it
        // breaks loudly.
        event: 'orphan_request',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        projectId: PROJECT_A_ID,
        externalId: 'fal-req-orphan',
        err: dbErr,
        cause: dbErr,
      }),
      expect.stringContaining('orphan'),
    );
  });
});

describe('QueueService.getStatus', () => {
  let provider: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeRepo>;
  let service: QueueService;
  let logger: ReturnType<typeof makeLogger>;

  beforeEach(() => {
    provider = makeProvider();
    repo = makeRepo();
    logger = makeLogger();
    service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      logger,
    });
  });

  it('returns 404 when row is missing (tenant-scoped findById returns null)', async () => {
    repo.findById.mockResolvedValue(null);
    await expect(
      service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(provider.pollStatus).not.toHaveBeenCalled();
  });

  it('returns 404 on cross-project access (repo.findById returns null for foreign tenant)', async () => {
    // Pin the info-hiding contract: the SAME response that "unknown id"
    // gets. Caller can't probe existence by random UUID across tenants.
    repo.findById.mockResolvedValue(null);
    await expect(
      service.getStatus({
        requestId: REQUEST_ID_BRANDED,
        project: makeProject({ id: PROJECT_B }),
      }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('does NOT poll fal when row is already terminal — returns cached status', async () => {
    repo.findById.mockResolvedValue(makeRow({ status: 'completed' }));
    const result = await service.getStatus({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject(),
    });
    expect(result.status).toBe('completed');
    expect(provider.pollStatus).not.toHaveBeenCalled();
    expect(repo.updateStatusAndPolled).not.toHaveBeenCalled();
  });

  it('non-terminal row: polls fal, persists, returns upstream status', async () => {
    repo.findById.mockResolvedValue(makeRow({ status: 'queued' }));
    provider.pollStatus.mockResolvedValue({ status: 'in_progress', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);

    const result = await service.getStatus({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject(),
    });

    expect(provider.pollStatus).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'env-default-key',
        statusUrl: STATUS_URL,
      }),
    );
    expect(repo.updateStatusAndPolled).toHaveBeenCalledWith({
      id: REQUEST_ID_BRANDED,
      status: 'in_progress',
      lastPolledAt: FIXED_NOW,
    });
    expect(result.status).toBe('in_progress');
  });

  it('non-terminal → terminal: sets completedAt to clock.now() in the update', async () => {
    // This is what S9 will hang `gateway_request_duration_seconds` on.
    // Pinning the captured time pins the contract.
    repo.findById.mockResolvedValue(makeRow({ status: 'in_progress' }));
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.updateStatusAndPolled).toHaveBeenCalledWith({
      id: REQUEST_ID_BRANDED,
      status: 'completed',
      lastPolledAt: FIXED_NOW,
      completedAt: FIXED_NOW,
    });
  });

  it('stale-observer path: terminal protection returns false → warn log + re-read fresh row', async () => {
    // Sequence:
    //  1. findById returns 'queued' row (initial read)
    //  2. provider.pollStatus says it's 'completed' (our view)
    //  3. updateStatusAndPolled returns false (someone else already
    //     wrote 'failed' between steps 1 and 3 — race scenario from
    //     S3 review)
    //  4. We re-read; row now shows 'failed' (the actual truth)
    //  5. Return DTO with status='failed', NOT our stale 'completed'
    repo.findById
      .mockResolvedValueOnce(makeRow({ status: 'queued' }))
      .mockResolvedValueOnce(makeRow({ status: 'failed' }));
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(false);

    const result = await service.getStatus({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject(),
    });

    expect(result.status).toBe('failed');
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: REQUEST_ID_BRANDED,
        observedStatus: 'completed',
      }),
      expect.stringContaining('stale observer'),
    );
  });

  it('stale-observer path: row vanished between writes → 404', async () => {
    // Defensive: if the DB layer somehow lost the row between our two
    // reads (operator deletion, replication weirdness), surface as
    // NotFoundError rather than crash or fabricate a status.
    repo.findById.mockResolvedValueOnce(makeRow({ status: 'queued' })).mockResolvedValueOnce(null);
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(false);

    await expect(
      service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(NotFoundError);
  });

  it('uses project.falApiKey override when polling', async () => {
    repo.findById.mockResolvedValue(makeRow({ status: 'in_progress' }));
    provider.pollStatus.mockResolvedValue({ status: 'in_progress', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);

    await service.getStatus({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject({ falApiKey: 'project-key' }),
    });

    expect(provider.pollStatus).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'project-key' }),
    );
  });
});

describe('QueueService.getResult', () => {
  let provider: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeRepo>;
  let service: QueueService;

  beforeEach(() => {
    provider = makeProvider();
    repo = makeRepo();
    service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
    });
  });

  it('returns 404 when row is missing', async () => {
    repo.findById.mockResolvedValue(null);
    await expect(
      service.getResult({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(NotFoundError);
    expect(provider.fetchResult).not.toHaveBeenCalled();
  });

  it('throws TooEarlyError (425) for queued requests', async () => {
    repo.findById.mockResolvedValue(makeRow({ status: 'queued' }));
    await expect(
      service.getResult({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(TooEarlyError);
    expect(provider.fetchResult).not.toHaveBeenCalled();
  });

  it('throws TooEarlyError (425) for in_progress requests', async () => {
    repo.findById.mockResolvedValue(makeRow({ status: 'in_progress' }));
    await expect(
      service.getResult({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(TooEarlyError);
  });

  it('throws RequestFailedError (422 REQUEST_FAILED) for failed terminal status', async () => {
    // S5 review item 3: status endpoint surfaces 'failed' to the
    // client; the result endpoint must give a matching shape, not
    // a 404 that suggests "this request never existed". Typed error
    // → client picks the right retry decision (resubmit vs retry).
    repo.findById.mockResolvedValue(makeRow({ status: 'failed' }));
    await expect(
      service.getResult({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(RequestFailedError);
    expect(provider.fetchResult).not.toHaveBeenCalled();
  });

  it('throws RequestTimedOutError (422 REQUEST_TIMED_OUT) for timeout terminal status', async () => {
    repo.findById.mockResolvedValue(makeRow({ status: 'timeout' }));
    await expect(
      service.getResult({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(RequestTimedOutError);
    expect(provider.fetchResult).not.toHaveBeenCalled();
  });

  it('happy path: completed row → fetches from provider, returns raw output', async () => {
    repo.findById.mockResolvedValue(makeRow({ status: 'completed' }));
    const falPayload = {
      images: [{ url: 'https://v3.fal.media/files/abc/cat.png' }],
      seed: 12345,
    };
    provider.fetchResult.mockResolvedValue({ output: falPayload });

    const result = await service.getResult({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject(),
    });

    expect(provider.fetchResult).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'env-default-key',
        responseUrl: RESPONSE_URL,
      }),
    );
    // Raw pass-through: every byte fal returned is forwarded unchanged.
    expect(result.output).toBe(falPayload);
  });

  it('uses project.falApiKey override when fetching', async () => {
    repo.findById.mockResolvedValue(makeRow({ status: 'completed' }));
    provider.fetchResult.mockResolvedValue({ output: {} });

    await service.getResult({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject({ falApiKey: 'override' }),
    });

    expect(provider.fetchResult).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'override' }),
    );
  });
});

describe('QueueService — apiKey resolution', () => {
  it('default key path: tenant has no override', async () => {
    const provider = makeProvider();
    const repo = makeRepo();
    provider.submit.mockResolvedValue({
      requestId: 'x',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow());
    const service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-key-xyz',
      clock: fixedClock,
    });

    await service.submit({
      project: makeProject({ falApiKey: null }),
      authSource: 'jwt',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
    });

    expect(provider.submit).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'env-key-xyz' }),
    );
  });

  it('override key path: tenant has falApiKey set', async () => {
    const provider = makeProvider();
    const repo = makeRepo();
    provider.submit.mockResolvedValue({
      requestId: 'x',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow());
    const service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-key-xyz',
      clock: fixedClock,
    });

    await service.submit({
      project: makeProject({ falApiKey: 'per-project-key' }),
      authSource: 'jwt',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
    });

    expect(provider.submit).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'per-project-key' }),
    );
  });
});

describe('QueueService — clock usage', () => {
  it('captures clock.now() at exactly the right moments (no Date.now() shortcut)', async () => {
    // Per the Clock contract from shared/clock.ts: services never call
    // Date.now() directly. Pinning that here so a careless refactor
    // can't reintroduce the global dependency.
    const provider = makeProvider();
    const repo = makeRepo();
    const now = vi.fn().mockReturnValue(FIXED_NOW);
    const clock: Clock = { now: now as () => Date };

    provider.submit.mockResolvedValue({
      requestId: 'x',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow());

    const service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'k',
      clock,
    });

    // submit doesn't touch the clock — no clock call expected.
    await service.submit({
      project: makeProject(),
      authSource: 'jwt',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
    });
    expect(now).toHaveBeenCalledTimes(0);

    // getStatus on a non-terminal row → exactly one clock call (for
    // lastPolledAt + completedAt when terminal — same Date instance).
    repo.findById.mockResolvedValue(makeRow({ status: 'queued' }));
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);
    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });
    expect(now).toHaveBeenCalledTimes(1);
  });
});
