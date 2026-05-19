import { type ProjectId, type RequestId, systemClock, toProjectId } from '@ai-gateway/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { projects } from '../db/schema/projects.js';
import { requests } from '../db/schema/requests.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import { FalQueueProvider } from '../providers/fal/fal-queue-provider.js';
import type {
  QueueFetchResultInput,
  QueuePollStatusInput,
  QueueProvider,
  QueueSubmitInput,
} from '../providers/types.js';
import { createRequestsRepo } from '../repositories/requests-repo.js';
import { PollStaleJobsJob } from './poll-stale-jobs-job.js';

/**
 * Stage 8 C7 — live end-to-end smoke test for `PollStaleJobsJob`
 * against the real fal.ai queue API plus the real Postgres test DB.
 *
 * Closes Stage 8 with a one-shot real-API verification:
 *
 *   1. Submit a real empty-body request to fal (zero billable units,
 *      deterministic terminal: ARCHITECTURE.md notes the input
 *      validation 422 on response — same trick as the Stage 4 C7
 *      live test).
 *   2. INSERT a `requests` row pointing at the real `statusUrl` /
 *      `responseUrl`, with `created_at` backdated 30 minutes so the
 *      sweeper considers it stale.
 *   3. Run `PollStaleJobsJob.run()`. Sweeper:
 *      - finds the row via findStaleInFlight
 *      - calls fal pollStatus on the real statusUrl
 *      - observes terminal status (`failed` from fal's input
 *        validation) and writes status='failed' + completed_at
 *      - acquires emit-lock + emits gateway_requests_total
 *   4. Verify the row reached terminal status in Postgres.
 *
 * Plus the **C7 review-item test**: "marks ancient request as
 * timeout WITHOUT fal call" — backdate `created_at` past the 1h
 * ancient threshold, plug in a stub provider that throws if
 * `pollStatus` is called, and assert the sweeper marks `timeout`
 * without invoking the provider.
 *
 * GATED. Skipped unless:
 *
 *   FAL_LIVE_TEST=1
 *   FAL_API_KEY='<KEY_ID>:<SECRET>'
 *   POSTGRES_TEST_URL=postgres://gateway:gateway@localhost:5432/gateway_test
 *
 * Run: `FAL_LIVE_TEST=1 pnpm test poll-stale-jobs.live`
 */

const LIVE_ENABLED = process.env.FAL_LIVE_TEST === '1';
const FAL_API_KEY = process.env.FAL_API_KEY ?? '';
const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;
const RUN = LIVE_ENABLED && FAL_API_KEY.length > 0 && POSTGRES_TEST_URL;

const MODEL = 'fal-ai/flux/schnell';
const MAX_POLL_WALL_TIME_MS = 60_000;
const POLL_INTERVAL_MS = 1_500;

const writeLine = (s: string): void => {
  process.stdout.write(`[live-test:poll-stale] ${s}\n`);
};

const describeFn = RUN ? describe : describe.skip;

