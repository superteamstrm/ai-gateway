import { randomUUID } from 'node:crypto';
import {
  PikaBillingSettleJob,
  PikaQueueProvider,
  ProviderRegistry,
  QueueService,
} from '@ai-gateway/core';
import type {
  ApiKeyService,
  AuthenticatedContext,
  CostCalculation,
  JwtService,
  MetricsRecorder,
  PriceEntry,
  RequestBillingRepo,
  RequestBillingRow,
  RequestEvent,
  RequestsRepo,
  UsageMetrics,
} from '@ai-gateway/core';
import type { Clock, ProjectId, RequestId } from '@ai-gateway/shared';
import { toProjectId, toRequestId } from '@ai-gateway/shared';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * WIRING test for the Pika queue lifecycle. Everything between the HTTP
 * boundary and the outbound HTTP boundary is REAL:
 *
 *   Fastify route → auth plugin → real QueueService → real ProviderRegistry
 *   → real PikaQueueProvider → scripted fake Pika server
 *   → real PikaBillingSettleJob → in-memory repos
 *
 * Every other test in this tree covers ONE component with the rest mocked
 * (`submit.test.ts` mocks the service, `pika-queue-provider.test.ts` mocks
 * fetch and never sees a route, `pika-billing-settle-job.test.ts` mocks the
 * repo and never sees a provider). Nothing exercised the SEAMS between
 * them — and the one bug that reached production-shaped code lived exactly
 * there: a Pika charge that settled inline on the terminal poll was
 * persisted to Postgres and then never moved to ClickHouse, because the
 * settle job's scan and the gateway's inline write are two halves of one
 * contract that no single-component test can see. Scenario 1 below is the
 * regression net for it.
 *
 * NO network: `PikaQueueProvider` is constructed with an injected
 * `fetchFn`. The only fakes are the datastores (Postgres / ClickHouse /
 * Redis stand-ins), modelled on the real SQL in `requests-repo.ts`.
 */

const BASE_URL = 'https://api.dev.pika.art';
const PIKA_KEY = 'pika-env-key-do-not-leak';
/** Real id from the generated allowlist (`pika-routes.ts`). */
const MODEL = 'pika/pika-audio/pika-sfx';
/** Shape Pika actually returned in live testing: `media_` + a UUID. */
const JOB_ID = `media_${randomUUID()}`;
const STATUS_URL = `${BASE_URL}/v1/media/jobs/${JOB_ID}`;
const CONTENT_URL = `${STATUS_URL}/content`;
const SUBMIT_URL = `${BASE_URL}/v1/media/${MODEL}`;

const T0 = new Date('2026-09-01T10:00:00.000Z');

const PROJECT_ID: ProjectId = toProjectId('11111111-1111-1111-1111-111111111111');
const PROJECT_NAME = 'pika-lifecycle-project';

const JWT_CONTEXT: AuthenticatedContext = {
  project: {
    id: PROJECT_ID,
    name: PROJECT_NAME,
    firebaseAud: 'firebase-aud',
    status: 'active',
    // NULL on purpose: the pika binding has no `resolveProjectKey`, so the
    // env default must be what reaches the wire either way.
    falApiKey: null,
    rateLimitRpm: null,
  },
  source: 'jwt',
  userId: 'firebase-user-1',
};
const AUTH_HEADER = { authorization: 'Bearer eyJhbGciOi-fake-jwt' };

/**
 * Planted in every Pika `error.message`. Pika documents that text as
 * provider-influenced and it can echo the prompt, so it must never reach
 * an HTTP response body or an analytics event (CLAUDE.md §6.3).
 */
const LEAKY_MESSAGE = 'PROMPT-ECHO-secret';

const SUBMIT_INPUT = { promptText: 'a wooden door creaking open', duration: 4 };

// ---------------------------------------------------------------------------
// Scripted fake Pika
// ---------------------------------------------------------------------------

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: string | null;
}

interface PikaReply {
  readonly status?: number;
  readonly body: unknown;
}

type PikaHandler = (call: RecordedCall) => PikaReply | Promise<PikaReply>;

/**
 * Minimal stand-in for `api.dev.pika.art`, routed the way the real service
 * is: `/v1/media/jobs/{id}/content` is the result read, `/v1/media/jobs/{id}`
 * the status read, and ANY other `/v1/media/...` path is a submit (the model
 * IS the path — see the provider's class JSDoc).
 *
 * Handlers are reassignable mid-test: that is what makes a "poll again later
 * and the charge has settled" ladder expressible without touching the clock
 * of the provider itself.
 */
class FakePika {
  readonly calls: RecordedCall[] = [];

