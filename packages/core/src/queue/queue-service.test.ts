import {
  type Clock,
  NotFoundError,
  type ProjectId,
  ProviderAuthError,
  ProviderContentError,
  ProviderError,
  ProviderRateLimitError,
  RequestFailedError,
  type RequestId,
  RequestTimedOutError,
  TooEarlyError,
  ValidationError,
  toProjectId,
  toRequestId,
} from '@ai-gateway/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSummary } from '../auth/types.js';
import type { RequestRow } from '../db/schema/requests.js';
import { type ProviderBinding, ProviderRegistry } from '../providers/registry.js';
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
    resultOutcomeRecordedAt: null,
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
  acquireResultOutcomeLock: ReturnType<typeof vi.fn>;
} {
  return {
    insert: vi.fn(),
    findById: vi.fn(),
    updateStatusAndPolled: vi.fn(),
    acquireMetricEmitLock: vi.fn(),
    // Default: first /result fetch wins the idempotency lock.
    acquireResultOutcomeLock: vi.fn(async () => true),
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

describe('QueueService.submit — submission counter (S9)', () => {
  let provider: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeRepo>;
  let service: QueueService;
  let metrics: { inc: ReturnType<typeof vi.fn>; observe: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    provider = makeProvider();
    repo = makeRepo();
    metrics = { inc: vi.fn(), observe: vi.fn() };
    service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      metrics: metrics as unknown as Parameters<typeof QueueService>[0]['metrics'],
    });
  });

  it('happy path: emits gateway_requests_submitted_total with bounded labels', async () => {
    provider.submit.mockResolvedValue({
      requestId: 'fal-req-abc',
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
    });

    // Exact-equality match on labels: any future drift (a label
    // added or removed) fails fast. Cardinality is the load-bearing
    // invariant — model / project_id / request_id MUST NOT appear.
    expect(metrics.inc).toHaveBeenCalledTimes(1);
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_submitted_total', {
      provider: 'fal',
      auth_source: 'jwt',
    });
  });

  it('label reflects api_key auth_source when caller arrived via API key', async () => {
    provider.submit.mockResolvedValue({
      requestId: 'x',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow());
    await service.submit({
      project: makeProject(),
      authSource: 'api_key',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
    });
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_submitted_total', {
      provider: 'fal',
      auth_source: 'api_key',
    });
  });

  it('submitted_total NOT emitted on provider.submit failure, but gateway_submit_failed_total IS', async () => {
    // gateway_requests_submitted_total only ticks for requests we took
    // responsibility for — a provider failure is NOT a submission. But it
    // IS counted by gateway_submit_failed_total (reason = AppError code) so
    // a fal locked / exhausted-balance / provider-down storm stays visible.
    provider.submit.mockRejectedValue(
      new ProviderAuthError('fal submit rejected our API key (403)'),
    );
    await expect(
      service.submit({
        project: makeProject(),
        authSource: 'jwt',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        input: {},
      }),
    ).rejects.toBeInstanceOf(ProviderAuthError);
    expect(metrics.inc).not.toHaveBeenCalledWith(
      'gateway_requests_submitted_total',
      expect.anything(),
    );
    expect(metrics.inc).toHaveBeenCalledWith('gateway_submit_failed_total', {
      provider: 'fal',
      reason: 'PROVIDER_AUTH_FAILED',
    });
  });

  it('a client-input 4xx from the provider does NOT page, but IS recorded per-project', async () => {
    // `gateway_submit_failed_total` drives a Telegram alert on ANY increase.
    // An unknown model / a body the provider rejects is the CLIENT being
    // wrong, not something an operator can fix — counting it would let a
    // typo wake the on-call about a perfectly healthy provider. It matters
    // most for pika, whose models are checked against a LOCAL allowlist, so
    // a bad one never even reaches the provider.
    provider.submit.mockRejectedValue(
      new ValidationError('PikaQueueProvider.submit: unknown pika model "pika/nope/x"'),
    );

    await expect(
      service.submit({
        project: makeProject(),
        authSource: 'jwt',
        provider: 'fal',
        model: 'pika/nope/x',
        input: {},
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    expect(metrics.inc).not.toHaveBeenCalledWith('gateway_submit_failed_total', expect.anything());
    // Nor the submission counter — nothing was actually submitted.
    expect(metrics.inc).not.toHaveBeenCalledWith(
      'gateway_requests_submitted_total',
      expect.anything(),
    );
    // The per-project `request_events` row IS still written for client
    // errors — worth seeing in Grafana, just not worth paging for. That
    // producer is asserted where the stats buffer is wired.
  });

  it('an upstream 429 DOES page — rate limiting is operator-actionable', async () => {
    provider.submit.mockRejectedValue(new ProviderRateLimitError('fal throttled us'));

    await expect(
      service.submit({
        project: makeProject(),
        authSource: 'jwt',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        input: {},
      }),
    ).rejects.toBeInstanceOf(ProviderRateLimitError);

    expect(metrics.inc).toHaveBeenCalledWith('gateway_submit_failed_total', {
      provider: 'fal',
      reason: 'PROVIDER_RATE_LIMIT',
    });
  });

  it('submitted_total NOT emitted on orphan (DB insert fail), but gateway_submit_failed_total{reason=ORPHAN} IS', async () => {
    // The orphan_request is NOT a submission (it never entered our state
    // machine), so submitted_total stays untouched — but it's a real
    // pre-request failure (we owe fal for a job we can't track), counted
    // under reason='ORPHAN' so it's visible/alertable.
    provider.submit.mockResolvedValue({
      requestId: 'fal-req-orphan',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    repo.insert.mockRejectedValue(new Error('Postgres pool exhausted'));
    await expect(
      service.submit({
        project: makeProject(),
        authSource: 'jwt',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        input: {},
      }),
    ).rejects.toBeInstanceOf(ProviderError);
    expect(metrics.inc).not.toHaveBeenCalledWith(
      'gateway_requests_submitted_total',
      expect.anything(),
    );
    expect(metrics.inc).toHaveBeenCalledWith('gateway_submit_failed_total', {
      provider: 'fal',
      reason: 'ORPHAN',
    });
  });

  it('emits a status=failed RequestEvent (per-project, errorCode=reason) to the stats buffer on submit failure', async () => {
    const statsBuffer = { emit: vi.fn(async () => {}) };
    const svc = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      metrics: metrics as unknown as Parameters<typeof QueueService>[0]['metrics'],
      statsBuffer: statsBuffer as unknown as Parameters<typeof QueueService>[0]['statsBuffer'],
    });
    provider.submit.mockRejectedValue(
      new ProviderAuthError('fal submit rejected (403 User is locked)'),
    );

    await expect(
      svc.submit({
        project: makeProject(),
        authSource: 'api_key',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        input: {},
      }),
    ).rejects.toBeInstanceOf(ProviderAuthError);

    expect(statsBuffer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        httpStatus: 500,
        errorCode: 'PROVIDER_AUTH_FAILED',
        projectId: PROJECT_A_ID,
        endpoint: '/v1/queue/submit',
        authSource: 'api_key',
        requestId: '',
        falRequestId: '',
        costUsd: null,
        errorMessage: '', // prompt-bearing detail stays in logs, not ClickHouse
      }),
    );
  });
});