describeFn('PollStaleJobsJob (live, FAL_LIVE_TEST=1)', () => {
  let db: TestDbClient;
  let projectA: ProjectId;

  beforeAll(() => {
    db = connectTestDb();
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    const inserted = await db.db
      .insert(projects)
      .values([{ name: 'Live Test Project' }])
      .returning({ id: projects.id });
    if (!inserted[0]) throw new Error('seed: expected one project');
    projectA = toProjectId(inserted[0].id);
  });

  it('sweeper picks up real fal request, polls, marks terminal', async () => {
    const provider = new FalQueueProvider();

    // ---- Submit real fal job (empty body, zero billable) ----
    const submitStart = Date.now();
    const submitResult = await provider.submit({
      apiKey: FAL_API_KEY,
      model: MODEL,
      input: {},
    });
    writeLine(`submit ok: requestId=${submitResult.requestId} (${Date.now() - submitStart}ms)`);

    // ---- Wait for fal to actually finish processing ----
    // The sweeper's pollStatus retry won't wait the full 60s budget;
    // we want fal to have hit terminal before we run the sweeper so
    // the test exercises the terminal-emit path deterministically
    // rather than a possibly-still-in-flight poll.
    const pollStart = Date.now();
    let terminal: 'completed' | 'failed' | null = null;
    while (Date.now() - pollStart < MAX_POLL_WALL_TIME_MS) {
      const status = await provider.pollStatus({
        apiKey: FAL_API_KEY,
        statusUrl: submitResult.statusUrl,
      });
      if (status.status === 'completed' || status.status === 'failed') {
        terminal = status.status;
        break;
      }
      await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    }
    expect(terminal).not.toBeNull();
    writeLine(`fal terminal=${terminal} after ${Date.now() - pollStart}ms`);

    // ---- Backdate the row by 30 minutes so it's stale ----
    const repo = createRequestsRepo(db);
    const inserted = await repo.insert({
      projectId: projectA,
      provider: 'fal',
      model: MODEL,
      externalId: submitResult.requestId,
      status: 'in_progress',
      authSource: 'jwt',
      statusUrl: submitResult.statusUrl,
      responseUrl: submitResult.responseUrl,
    });
    const requestId = inserted.id as RequestId;
    const backdatedAt = new Date(Date.now() - 30 * 60 * 1000);
    await db.db.update(requests).set({ createdAt: backdatedAt }).where(eq(requests.id, requestId));

    // ---- Run sweeper ----
    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider,
      defaultFalApiKey: FAL_API_KEY,
      clock: systemClock,
      logger: makeQuietLogger(),
      metrics,
    });

    const sweepResult = await job.run();
    writeLine(`sweeper result: ${JSON.stringify(sweepResult)}`);

    expect(sweepResult.status).toBe('success');
    expect(sweepResult.details).toMatchObject({ scanned: 1, terminated: 1 });

    // ---- Verify DB row is terminal + metric fired ----
    const [updated] = await db.db
      .select({
        status: requests.status,
        completedAt: requests.completedAt,
        metricEmittedAt: requests.metricEmittedAt,
      })
      .from(requests)
      .where(eq(requests.id, requestId))
      .limit(1);
    expect(updated?.status).toBe(terminal);
    expect(updated?.completedAt).toBeInstanceOf(Date);
    expect(updated?.metricEmittedAt).toBeInstanceOf(Date);

    // Terminal metric counter fired exactly once.
    const terminalEmits = metrics.inc.mock.calls.filter(
      ([n]: [string]) => n === 'gateway_requests_total',
    );
    expect(terminalEmits).toHaveLength(1);
    expect(terminalEmits[0]?.[1]).toEqual({
      provider: 'fal',
      status: terminal,
      auth_source: 'jwt',
    });
  });

  it('ancient row (>1h) → status=timeout WITHOUT fal call (C7 review-item pin)', async () => {
    // Stub provider — throws if called. Asserting BY EXCLUSION that
    // the sweeper never invoked fal on a row past the 1h shortcut.
    const throwingProvider: QueueProvider = {
      submit: async (_i: QueueSubmitInput) => {
        throw new Error('LIVE TEST INVARIANT: submit must not be called');
      },
      pollStatus: async (_i: QueuePollStatusInput) => {
        throw new Error('LIVE TEST INVARIANT: pollStatus must not be called for ancient row');
      },
      fetchResult: async (_i: QueueFetchResultInput) => {
        throw new Error('LIVE TEST INVARIANT: fetchResult must not be called');
      },
    };

    const repo = createRequestsRepo(db);
    const inserted = await repo.insert({
      projectId: projectA,
      provider: 'fal',
      model: MODEL,
      externalId: 'fake-ancient-id',
      status: 'in_progress',
      authSource: 'jwt',
      statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/never-called/status',
      responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/never-called',
    });
    const requestId = inserted.id as RequestId;
    // Backdate by 2 hours → past the 1h ancient threshold.
    await db.db
      .update(requests)
      .set({ createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000) })
      .where(eq(requests.id, requestId));

    const metrics = { inc: vi.fn(), observe: vi.fn() };
    const job = new PollStaleJobsJob({
      requestsRepo: repo,
      provider: throwingProvider,
      defaultFalApiKey: FAL_API_KEY,
      clock: systemClock,
      logger: makeQuietLogger(),
      metrics,
    });

    const sweepResult = await job.run();
    writeLine(`ancient-row sweeper result: ${JSON.stringify(sweepResult)}`);

    expect(sweepResult.status).toBe('success');
    expect(sweepResult.details).toMatchObject({
      scanned: 1,
      timeout: 1,
      terminated: 0,
      polled: 0,
      error: 0,
    });

    // Verify row was marked timeout in the DB.
    const [updated] = await db.db
      .select({ status: requests.status, metricEmittedAt: requests.metricEmittedAt })
      .from(requests)
      .where(eq(requests.id, requestId))
      .limit(1);
    expect(updated?.status).toBe('timeout');
    expect(updated?.metricEmittedAt).toBeInstanceOf(Date);

    // Timeout metric fired with the right label set.
    const counter = metrics.inc.mock.calls.find(([n]: [string]) => n === 'gateway_requests_total');
    expect(counter?.[1]).toEqual({
      provider: 'fal',
      status: 'timeout',
      auth_source: 'jwt',
    });
  });
});

/**
 * Quiet logger — info / debug suppressed so live-test output stays
 * focused on the test's own writeLine calls. Errors still flow to
 * console for diagnosis.
 */
function makeQuietLogger() {
  /* eslint-disable no-console */
  const noop = (..._args: unknown[]) => undefined;
  const logger = {
    trace: noop,
    debug: noop,
    info: noop,
    warn: noop,
    error: console.error.bind(console),
    fatal: console.error.bind(console),
    child(): typeof logger {
      return logger;
    },
  };
  return logger;
}