  onSubmit: PikaHandler = () => ({ body: { id: JOB_ID, status: 'queued' } });
  onStatus: PikaHandler = () => ({ body: { id: JOB_ID, status: 'running' } });
  onContent: PikaHandler = () => ({ body: {} });

  readonly fetchFn: typeof fetch = async (input, init) => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const call: RecordedCall = {
      url,
      method: init?.method ?? 'GET',
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : null,
    };
    this.calls.push(call);

    const path = new URL(url).pathname;
    let reply: PikaReply;
    if (path.startsWith('/v1/media/jobs/')) {
      reply = path.endsWith('/content') ? await this.onContent(call) : await this.onStatus(call);
    } else {
      reply = await this.onSubmit(call);
    }
    return new Response(JSON.stringify(reply.body), {
      status: reply.status ?? 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };

  urls(): string[] {
    return this.calls.map((c) => c.url);
  }
}

/** Terminal envelope with a durable inline charge — the common Pika shape. */
function completedSettled(microUsd: number): Record<string, unknown> {
  return {
    id: JOB_ID,
    status: 'completed',
    model_id: MODEL,
    runtime_s: 7.8,
    billing: { state: 'settled', charge_micro_usd: microUsd },
  };
}

/**
 * Blocks until `n` callers have arrived, then releases them all. Used to
 * pin two status polls INSIDE the provider call at the same time, which is
 * the only way to reproduce the emit-lock race deterministically.
 */
function createBarrier(n: number): () => Promise<void> {
  let arrived = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  return async () => {
    arrived += 1;
    if (arrived >= n) release();
    await gate;
  };
}

// ---------------------------------------------------------------------------
// In-memory datastores
// ---------------------------------------------------------------------------

type RequestRow = Awaited<ReturnType<RequestsRepo['insert']>>;
type PendingCharge = Awaited<ReturnType<RequestsRepo['findPendingProviderCharges']>>[number];
type StaleRequest = Awaited<ReturnType<RequestsRepo['findStaleInFlight']>>[number];
type UnbilledRequest = Awaited<ReturnType<RequestsRepo['findUnbilledTerminal']>>[number];
type RecordChargeInput = Parameters<RequestsRepo['recordProviderCharge']>[0];

const TERMINAL: ReadonlySet<string> = new Set(['completed', 'failed', 'timeout']);
const IN_FLIGHT: ReadonlySet<string> = new Set(['queued', 'in_progress']);

interface InMemoryRequestsRepoOptions {
  readonly clock: Clock;
  /** Stands in for the INNER JOIN onto `projects`. */
  readonly projectName: string;
  readonly projectFalApiKey?: string | null;
}

/**
 * In-memory `RequestsRepo` modelled statement-by-statement on the Drizzle
 * implementation. The details that matter to this test — and that a
 * `vi.fn()` mock cannot express — are:
 *
 * - `updateStatusAndPolled` applies ONLY to in-flight rows (terminal
 *   protection) and reports whether it matched.
 * - `acquireMetricEmitLock` is a compare-and-set on a NULL column: exactly
 *   one caller can ever win. Every read/modify/write here is synchronous
 *   inside its `async` body, so it is atomic under JS's single-threaded
 *   interleaving in the same way the Postgres UPDATE is under MVCC.
 * - `findPendingProviderCharges` reproduces the real predicate set,
 *   including the NULL-`billing_next_attempt_at` branch that covers BOTH
 *   the settled-inline row and the row whose charge write never landed.
 * - `findById` hands back a COPY, so a caller holding a row does not
 *   silently observe a later writer's mutation.
 */
class InMemoryRequestsRepo implements RequestsRepo {
  private readonly rows = new Map<string, RequestRow>();
  private readonly clock: Clock;
  private readonly projectName: string;
  private readonly projectFalApiKey: string | null;

  /** Every `recordProviderCharge` argument, in order — assertion surface. */
  readonly chargeWrites: RecordChargeInput[] = [];
  /** Set to make the NEXT `recordProviderCharge` throw (simulated DB blip). */
  failNextChargeWrite = false;

  constructor(options: InMemoryRequestsRepoOptions) {
    this.clock = options.clock;
    this.projectName = options.projectName;
    this.projectFalApiKey = options.projectFalApiKey ?? null;
  }

  /** Test-only read of the persisted row, bypassing tenant scoping. */
  snapshot(id: string): RequestRow {
    const row = this.rows.get(id);
    if (!row) throw new Error(`InMemoryRequestsRepo: no row ${id}`);
    return { ...row };
  }