describe('QueueService.getStatus', () => {
  let provider: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeRepo>;
  let service: QueueService;
  let logger: ReturnType<typeof makeLogger>;
  let metrics: { inc: ReturnType<typeof vi.fn>; observe: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    provider = makeProvider();
    repo = makeRepo();
    logger = makeLogger();
    metrics = { inc: vi.fn(), observe: vi.fn() };
    service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      logger,
      metrics: metrics as unknown as Parameters<typeof QueueService>[0]['metrics'],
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

  it('stale-observer path: warn log carries event="stale_observer" + operation="getStatus" (TODO #18 / Stage 11 C8)', async () => {
    repo.findById
      .mockResolvedValueOnce(makeRow({ status: 'queued' }))
      .mockResolvedValueOnce(makeRow({ status: 'failed' }));
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(false);

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'stale_observer',
        operation: 'getStatus',
      }),
      expect.stringContaining('stale observer'),
    );
  });

  it('stale-observer path: emits gateway_stale_observer_total{operation:"getStatus"} counter (TODO #18)', async () => {
    repo.findById
      .mockResolvedValueOnce(makeRow({ status: 'queued' }))
      .mockResolvedValueOnce(makeRow({ status: 'failed' }));
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(false);

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(metrics.inc).toHaveBeenCalledWith('gateway_stale_observer_total', {
      operation: 'getStatus',
    });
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

describe('QueueService.getStatus — metric emission on terminal transition (S9)', () => {
  let provider: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeRepo>;
  let service: QueueService;
  let metrics: { inc: ReturnType<typeof vi.fn>; observe: ReturnType<typeof vi.fn> };
  const CREATED_AT = new Date('2026-05-15T11:59:00.000Z');
  // FIXED_NOW is 2026-05-15T12:00:00Z, 60s after CREATED_AT — the
  // duration the histogram assertions below expect.

  beforeEach(() => {
    provider = makeProvider();
    repo = makeRepo();
    metrics = { inc: vi.fn(), observe: vi.fn() };
    service = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      metrics: metrics as unknown as Parameters<typeof QueueService>[0]['metrics'],
    });
  });

  it('transition to completed + emit-lock won → counter + histogram emitted with bounded labels', async () => {
    repo.findById.mockResolvedValue(
      makeRow({ status: 'in_progress', authSource: 'jwt', createdAt: CREATED_AT }),
    );
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);
    repo.acquireMetricEmitLock.mockResolvedValue(true);

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.acquireMetricEmitLock).toHaveBeenCalledWith(REQUEST_ID_BRANDED);

    // Counter: bounded labels (provider, status, auth_source). No
    // unbounded values (request_id, project_id, model) — pinned by
    // exact-equality so a future "helpful" addition fails fast.
    expect(metrics.inc).toHaveBeenCalledTimes(1);
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'fal',
      status: 'completed',
      auth_source: 'jwt',
    });

    // Histogram: subset of labels (no auth_source — keeps bucket
    // count tractable). Value is wall-time the request lived in our
    // system: (completedAt - createdAt) / 1000 seconds. FIXED_NOW is
    // exactly 60s after CREATED_AT.
    expect(metrics.observe).toHaveBeenCalledTimes(1);
    expect(metrics.observe).toHaveBeenCalledWith('gateway_request_duration_seconds', 60, {
      provider: 'fal',
      status: 'completed',
    });
  });

  it('terminal=failed + auth_source=api_key — labels reflect those values', async () => {
    // Tabulated check that auth_source and terminal status flow
    // through correctly. failed is a real terminal value we'll see
    // in prod, not just completed.
    repo.findById.mockResolvedValue(
      makeRow({ status: 'queued', authSource: 'api_key', createdAt: CREATED_AT }),
    );
    provider.pollStatus.mockResolvedValue({ status: 'failed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);
    repo.acquireMetricEmitLock.mockResolvedValue(true);

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'fal',
      status: 'failed',
      auth_source: 'api_key',
    });
  });

  it('transition observed but emit-lock LOST → no metric calls (exactly-once across observers)', async () => {
    // Stage 8 sweeper got there first (acquireMetricEmitLock returns
    // false). Our /status call still returns the right DTO; metrics
    // stay quiet to preserve exactly-once.
    repo.findById.mockResolvedValue(makeRow({ status: 'in_progress', createdAt: CREATED_AT }));
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);
    repo.acquireMetricEmitLock.mockResolvedValue(false);

    const result = await service.getStatus({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject(),
    });

    expect(result.status).toBe('completed');
    expect(repo.acquireMetricEmitLock).toHaveBeenCalledTimes(1);
    expect(metrics.inc).not.toHaveBeenCalled();
    expect(metrics.observe).not.toHaveBeenCalled();
  });

  it('non-terminal upstream (in_progress) → no transition, no emit-lock probe, no metrics', async () => {
    // Most-common-by-far case in production: client polls a request
    // that's still in flight. We persist the update for last_polled_at
    // freshness, but no metric emission because no transition to
    // terminal happened.
    repo.findById.mockResolvedValue(makeRow({ status: 'queued', createdAt: CREATED_AT }));
    provider.pollStatus.mockResolvedValue({ status: 'in_progress', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.acquireMetricEmitLock).not.toHaveBeenCalled();
    expect(metrics.inc).not.toHaveBeenCalled();
    expect(metrics.observe).not.toHaveBeenCalled();
  });

  it('cached-terminal path (row already terminal at findById) → no emit attempt', async () => {
    // The transition emit already happened on the call that
    // first observed it. Subsequent /status reads of an already-
    // terminal row return cached and skip everything — no fal call,
    // no UPDATE, no emit-lock probe.
    repo.findById.mockResolvedValue(makeRow({ status: 'completed', createdAt: CREATED_AT }));

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.acquireMetricEmitLock).not.toHaveBeenCalled();
    expect(metrics.inc).not.toHaveBeenCalled();
    expect(metrics.observe).not.toHaveBeenCalled();
  });

  it('stale-observer path (updateStatusAndPolled returns false) → no TERMINAL metric calls (but stale_observer counter DOES fire)', async () => {
    // Pin the single-writer guarantee for the TERMINAL metrics
    // (gateway_requests_total + gateway_request_duration_seconds) —
    // the other writer emits on their happy path, this one stays
    // quiet for terminal counters.
    //
    // The stale-observer counter (Stage 11 C8) is a SEPARATE signal —
    // it fires here per design to track the race rate. Asserted
    // explicitly so a future regression that re-suppresses it
    // (mistaking it for "terminal metric") fails loudly.
    repo.findById
      .mockResolvedValueOnce(makeRow({ status: 'queued', createdAt: CREATED_AT }))
      .mockResolvedValueOnce(makeRow({ status: 'failed', createdAt: CREATED_AT }));
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(false);

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.acquireMetricEmitLock).not.toHaveBeenCalled();
    // Terminal counters NOT incremented (single-writer guarantee).
    expect(metrics.inc).not.toHaveBeenCalledWith('gateway_requests_total', expect.anything());
    expect(metrics.observe).not.toHaveBeenCalled();
    // Stale-observer counter IS incremented (Stage 11 C8 / TODO #18).
    expect(metrics.inc).toHaveBeenCalledWith('gateway_stale_observer_total', {
      operation: 'getStatus',
    });
  });

  it('duration is clamped at 0 (defensive against clock skew)', async () => {
    // Postgres NOW() in acquireMetricEmitLock vs JS clock.now() for
    // completedAt — if the gateway's wall clock is behind the DB,
    // completedAt could land before createdAt. Math.max(0, ...) in
    // emitTerminalMetrics keeps us from emitting a negative
    // observation, which Prometheus would reject.
    const future = new Date(FIXED_NOW.getTime() + 1000); // 1s after "now"
    repo.findById.mockResolvedValue(makeRow({ status: 'queued', createdAt: future }));
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);
    repo.acquireMetricEmitLock.mockResolvedValue(true);

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    const [, observedValue] = metrics.observe.mock.calls[0] ?? [];
    expect(observedValue).toBe(0);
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

  it('counts gateway_result_empty_total when fal returns a content error (completed but no output)', async () => {
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const svc = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      metrics: metrics as unknown as Parameters<typeof QueueService>[0]['metrics'],
    });
    repo.findById.mockResolvedValue(makeRow({ status: 'completed' }));
    provider.fetchResult.mockRejectedValue(
      new ProviderContentError('fal fetchResult produced no usable output', {
        providerErrorType: 'no_media_generated',
      }),
    );

    await expect(
      svc.getResult({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(ProviderContentError);

    // The job was completed (billed) but gave nothing — must be visible.
    expect(metrics.inc).toHaveBeenCalledWith('gateway_result_empty_total', {
      provider: 'fal',
      reason: 'no_media_generated',
    });
  });

  it('persists a per-project failed history row (no cost) on a content error, gated by the result-outcome lock', async () => {
    const statsBuffer = { emit: vi.fn(async () => {}) };
    repo.acquireResultOutcomeLock.mockResolvedValue(true);
    const svc = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      statsBuffer: statsBuffer as unknown as Parameters<typeof QueueService>[0]['statsBuffer'],
    });
    repo.findById.mockResolvedValue(
      makeRow({ status: 'completed', externalId: 'fal-req-xyz', authSource: 'api_key' }),
    );
    provider.fetchResult.mockRejectedValue(
      new ProviderContentError('fal fetchResult produced no usable output', {
        providerErrorType: 'no_media_generated',
      }),
    );

    await expect(
      svc.getResult({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(ProviderContentError);

    // Idempotency lock claimed for this request id.
    expect(repo.acquireResultOutcomeLock).toHaveBeenCalledWith(REQUEST_ID_BRANDED);
    // Exactly one history row — status=failed, endpoint=/v1/queue/result,
    // NO cost (the billed cost lives on the `completed` row), both ids
    // carried, error_code = fal error_type, error_message EMPTY (§6.3).
    expect(statsBuffer.emit).toHaveBeenCalledTimes(1);
    expect(statsBuffer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_A,
        projectName: 'Project A',
        provider: 'fal',
        model: 'fal-ai/flux/dev',
        endpoint: '/v1/queue/result',
        status: 'failed',
        httpStatus: 422,
        costUsd: null,
        authSource: 'api_key',
        requestId: REQUEST_ID_BRANDED,
        falRequestId: 'fal-req-xyz',
        errorCode: 'no_media_generated',
        errorMessage: '',
      }),
    );
  });

  it('does NOT emit a second history row when the result-outcome lock is already taken (repeated /result poll)', async () => {
    const statsBuffer = { emit: vi.fn(async () => {}) };
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    // Lock already claimed by an earlier fetch → this poll must no-op the row.
    repo.acquireResultOutcomeLock.mockResolvedValue(false);
    const svc = new QueueService({
      provider,
      requestsRepo: repo,
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
      metrics: metrics as unknown as Parameters<typeof QueueService>[0]['metrics'],
      statsBuffer: statsBuffer as unknown as Parameters<typeof QueueService>[0]['statsBuffer'],
    });
    repo.findById.mockResolvedValue(makeRow({ status: 'completed' }));
    provider.fetchResult.mockRejectedValue(
      new ProviderContentError('fal fetchResult produced no usable output', {
        providerErrorType: 'content_policy_violation',
      }),
    );

    await expect(
      svc.getResult({ requestId: REQUEST_ID_BRANDED, project: makeProject() }),
    ).rejects.toBeInstanceOf(ProviderContentError);

    expect(repo.acquireResultOutcomeLock).toHaveBeenCalledWith(REQUEST_ID_BRANDED);
    // No duplicate history row...
    expect(statsBuffer.emit).not.toHaveBeenCalled();
    // ...but the Prometheus counter still fires (coarse rate signal, not
    // gated by the once-per-request CH lock).
    expect(metrics.inc).toHaveBeenCalledWith('gateway_result_empty_total', {
      provider: 'fal',
      reason: 'content_policy_violation',
    });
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

// ---------------------------------------------------------------------------
// Multi-provider dispatch (ProviderRegistry).
//
// Every describe above builds the service through the pre-registry
// `{ provider, defaultFalApiKey }` shorthand — which is exactly what makes the
// back-compat block below load-bearing: the day that shorthand stops resolving
// `project.falApiKey ?? defaultFalApiKey`, all of them keep passing while
// production bills the wrong fal account.
// ---------------------------------------------------------------------------

const PIKA_STATUS_URL = 'https://api.pika.art/generate/pika-req-1/status';
const PIKA_RESPONSE_URL = 'https://api.pika.art/generate/pika-req-1';

/** Provider text that echoes the prompt — must never reach analytics (§6.3). */
const PROMPT_ECHOING_FAILURE = {
  code: 'content_moderation',
  message: 'blocked prompt: "a cat wearing a crown"',
};

/**
 * Registry with the two binding shapes that matter: fal carries a per-project
 * key override, Pika deliberately does NOT (registry.ts — widening
 * ProjectSummary would cost a rolling-deploy cache-miss storm).
 */
function makeRegistry(bindings: { fal?: QueueProvider; pika?: QueueProvider }): ProviderRegistry {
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
function makeChargeRepo() {
  return Object.assign(makeRepo(), { recordProviderCharge: vi.fn(async () => {}) });
}

/** Minimal pricing stub — enough for the RequestEvent producer to run. */
function makePricing() {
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

describe('QueueService — constructor forms', () => {
  it('back-compat: {provider, defaultFalApiKey} still resolves project.falApiKey ?? defaultFalApiKey', async () => {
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
      defaultFalApiKey: 'env-default-key',
      clock: fixedClock,
    });

    await service.submit({
      project: makeProject({ falApiKey: null }),
      authSource: 'jwt',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
    });
    expect(provider.submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiKey: 'env-default-key' }),
    );

    await service.submit({
      project: makeProject({ falApiKey: 'project-key' }),
      authSource: 'jwt',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
    });
    expect(provider.submit).toHaveBeenLastCalledWith(
      expect.objectContaining({ apiKey: 'project-key' }),
    );

    // ...and the same shorthand still serves the poll path.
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

  it('throws ValidationError when neither `providers` nor the {provider, defaultFalApiKey} pair is supplied', () => {
    const repo = makeRepo();
    expect(() => new QueueService({ requestsRepo: repo, clock: fixedClock })).toThrow(
      ValidationError,
    );
    // Half a pair is not a pair. A provider with no key would forward
    // `undefined` upstream and surface as a 401 storm at runtime instead of
    // failing at construction time.
    expect(
      () => new QueueService({ provider: makeProvider(), requestsRepo: repo, clock: fixedClock }),
    ).toThrow(ValidationError);
    expect(
      () => new QueueService({ requestsRepo: repo, defaultFalApiKey: 'k', clock: fixedClock }),
    ).toThrow(ValidationError);
  });
});

describe('QueueService — multi-provider dispatch (registry)', () => {
  let fal: ReturnType<typeof makeProvider>;
  let pika: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeRepo>;
  let metrics: { inc: ReturnType<typeof vi.fn>; observe: ReturnType<typeof vi.fn> };

  beforeEach(() => {
    fal = makeProvider();
    pika = makeProvider();
    repo = makeRepo();
    metrics = { inc: vi.fn(), observe: vi.fn() };
  });

  function makeService(providers: ProviderRegistry): QueueService {
    return new QueueService({
      providers,
      requestsRepo: repo,
      clock: fixedClock,
      metrics: metrics as unknown as Parameters<typeof QueueService>[0]['metrics'],
    });
  }

  it('submit dispatches to the binding for the requested provider and never touches the other', async () => {
    pika.submit.mockResolvedValue({
      requestId: 'pika-req-1',
      statusUrl: PIKA_STATUS_URL,
      responseUrl: PIKA_RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow({ provider: 'pika' }));

    await makeService(makeRegistry({ fal, pika })).submit({
      project: makeProject(),
      authSource: 'jwt',
      provider: 'pika',
      model: 'pika-2.2',
      input: { prompt: 'a cat' },
    });

    expect(pika.submit).toHaveBeenCalledWith({
      apiKey: 'env-pika-key',
      model: 'pika-2.2',
      input: { prompt: 'a cat' },
      signal: undefined,
    });
    expect(fal.submit).not.toHaveBeenCalled();
    expect(repo.insert).toHaveBeenCalledWith(expect.objectContaining({ provider: 'pika' }));
  });

  it('submit for a provider NOT in the registry throws ValidationError and records NO metric', async () => {
    // Dispatch happens BEFORE the try, so a client typo (or a deployment that
    // simply does not enable Pika) is a 400 and stays out of
    // gateway_submit_failed_total — that counter pages the on-call, and a
    // healthy provider must not be blamed for a caller's mistake.
    const service = makeService(makeRegistry({ fal }));

    await expect(
      service.submit({
        project: makeProject(),
        authSource: 'jwt',
        provider: 'pika',
        model: 'pika-2.2',
        input: {},
      }),
    ).rejects.toBeInstanceOf(ValidationError);

    expect(metrics.inc).not.toHaveBeenCalled();
    expect(metrics.observe).not.toHaveBeenCalled();
    expect(fal.submit).not.toHaveBeenCalled();
    expect(repo.insert).not.toHaveBeenCalled();
  });

  it('getStatus dispatches on the ROW provider, not on anything the caller passes', async () => {
    repo.findById.mockResolvedValue(
      makeRow({ provider: 'pika', status: 'in_progress', statusUrl: PIKA_STATUS_URL }),
    );
    pika.pollStatus.mockResolvedValue({ status: 'in_progress', metrics: {} });
    repo.updateStatusAndPolled.mockResolvedValue(true);

    const result = await makeService(makeRegistry({ fal, pika })).getStatus({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject(),
    });

    expect(pika.pollStatus).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'env-pika-key', statusUrl: PIKA_STATUS_URL }),
    );
    expect(fal.pollStatus).not.toHaveBeenCalled();
    expect(result.status).toBe('in_progress');
  });

  it('getResult dispatches on the ROW provider', async () => {
    repo.findById.mockResolvedValue(
      makeRow({ provider: 'pika', status: 'completed', responseUrl: PIKA_RESPONSE_URL }),
    );
    const payload = { video: { url: 'https://cdn.pika.art/v/abc.mp4' } };
    pika.fetchResult.mockResolvedValue({ output: payload });

    const result = await makeService(makeRegistry({ fal, pika })).getResult({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject(),
    });

    expect(pika.fetchResult).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: 'env-pika-key', responseUrl: PIKA_RESPONSE_URL }),
    );
    expect(fal.fetchResult).not.toHaveBeenCalled();
    expect(result.output).toBe(payload);
  });

  it('per-provider key resolution: fal uses project.falApiKey, pika always uses its env default', async () => {
    const project = makeProject({ falApiKey: 'project-fal-key' });
    fal.submit.mockResolvedValue({
      requestId: 'f',
      statusUrl: STATUS_URL,
      responseUrl: RESPONSE_URL,
    });
    pika.submit.mockResolvedValue({
      requestId: 'p',
      statusUrl: PIKA_STATUS_URL,
      responseUrl: PIKA_RESPONSE_URL,
    });
    repo.insert.mockResolvedValue(makeRow());
    const service = makeService(makeRegistry({ fal, pika }));

    await service.submit({
      project,
      authSource: 'jwt',
      provider: 'fal',
      model: 'fal-ai/flux/dev',
      input: {},
    });
    await service.submit({
      project,
      authSource: 'jwt',
      provider: 'pika',
      model: 'pika-2.2',
      input: {},
    });

    expect(fal.submit).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'project-fal-key' }));
    // The Pika binding has no resolveProjectKey — a fal credential must NEVER
    // leak into a Pika request, whatever the project row carries.
    expect(pika.submit).toHaveBeenCalledWith(expect.objectContaining({ apiKey: 'env-pika-key' }));
  });
});

describe('QueueService.getStatus — provider failureCode threading (analytics)', () => {
  let provider: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeChargeRepo>;
  let statsBuffer: { emit: ReturnType<typeof vi.fn> };
  let service: QueueService;

  beforeEach(() => {
    provider = makeProvider();
    repo = makeChargeRepo();
    statsBuffer = { emit: vi.fn(async (_event: Record<string, unknown>) => {}) };
    service = new QueueService({
      providers: makeRegistry({ pika: provider }),
      requestsRepo: repo,
      clock: fixedClock,
      pricingService: makePricing() as unknown as Parameters<
        typeof QueueService
      >[0]['pricingService'],
      statsBuffer: statsBuffer as unknown as Parameters<typeof QueueService>[0]['statsBuffer'],
    });
    repo.findById.mockResolvedValue(
      makeRow({
        provider: 'pika',
        model: 'pika-2.2',
        status: 'in_progress',
        statusUrl: PIKA_STATUS_URL,
        externalId: 'pika-req-1',
      }),
    );
    repo.updateStatusAndPolled.mockResolvedValue(true);
    repo.acquireMetricEmitLock.mockResolvedValue(true);
  });

  it('failed with a provider failure code → RequestEvent.errorCode is the code, errorMessage stays EMPTY', async () => {
    provider.pollStatus.mockResolvedValue({
      status: 'failed',
      metrics: {},
      failure: PROMPT_ECHOING_FAILURE,
    });

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(statsBuffer.emit).toHaveBeenCalledTimes(1);
    const event = statsBuffer.emit.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      status: 'failed',
      httpStatus: 502,
      provider: 'pika',
      falRequestId: 'pika-req-1',
      errorCode: 'content_moderation',
    });
    // Both halves of the contract. The code makes the failure diagnosable;
    // the message is provider-influenced text that can echo the prompt
    // (CLAUDE.md §6.3) and must never be persisted — not in error_message,
    // not smuggled into any other column.
    expect(event?.errorMessage).toBe('');
    expect(JSON.stringify(event)).not.toContain('a cat wearing a crown');
  });

  it('failed WITHOUT a failure code (fal — no error body on queue status) → errorCode is empty', async () => {
    provider.pollStatus.mockResolvedValue({ status: 'failed', metrics: {} });

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(statsBuffer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorCode: '', errorMessage: '' }),
    );
  });
});