  async insert(values: Parameters<RequestsRepo['insert']>[0]): Promise<RequestRow> {
    const id = values.id ?? randomUUID();
    const row: RequestRow = {
      id,
      projectId: values.projectId,
      provider: values.provider,
      model: values.model,
      externalId: values.externalId ?? null,
      status: values.status,
      authSource: values.authSource,
      statusUrl: values.statusUrl,
      responseUrl: values.responseUrl,
      providerMetadata: {},
      metricEmittedAt: null,
      resultOutcomeRecordedAt: null,
      createdAt: this.clock.now(),
      completedAt: null,
      lastPolledAt: null,
      billedSyncedAt: null,
      providerChargeMicroUsd: null,
      providerBillingState: null,
      billingAttempts: 0,
      billingNextAttemptAt: null,
    };
    this.rows.set(id, row);
    return { ...row };
  }

  async findById(id: RequestId, projectId: ProjectId): Promise<RequestRow | null> {
    const row = this.rows.get(id);
    // Tenant scoping: a cross-project hit is indistinguishable from a miss.
    if (!row || row.projectId !== projectId) return null;
    return { ...row };
  }

  async updateStatusAndPolled(
    input: Parameters<RequestsRepo['updateStatusAndPolled']>[0],
  ): Promise<boolean> {
    const row = this.rows.get(input.id);
    // WHERE id = $1 AND status IN ('queued','in_progress')
    if (!row || !IN_FLIGHT.has(row.status)) return false;
    this.rows.set(input.id, {
      ...row,
      status: input.status,
      lastPolledAt: input.lastPolledAt,
      ...(input.completedAt !== undefined ? { completedAt: input.completedAt } : {}),
    });
    return true;
  }

  async acquireMetricEmitLock(id: RequestId): Promise<boolean> {
    const row = this.rows.get(id);
    // WHERE id = $1 AND metric_emitted_at IS NULL RETURNING id
    if (!row || row.metricEmittedAt !== null) return false;
    this.rows.set(id, { ...row, metricEmittedAt: this.clock.now() });
    return true;
  }

  async acquireResultOutcomeLock(id: RequestId): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.resultOutcomeRecordedAt !== null) return false;
    this.rows.set(id, { ...row, resultOutcomeRecordedAt: this.clock.now() });
    return true;
  }

  async recordProviderCharge(input: RecordChargeInput): Promise<void> {
    if (this.failNextChargeWrite) {
      this.failNextChargeWrite = false;
      // A raw driver-shaped rejection is what a real blip looks like here;
      // QueueService must swallow it and leave the settle job as backstop.
      throw new Error('simulated Postgres blip on requests UPDATE');
    }
    this.chargeWrites.push(input);
    const row = this.rows.get(input.id);
    if (!row) return;
    this.rows.set(input.id, {
      ...row,
      providerBillingState: input.state,
      // A later `pending` read must not erase an already-settled amount.
      ...(input.microUsd !== undefined ? { providerChargeMicroUsd: input.microUsd } : {}),
      billingNextAttemptAt: input.nextAttemptAt,
      ...(input.incrementAttempts === true ? { billingAttempts: row.billingAttempts + 1 } : {}),
    });
  }

  async findPendingProviderCharges(
    input: Parameters<RequestsRepo['findPendingProviderCharges']>[0],
  ): Promise<PendingCharge[]> {
    const due = input.dueBefore.getTime();
    return [...this.rows.values()]
      .filter(
        (r): r is RequestRow & { externalId: string; completedAt: Date } =>
          r.provider === input.provider &&
          TERMINAL.has(r.status) &&
          r.billedSyncedAt === null &&
          r.externalId !== null &&
          r.completedAt !== null &&
          // NULL covers BOTH the settled-inline row (needs only the
          // ClickHouse write) and the row whose charge write never landed.
          (r.billingNextAttemptAt === null || r.billingNextAttemptAt.getTime() <= due),
      )
      .sort((a, b) => a.completedAt.getTime() - b.completedAt.getTime())
      .slice(0, input.limit)
      .map((r) => ({
        id: toRequestId(r.id),
        externalId: r.externalId,
        projectId: toProjectId(r.projectId),
        projectName: this.projectName,
        model: r.model,
        provider: r.provider,
        statusUrl: r.statusUrl,
        completedAt: r.completedAt,
        billingAttempts: r.billingAttempts,
        billingState: r.providerBillingState,
        chargeMicroUsd: r.providerChargeMicroUsd,
      }));
  }

  async markBilledSynced(ids: readonly RequestId[]): Promise<void> {
    for (const id of ids) {
      const row = this.rows.get(id);
      if (!row) continue;
      this.rows.set(id, { ...row, billedSyncedAt: this.clock.now() });
    }
  }

  async markBillingAbandoned(input: Parameters<RequestsRepo['markBillingAbandoned']>[0]) {
    let count = 0;
    for (const [id, row] of this.rows) {
      if (
        TERMINAL.has(row.status) &&
        row.billedSyncedAt === null &&
        row.createdAt.getTime() < input.olderThan.getTime() &&
        row.provider === input.provider
      ) {
        this.rows.set(id, { ...row, billedSyncedAt: this.clock.now() });
        count += 1;
      }
    }
    return count;
  }

  async findStaleInFlight(
    input: Parameters<RequestsRepo['findStaleInFlight']>[0],
  ): Promise<StaleRequest[]> {
    return [...this.rows.values()]
      .filter(
        (r) =>
          IN_FLIGHT.has(r.status) &&
          r.createdAt.getTime() < input.createdBefore.getTime() &&
          (r.lastPolledAt === null || r.lastPolledAt.getTime() < input.lastPolledBefore.getTime()),
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .slice(0, input.limit)
      .map((r) => ({
        id: toRequestId(r.id),
        projectId: toProjectId(r.projectId),
        projectName: this.projectName,
        projectFalApiKey: this.projectFalApiKey,
        provider: r.provider,
        model: r.model,
        externalId: r.externalId,
        statusUrl: r.statusUrl,
        authSource: r.authSource,
        createdAt: r.createdAt,
        lastPolledAt: r.lastPolledAt,
      }));
  }

  async findUnbilledTerminal(
    input: Parameters<RequestsRepo['findUnbilledTerminal']>[0],
  ): Promise<UnbilledRequest[]> {
    return [...this.rows.values()]
      .filter(
        (r): r is RequestRow & { externalId: string; completedAt: Date } =>
          TERMINAL.has(r.status) &&
          r.billedSyncedAt === null &&
          r.externalId !== null &&
          r.completedAt !== null &&
          r.completedAt.getTime() < input.completedBefore.getTime() &&
          r.provider === input.provider,
      )
      .sort((a, b) => a.completedAt.getTime() - b.completedAt.getTime())
      .slice(0, input.limit)
      .map((r) => ({
        id: toRequestId(r.id),
        externalId: r.externalId,
        projectId: toProjectId(r.projectId),
        projectName: this.projectName,
        model: r.model,
        completedAt: r.completedAt,
        falAdminKey: null,
      }));
  }
}