describe('QueueService.getStatus — inline provider charge (Pika)', () => {
  let provider: ReturnType<typeof makeProvider>;
  let repo: ReturnType<typeof makeChargeRepo>;
  let logger: ReturnType<typeof makeLogger>;
  let service: QueueService;

  beforeEach(() => {
    provider = makeProvider();
    repo = makeChargeRepo();
    logger = makeLogger();
    service = new QueueService({
      providers: makeRegistry({ pika: provider }),
      requestsRepo: repo,
      clock: fixedClock,
      logger,
    });
    repo.findById.mockResolvedValue(
      makeRow({ provider: 'pika', status: 'in_progress', statusUrl: PIKA_STATUS_URL }),
    );
    repo.updateStatusAndPolled.mockResolvedValue(true);
    repo.acquireMetricEmitLock.mockResolvedValue(true);
  });

  it('settled charge → persisted with its amount and NO retry (nextAttemptAt null)', async () => {
    provider.pollStatus.mockResolvedValue({
      status: 'completed',
      metrics: {},
      charge: { state: 'settled', microUsd: 42 },
    });

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.recordProviderCharge).toHaveBeenCalledWith({
      id: REQUEST_ID_BRANDED,
      state: 'settled',
      microUsd: 42,
      nextAttemptAt: null,
    });
  });

  it('pending charge → retried ~1s out (Pika settles well under a second)', async () => {
    provider.pollStatus.mockResolvedValue({
      status: 'completed',
      metrics: {},
      charge: { state: 'pending' },
    });

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.recordProviderCharge).toHaveBeenCalledWith({
      id: REQUEST_ID_BRANDED,
      state: 'pending',
      nextAttemptAt: new Date(FIXED_NOW.getTime() + 1_000),
    });
  });

  it('unavailable charge → backed off ~30s (their billing read itself failed)', async () => {
    provider.pollStatus.mockResolvedValue({
      status: 'failed',
      metrics: {},
      charge: { state: 'unavailable' },
    });

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.recordProviderCharge).toHaveBeenCalledWith({
      id: REQUEST_ID_BRANDED,
      state: 'unavailable',
      nextAttemptAt: new Date(FIXED_NOW.getTime() + 30_000),
    });
  });

  it('provider reports no charge (fal) → recordProviderCharge is NOT called at all', async () => {
    provider.pollStatus.mockResolvedValue({ status: 'completed', metrics: {} });

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.recordProviderCharge).not.toHaveBeenCalled();
  });

  it('non-terminal poll → no charge write even if the provider volunteers one', async () => {
    provider.pollStatus.mockResolvedValue({
      status: 'in_progress',
      metrics: {},
      charge: { state: 'pending' },
    });

    await service.getStatus({ requestId: REQUEST_ID_BRANDED, project: makeProject() });

    expect(repo.recordProviderCharge).not.toHaveBeenCalled();
  });

  it('a throwing recordProviderCharge is swallowed — the client still gets its status', async () => {
    // Best-effort by design: the settle job re-reads the charge. A Postgres
    // hiccup on a billing side-write must not turn a completed generation
    // into a 5xx for the client.
    repo.recordProviderCharge.mockRejectedValue(new Error('Postgres pool exhausted'));
    provider.pollStatus.mockResolvedValue({
      status: 'completed',
      metrics: {},
      charge: { state: 'settled', microUsd: 7 },
    });

    const result = await service.getStatus({
      requestId: REQUEST_ID_BRANDED,
      project: makeProject(),
    });

    expect(result.status).toBe('completed');
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'provider_charge_record_failed',
        requestId: REQUEST_ID_BRANDED,
        chargeState: 'settled',
      }),
      expect.stringContaining('provider charge'),
    );
  });
});