/** Stands in for the ClickHouse `request_billing` table. */
class InMemoryBillingRepo implements RequestBillingRepo {
  readonly rows: RequestBillingRow[] = [];

  async insertMany(rows: readonly RequestBillingRow[]): Promise<void> {
    this.rows.push(...rows);
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface FakeClock extends Clock {
  advance(ms: number): void;
}

function createFakeClock(start: Date): FakeClock {
  let current = start;
  return {
    now: () => new Date(current),
    advance: (ms) => {
      current = new Date(current.getTime() + ms);
    },
  };
}

function createRecordingMetrics() {
  const incs: { name: string; labels?: Record<string, string> }[] = [];
  const observations: { name: string; labels?: Record<string, string> }[] = [];
  const recorder: MetricsRecorder = {
    inc: (name, labels) => {
      incs.push({ name, labels });
    },
    observe: (name, _value, labels) => {
      observations.push({ name, labels });
    },
  };
  return {
    recorder,
    countInc: (name: string): number => incs.filter((i) => i.name === name).length,
    incsNamed: (name: string) => incs.filter((i) => i.name === name),
    countObserve: (name: string): number => observations.filter((o) => o.name === name).length,
  };
}

/**
 * Pricing stub that ECHOES the seconds it was handed instead of pricing
 * them. Real pricing needs Postgres + Redis; what this test actually wants
 * to pin is the seam — that Pika's `runtime_s` survives the provider's
 * Decimal normalisation and arrives at the cost layer as `usage.seconds`.
 */
const SECOND_PRICE: PriceEntry = {
  provider: 'pika',
  model: MODEL,
  unit: 'second',
  unitPriceUsd: '1',
};

const echoingPricingService = {
  getPrice: async (): Promise<PriceEntry | null> => SECOND_PRICE,
  calculateCost: (_price: PriceEntry | null, usage: UsageMetrics): CostCalculation =>
    usage.seconds !== undefined
      ? { costUsd: usage.seconds, isUnpriced: false, errorReason: null }
      : { costUsd: null, isUnpriced: true, errorReason: 'missing_metric:second' },
};

async function setup(fake: FakePika) {
  const clock = createFakeClock(T0);
  const metrics = createRecordingMetrics();
  const requestsRepo = new InMemoryRequestsRepo({ clock, projectName: PROJECT_NAME });
  const billingRepo = new InMemoryBillingRepo();
  const events: RequestEvent[] = [];
  const statsBuffer = {
    emit: async (event: RequestEvent): Promise<void> => {
      events.push(event);
    },
  };

  // REAL provider, REAL registry — only the socket is fake.
  const provider = new PikaQueueProvider({
    baseUrl: BASE_URL,
    fetchFn: fake.fetchFn,
    retryAttempts: 1,
    retryBaseDelayMs: 1,
    retryMaxDelayMs: 1,
  });
  const providers = new ProviderRegistry(
    new Map([['pika', { provider, defaultApiKey: PIKA_KEY }]]),
  );

  const queueService = new QueueService({
    providers,
    requestsRepo,
    clock,
    metrics: metrics.recorder,
    pricingService: echoingPricingService,
    statsBuffer,
  });

  const app = await buildApp({
    logger: false,
    authServices: {
      jwtService: { verify: async () => JWT_CONTEXT } as Pick<JwtService, 'verify'>,
      apiKeyService: { verify: async () => JWT_CONTEXT } as Pick<ApiKeyService, 'verify'>,
    },
    queueService,
  });

  const settleJob = new PikaBillingSettleJob({
    requestsRepo,
    billingRepo,
    providers,
    clock,
    metrics: metrics.recorder,
  });

  return { app, clock, metrics, requestsRepo, billingRepo, events, settleJob };
}

type Harness = Awaited<ReturnType<typeof setup>>;

/** Runs the submit leg and returns our internal request id. */
async function submit(h: Harness): Promise<string> {
  const res = await h.app.inject({
    method: 'POST',
    url: '/v1/queue/submit',
    headers: AUTH_HEADER,
    payload: { provider: 'pika', model: MODEL, input: SUBMIT_INPUT },
  });
  expect(res.statusCode, `submit body: ${res.payload}`).toBe(202);
  return res.json().request_id as string;
}

function pollStatus(h: Harness, requestId: string) {
  return h.app.inject({
    method: 'GET',
    url: `/v1/queue/status/${requestId}`,
    headers: AUTH_HEADER,
  });
}

// ---------------------------------------------------------------------------
// 1 — happy path + the charge-to-ClickHouse regression net
// ---------------------------------------------------------------------------

describe('Pika lifecycle — submit → poll → settle (happy path)', () => {
  let h: Harness;

  afterEach(async () => {
    await h.app.close();
  });

  it('REGRESSION (charge settled inline must still reach ClickHouse): the inline charge is persisted on the terminal poll AND the settle job writes the request_billing row — the gateway alone never completes the accounting', async () => {
    const fake = new FakePika();
    h = await setup(fake);

    const requestId = await submit(h);
    fake.onStatus = () => ({ body: completedSettled(200) });

    const statusRes = await pollStatus(h, requestId);
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().status).toBe('completed');

    // --- half 1: the gateway captured the charge in Postgres.
    const row = h.requestsRepo.snapshot(requestId);
    expect(row.status).toBe('completed');
    expect(row.providerChargeMicroUsd).toBe(200);
    expect(row.providerBillingState).toBe('settled');
    expect(row.billingNextAttemptAt).toBeNull();
    // Still UNRESOLVED — a settled charge in Postgres is not yet spend
    // anybody can see. This is the exact state the bug shipped in.
    expect(row.billedSyncedAt).toBeNull();
    expect(h.billingRepo.rows).toHaveLength(0);

    // --- half 2: the settle job is the ONLY writer of request_billing.
    const result = await h.settleJob.run();
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 1, settled: 1, deferred: 0, abandoned: 0 });

    expect(h.billingRepo.rows).toHaveLength(1);
    expect(h.billingRepo.rows[0]).toEqual({
      falRequestId: JOB_ID,
      projectId: PROJECT_ID,
      projectName: PROJECT_NAME,
      // fal writes the MODEL id in `endpoint`; pika must match or a
      // GROUP BY endpoint means two different things per provider.
      endpoint: MODEL,
      falCostUsd: '0.000200000',
      outputUnits: null,
      unitPrice: null,
      percentDiscount: null,
      billedAt: T0.toISOString(),
      provider: 'pika',
      chargeSource: 'pika_inline',
    });
    expect(h.requestsRepo.snapshot(requestId).billedSyncedAt).not.toBeNull();

    // The settled-inline row needs NO re-poll — submit + one status call.
    expect(fake.urls()).toEqual([SUBMIT_URL, STATUS_URL]);
  });

  it('a second settle tick is a no-op — the row left the scan, so the charge cannot double-count', async () => {
    const fake = new FakePika();
    h = await setup(fake);
    const requestId = await submit(h);
    fake.onStatus = () => ({ body: completedSettled(200) });
    await pollStatus(h, requestId);

    await h.settleJob.run();
    const second = await h.settleJob.run();

    expect(second.status).toBe('skipped');
    expect(second.details).toMatchObject({ reason: 'nothing_to_do' });
    expect(h.billingRepo.rows).toHaveLength(1);
  });

  it('the submit goes to <base>/v1/media/<model> with X-API-Key and NO Authorization; the poll goes to the CONSTRUCTED job URL', async () => {
    const fake = new FakePika();
    h = await setup(fake);
    const requestId = await submit(h);
    fake.onStatus = () => ({ body: completedSettled(200) });
    await pollStatus(h, requestId);

    const submitCall = fake.calls[0];
    expect(submitCall?.url).toBe(`${BASE_URL}/v1/media/pika/pika-audio/pika-sfx`);
    expect(submitCall?.method).toBe('POST');
    expect(submitCall?.headers.get('X-API-Key')).toBe(PIKA_KEY);
    // The CLIENT's bearer must never be forwarded upstream, and Pika is
    // key-header authenticated — an Authorization header here would be
    // either a credential leak or a silent auth failure.
    expect(submitCall?.headers.has('authorization')).toBe(false);
    // Transparent proxy: the body reaches Pika verbatim.
    expect(JSON.parse(submitCall?.body ?? 'null')).toEqual(SUBMIT_INPUT);

    // Pika's submit response carries ONLY `id` — no status_url anywhere in
    // its schema — so the poll URL is one we constructed from it.
    const pollCall = fake.calls[1];
    expect(pollCall?.url).toBe(STATUS_URL);
    expect(pollCall?.method).toBe('GET');
    expect(pollCall?.headers.get('X-API-Key')).toBe(PIKA_KEY);
    expect(pollCall?.headers.has('authorization')).toBe(false);
  });

  it("threads Pika's runtime_s through to the analytics event as fractional seconds", async () => {
    const fake = new FakePika();
    h = await setup(fake);
    const requestId = await submit(h);
    fake.onStatus = () => ({ body: completedSettled(200) });
    await pollStatus(h, requestId);

    expect(h.events).toHaveLength(1);
    const event = h.events[0];
    expect(event?.status).toBe('completed');
    expect(event?.provider).toBe('pika');
    expect(event?.model).toBe(MODEL);
    expect(event?.falRequestId).toBe(JOB_ID);
    expect(event?.requestId).toBe(requestId);
    expect(event?.costUnit).toBe('second');
    // The stub echoes `usage.seconds`, so this pins runtime_s 7.8 →
    // Decimal.toFixed() → '7.8' arriving intact at the cost layer.
    expect(event?.costUsd).toBe('7.8');
  });
});

// ---------------------------------------------------------------------------
// 2 — deferred charge
// ---------------------------------------------------------------------------

describe('Pika lifecycle — a charge that is not durable on the terminal poll', () => {
  let h: Harness;

  afterEach(async () => {
    await h.app.close();
  });

  it('schedules a re-read for a `pending` charge, writes nothing to ClickHouse yet, and settles on a later tick', async () => {
    const fake = new FakePika();
    h = await setup(fake);

    const requestId = await submit(h);
    fake.onStatus = () => ({
      body: { id: JOB_ID, status: 'completed', runtime_s: 7.8, billing: { state: 'pending' } },
    });

    const statusRes = await pollStatus(h, requestId);
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().status).toBe('completed');

    const deferred = h.requestsRepo.snapshot(requestId);
    expect(deferred.providerBillingState).toBe('pending');
    // Pika documents `pending` as clearing in well under a second.
    expect(deferred.billingNextAttemptAt).toEqual(new Date(T0.getTime() + 1_000));
    // A `pending` read carries NO amount — the column must stay NULL
    // rather than record a guess.
    expect(deferred.providerChargeMicroUsd).toBeNull();

    // Tick BEFORE the re-read is due: the row is not eligible.
    const early = await h.settleJob.run();
    expect(early.status).toBe('skipped');
    expect(h.billingRepo.rows).toHaveLength(0);

    // Tick AFTER the re-read is due, with Pika now reporting settled.
    h.clock.advance(2_000);
    fake.onStatus = () => ({ body: completedSettled(200) });
    const late = await h.settleJob.run();

    expect(late.status).toBe('success');
    expect(late.details).toMatchObject({ scanned: 1, settled: 1 });
    expect(h.billingRepo.rows).toHaveLength(1);
    expect(h.billingRepo.rows[0]).toMatchObject({
      falRequestId: JOB_ID,
      falCostUsd: '0.000200000',
      provider: 'pika',
      chargeSource: 'pika_inline',
      endpoint: MODEL,
      // Charge is attributed to when the JOB completed, not when we
      // finally managed to read the number.
      billedAt: T0.toISOString(),
    });

    const settled = h.requestsRepo.snapshot(requestId);
    expect(settled.providerBillingState).toBe('settled');
    expect(settled.providerChargeMicroUsd).toBe(200);
    expect(settled.billingNextAttemptAt).toBeNull();
    expect(settled.billedSyncedAt).not.toBeNull();
    expect(settled.billingAttempts).toBe(1);

    // Unlike the settled-inline case, this one DID need a re-poll.
    expect(fake.urls()).toEqual([SUBMIT_URL, STATUS_URL, STATUS_URL]);
  });

  it('defers an `unavailable` charge on the longer cadence Pika asks for', async () => {
    const fake = new FakePika();
    h = await setup(fake);
    const requestId = await submit(h);
    fake.onStatus = () => ({
      body: { id: JOB_ID, status: 'completed', billing: { state: 'unavailable' } },
    });
    await pollStatus(h, requestId);

    const row = h.requestsRepo.snapshot(requestId);
    expect(row.providerBillingState).toBe('unavailable');
    // `unavailable` says nothing about the charge — Pika asks for >= 30s.
    expect(row.billingNextAttemptAt).toEqual(new Date(T0.getTime() + 30_000));
    expect(h.billingRepo.rows).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 3 — the charge write never landed
// ---------------------------------------------------------------------------

describe('Pika lifecycle — the inline charge write fails outright', () => {
  let h: Harness;

  afterEach(async () => {
    await h.app.close();
  });

  it("a DB blip on recordProviderCharge neither breaks the client's status call nor loses the spend — the settle job re-polls and recovers it", async () => {
    const fake = new FakePika();
    h = await setup(fake);

    const requestId = await submit(h);
    fake.onStatus = () => ({ body: completedSettled(200) });
    h.requestsRepo.failNextChargeWrite = true;

    // The charge write is best-effort and must not surface to the client.
    const statusRes = await pollStatus(h, requestId);
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json()).toEqual({
      request_id: requestId,
      status: 'completed',
      status_url: `/v1/queue/status/${requestId}`,
      result_url: `/v1/queue/result/${requestId}`,
    });

    // Nothing about the charge was persisted...
    const stranded = h.requestsRepo.snapshot(requestId);
    expect(stranded.status).toBe('completed');
    expect(stranded.providerBillingState).toBeNull();
    expect(stranded.providerChargeMicroUsd).toBeNull();
    expect(stranded.billingNextAttemptAt).toBeNull();
    expect(stranded.billedSyncedAt).toBeNull();

    // ...and the scan's NULL-state / NULL-next-attempt branch is exactly
    // what stops that from being silent lost spend.
    const result = await h.settleJob.run();
    expect(result.status).toBe('success');
    expect(result.details).toMatchObject({ scanned: 1, settled: 1 });

    expect(h.billingRepo.rows).toHaveLength(1);
    expect(h.billingRepo.rows[0]).toMatchObject({
      falRequestId: JOB_ID,
      falCostUsd: '0.000200000',
      provider: 'pika',
      chargeSource: 'pika_inline',
      endpoint: MODEL,
    });
    expect(h.requestsRepo.snapshot(requestId).billedSyncedAt).not.toBeNull();
    // Recovery required a fresh read from Pika.
    expect(fake.urls()).toEqual([SUBMIT_URL, STATUS_URL, STATUS_URL]);
  });
});

// ---------------------------------------------------------------------------
// 4 — a durable FAILED job under HTTP 200
// ---------------------------------------------------------------------------

describe('Pika lifecycle — a failed job arriving with HTTP 200', () => {
  let h: Harness;

  afterEach(async () => {
    await h.app.close();
  });

  it("records status 'failed' with the machine-readable code, and leaks the provider's diagnostic message NOWHERE", async () => {
    const fake = new FakePika();
    h = await setup(fake);

    const requestId = await submit(h);
    // Body shape, not HTTP status, is what makes this a durable failure —
    // Pika reports it under a perfectly ordinary 200.
    fake.onStatus = () => ({
      status: 200,
      body: {
        id: JOB_ID,
        status: 'failed',
        model_id: MODEL,
        error: { code: 'content_moderation', message: LEAKY_MESSAGE },
      },
    });

    const statusRes = await pollStatus(h, requestId);
    expect(statusRes.statusCode).toBe(200);
    expect(statusRes.json().status).toBe('failed');
    expect(h.requestsRepo.snapshot(requestId).status).toBe('failed');

    expect(h.events).toHaveLength(1);
    const event = h.events[0];
    expect(event?.status).toBe('failed');
    expect(event?.errorCode).toBe('content_moderation');
    // Empty BY DESIGN — the provider's human text can echo the prompt.
    expect(event?.errorMessage).toBe('');

    expect(statusRes.payload).not.toContain(LEAKY_MESSAGE);
    expect(JSON.stringify(event)).not.toContain(LEAKY_MESSAGE);
  });

  it('a failed job with no billing block records no charge at all', async () => {
    const fake = new FakePika();
    h = await setup(fake);
    const requestId = await submit(h);
    fake.onStatus = () => ({
      body: {
        id: JOB_ID,
        status: 'failed',
        error: { code: 'content_moderation', message: LEAKY_MESSAGE },
      },
    });
    await pollStatus(h, requestId);

    // Absent billing is NOT a zero charge — nothing may be written.
    expect(h.requestsRepo.chargeWrites).toHaveLength(0);
    expect(h.requestsRepo.snapshot(requestId).providerBillingState).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// 5 — result pass-through
// ---------------------------------------------------------------------------

describe('Pika lifecycle — result pass-through', () => {
  let h: Harness;

  afterEach(async () => {
    await h.app.close();
  });

  it("returns the completed job's /content body byte-for-byte with HTTP 200", async () => {
    const fake = new FakePika();
    h = await setup(fake);

    const requestId = await submit(h);
    fake.onStatus = () => ({ body: completedSettled(200) });
    await pollStatus(h, requestId);

    fake.onContent = () => ({ body: { url: 'https://cdn.pika.art/x.wav' } });
    const resultRes = await h.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${requestId}`,
      headers: AUTH_HEADER,
    });

    expect(resultRes.statusCode).toBe(200);
    // Byte-for-byte: the gateway is a transparent proxy and must not
    // re-shape, wrap or re-key a provider's output.
    expect(resultRes.payload).toBe('{"url":"https://cdn.pika.art/x.wav"}');

    const contentCall = fake.calls[2];
    expect(contentCall?.url).toBe(CONTENT_URL);
    expect(contentCall?.method).toBe('GET');
    expect(contentCall?.headers.get('X-API-Key')).toBe(PIKA_KEY);
    expect(contentCall?.headers.has('authorization')).toBe(false);
  });

  it('425 before the job is terminal — /content is never fetched', async () => {
    const fake = new FakePika();
    h = await setup(fake);
    const requestId = await submit(h);

    const resultRes = await h.app.inject({
      method: 'GET',
      url: `/v1/queue/result/${requestId}`,
      headers: AUTH_HEADER,
    });

    expect(resultRes.statusCode).toBe(425);
    expect(fake.urls()).toEqual([SUBMIT_URL]);
  });
});

// ---------------------------------------------------------------------------
// 6 — exactly-once under a race
// ---------------------------------------------------------------------------

describe('Pika lifecycle — two concurrent status polls on the same in-flight row', () => {
  let h: Harness;

  afterEach(async () => {
    await h.app.close();
  });

  it('emits the terminal metric ONCE, the RequestEvent ONCE, and records the charge at most once', async () => {
    const fake = new FakePika();
    h = await setup(fake);

    const requestId = await submit(h);

    // Both polls are held inside the provider call until the other has
    // arrived, so both observe the row as still in-flight — the exact
    // interleaving the emit-lock and terminal protection exist for.
    const gate = createBarrier(2);
    fake.onStatus = async () => {
      await gate();
      return { body: completedSettled(200) };
    };

    const [a, b] = await Promise.all([pollStatus(h, requestId), pollStatus(h, requestId)]);

    expect(a.statusCode).toBe(200);
    expect(b.statusCode).toBe(200);
    expect(a.json().status).toBe('completed');
    expect(b.json().status).toBe('completed');

    // Both genuinely reached Pika — this was a real race, not a cache hit.
    expect(fake.urls()).toEqual([SUBMIT_URL, STATUS_URL, STATUS_URL]);

    // Emit-lock: exactly one terminal counter + one histogram observation.
    expect(h.metrics.countInc('gateway_requests_total')).toBe(1);
    expect(h.metrics.incsNamed('gateway_requests_total')[0]?.labels).toEqual({
      provider: 'pika',
      status: 'completed',
      auth_source: 'jwt',
    });
    expect(h.metrics.countObserve('gateway_request_duration_seconds')).toBe(1);

    // ...and exactly one analytics row, so ClickHouse cannot double-count.
    expect(h.events).toHaveLength(1);

    // Terminal protection made the loser a no-op, which is also why the
    // charge is written at most once.
    expect(h.metrics.countInc('gateway_stale_observer_total')).toBe(1);
    expect(h.requestsRepo.chargeWrites.length).toBeLessThanOrEqual(1);
    expect(h.requestsRepo.chargeWrites).toHaveLength(1);
    expect(h.requestsRepo.snapshot(requestId).providerChargeMicroUsd).toBe(200);

    // And the settle job still writes exactly one billing row afterwards.
    await h.settleJob.run();
    expect(h.billingRepo.rows).toHaveLength(1);
  }, 15_000);
});
