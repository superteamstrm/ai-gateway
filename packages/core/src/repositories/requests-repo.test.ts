import { type ProjectId, toProjectId, toRequestId } from '@ai-gateway/shared';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { projects } from '../db/schema/projects.js';
import { requests } from '../db/schema/requests.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import { type RequestsRepo, createRequestsRepo } from './requests-repo.js';

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;

describe.skipIf(!POSTGRES_TEST_URL)('RequestsRepo (integration)', () => {
  let db: TestDbClient;
  let repo: RequestsRepo;

  // Two distinct projects so cross-project isolation tests have something
  // real to point at instead of nondeterministic UUIDs.
  let projectA: ProjectId;
  let projectB: ProjectId;

  beforeAll(() => {
    db = connectTestDb();
    repo = createRequestsRepo(db);
  });

  afterAll(async () => {
    await db.close();
  });

  beforeEach(async () => {
    await truncateAllTables(db);
    const inserted = await db.db
      .insert(projects)
      .values([{ name: 'Project A' }, { name: 'Project B' }])
      .returning({ id: projects.id });
    if (!inserted[0] || !inserted[1]) {
      throw new Error('seed: expected two projects');
    }
    projectA = toProjectId(inserted[0].id);
    projectB = toProjectId(inserted[1].id);
  });

  const validBase = () => ({
    provider: 'fal',
    model: 'fal-ai/flux/dev',
    status: 'queued' as const,
    authSource: 'jwt' as const,
    statusUrl: 'https://queue.fal.run/fal-ai/flux/requests/abc/status',
    responseUrl: 'https://queue.fal.run/fal-ai/flux/requests/abc',
  });

  describe('insert', () => {
    it('persists a queued submission and returns the full row', async () => {
      const row = await repo.insert({
        projectId: projectA,
        externalId: 'fal-req-abc',
        ...validBase(),
      });

      expect(row.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(row.projectId).toBe(projectA);
      expect(row.externalId).toBe('fal-req-abc');
      expect(row.status).toBe('queued');
      expect(row.authSource).toBe('jwt');
      expect(row.statusUrl).toBe(validBase().statusUrl);
      expect(row.responseUrl).toBe(validBase().responseUrl);
      // provider_metadata defaults to '{}' — verifies the DEFAULT clause
      // actually fires (Drizzle's $inferInsert otherwise reports this
      // field as required).
      expect(row.providerMetadata).toEqual({});
      expect(row.metricEmittedAt).toBeNull();
      expect(row.completedAt).toBeNull();
      expect(row.lastPolledAt).toBeNull();
      expect(row.createdAt).toBeInstanceOf(Date);
    });

    it('accepts arbitrary JSONB shape in provider_metadata', async () => {
      // We don't validate the shape at the DB layer — that's the
      // provider abstraction's job. The DB just stores it.
      const row = await repo.insert({
        projectId: projectA,
        ...validBase(),
        providerMetadata: { queue_position: 5, logs: ['one', 'two'] },
      });
      expect(row.providerMetadata).toEqual({ queue_position: 5, logs: ['one', 'two'] });
    });

    it('accepts null external_id (recovery path where provider call lost visibility)', async () => {
      const row = await repo.insert({
        projectId: projectA,
        externalId: null,
        ...validBase(),
      });
      expect(row.externalId).toBeNull();
    });

    it('enforces project_id FK (rejects unknown project)', async () => {
      // toProjectId validates UUID shape but doesn't touch the DB —
      // we get a valid `ProjectId` brand for a project that doesn't
      // exist, and Postgres's FK rejects at insert time.
      await expect(
        repo.insert({
          projectId: toProjectId('00000000-0000-0000-0000-000000000000'),
          ...validBase(),
        }),
      ).rejects.toThrow(/foreign key|projects_id_fk|violates/i);
    });
  });

  describe('findById', () => {
    it('returns the row when id+project match', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const found = await repo.findById(toRequestId(inserted.id), projectA);
      expect(found?.id).toBe(inserted.id);
    });

    it('returns null when id exists but belongs to another project (info-hiding)', async () => {
      // This is the tenant-isolation contract: cross-project access
      // returns the same response as not-found, so probing for
      // existence by random UUID can't leak whether it exists.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const found = await repo.findById(toRequestId(inserted.id), projectB);
      expect(found).toBeNull();
    });

    it('returns null when id is unknown', async () => {
      const found = await repo.findById(
        toRequestId('11111111-1111-1111-1111-111111111111'),
        projectA,
      );
      expect(found).toBeNull();
    });
  });

  describe('updateStatusAndPolled', () => {
    it('returns true and updates status + last_polled_at; leaves completed_at NULL for non-terminal', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      const polledAt = new Date('2026-05-15T12:00:00Z');
      const applied = await repo.updateStatusAndPolled({
        id: toRequestId(inserted.id),
        status: 'in_progress',
        lastPolledAt: polledAt,
      });
      expect(applied).toBe(true);

      const row = await repo.findById(toRequestId(inserted.id), projectA);
      expect(row?.status).toBe('in_progress');
      expect(row?.lastPolledAt?.toISOString()).toBe(polledAt.toISOString());
      expect(row?.completedAt).toBeNull();
    });

    it('returns true and sets completed_at when status flips to terminal', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const completedAt = new Date('2026-05-15T12:00:05Z');
      const applied = await repo.updateStatusAndPolled({
        id: toRequestId(inserted.id),
        status: 'completed',
        lastPolledAt: completedAt,
        completedAt,
      });
      expect(applied).toBe(true);
      const row = await repo.findById(toRequestId(inserted.id), projectA);
      expect(row?.status).toBe('completed');
      expect(row?.completedAt?.toISOString()).toBe(completedAt.toISOString());
    });

    it('returns false (and no-ops) when row already terminal: race protection signal', async () => {
      // Race scenario in production: the /v1/queue/status route and
      // the Stage 8 sweeper both poll fal at the same time. Route
      // sees COMPLETED with a real result, writes status='completed'.
      // Sweeper has a stale view (took longer to dispatch its fal
      // call) and times out the request locally → tries to write
      // status='timeout'. The first writer wins; the second receives
      // `false` so QueueService can log a stale-observer warning
      // (S5 wiring) — observability without false alarms.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      // Observer A finishes first with 'completed'.
      const completedAt = new Date('2026-05-15T12:00:05Z');
      const appliedA = await repo.updateStatusAndPolled({
        id: toRequestId(inserted.id),
        status: 'completed',
        lastPolledAt: completedAt,
        completedAt,
      });
      expect(appliedA).toBe(true);

      // Observer B arrives late with a stale view, tries to time it out.
      const appliedB = await repo.updateStatusAndPolled({
        id: toRequestId(inserted.id),
        status: 'timeout',
        lastPolledAt: new Date('2026-05-15T12:01:00Z'),
        completedAt: new Date('2026-05-15T12:01:00Z'),
      });
      expect(appliedB).toBe(false);

      // Observer A's record is preserved verbatim.
      const row = await repo.findById(toRequestId(inserted.id), projectA);
      expect(row?.status).toBe('completed');
      expect(row?.completedAt?.toISOString()).toBe(completedAt.toISOString());
      expect(row?.lastPolledAt?.toISOString()).toBe(completedAt.toISOString());
    });

    it('returns false on terminal-to-terminal attempt (completed → failed)', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      const completedAt = new Date('2026-05-15T12:00:05Z');
      await repo.updateStatusAndPolled({
        id: toRequestId(inserted.id),
        status: 'completed',
        lastPolledAt: completedAt,
        completedAt,
      });

      const applied = await repo.updateStatusAndPolled({
        id: toRequestId(inserted.id),
        status: 'failed',
        lastPolledAt: new Date('2026-05-15T12:02:00Z'),
        completedAt: new Date('2026-05-15T12:02:00Z'),
      });
      expect(applied).toBe(false);

      const row = await repo.findById(toRequestId(inserted.id), projectA);
      expect(row?.status).toBe('completed');
      expect(row?.completedAt?.toISOString()).toBe(completedAt.toISOString());
    });

    it('returns false for unknown id (no row matches WHERE)', async () => {
      // Distinguishes "wrong id" from "right id but terminal" at the
      // caller (QueueService can short-circuit follow-up findById in
      // the missing case).
      const applied = await repo.updateStatusAndPolled({
        id: toRequestId('33333333-3333-3333-3333-333333333333'),
        status: 'completed',
        lastPolledAt: new Date(),
      });
      expect(applied).toBe(false);
    });
  });

  describe('acquireMetricEmitLock', () => {
    it('returns true on first call, stamps metric_emitted_at', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      const won = await repo.acquireMetricEmitLock(toRequestId(inserted.id));
      expect(won).toBe(true);

      const row = await repo.findById(toRequestId(inserted.id), projectA);
      expect(row?.metricEmittedAt).toBeInstanceOf(Date);
    });

    it('returns false on subsequent calls — exactly-once across observers', async () => {
      // The single-writer invariant: even if the route AND the Stage 8
      // sweeper both observe a transition, only one of them emits.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      expect(await repo.acquireMetricEmitLock(toRequestId(inserted.id))).toBe(true);
      expect(await repo.acquireMetricEmitLock(toRequestId(inserted.id))).toBe(false);
      expect(await repo.acquireMetricEmitLock(toRequestId(inserted.id))).toBe(false);
    });

    it('parallel attempts: exactly one wins (concurrency stress)', async () => {
      // Spawning 20 concurrent acquire calls hits the row hard enough
      // to flush out any non-atomicity in the UPDATE...WHERE...IS NULL
      // pattern. Postgres MVCC guarantees only one succeeds, but the
      // test pins the guarantee so a future refactor (e.g. swapping
      // for a read-then-write pattern) breaks loudly.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const results = await Promise.all(
        Array.from({ length: 20 }, () => repo.acquireMetricEmitLock(toRequestId(inserted.id))),
      );
      const winners = results.filter((r) => r === true);
      expect(winners).toHaveLength(1);
    });

    it('returns false for unknown id (no row → nothing to lock)', async () => {
      const won = await repo.acquireMetricEmitLock(
        toRequestId('22222222-2222-2222-2222-222222222222'),
      );
      expect(won).toBe(false);
    });
  });

  describe('acquireResultOutcomeLock', () => {
    it('returns true on first call, stamps result_outcome_recorded_at', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      const won = await repo.acquireResultOutcomeLock(toRequestId(inserted.id));
      expect(won).toBe(true);

      const row = await repo.findById(toRequestId(inserted.id), projectA);
      expect(row?.resultOutcomeRecordedAt).toBeInstanceOf(Date);
    });

    it('returns false on subsequent calls — one empty-result row per request', async () => {
      // The client may poll /result repeatedly (or retry the 422); only the
      // first fetch emits the per-project empty-result history row.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      expect(await repo.acquireResultOutcomeLock(toRequestId(inserted.id))).toBe(true);
      expect(await repo.acquireResultOutcomeLock(toRequestId(inserted.id))).toBe(false);
      expect(await repo.acquireResultOutcomeLock(toRequestId(inserted.id))).toBe(false);
    });

    it('is independent of acquireMetricEmitLock (separate columns)', async () => {
      // The two locks guard different emits (terminal `completed` vs
      // later-discovered empty result) and must not interfere — claiming
      // one leaves the other free.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      expect(await repo.acquireMetricEmitLock(toRequestId(inserted.id))).toBe(true);
      expect(await repo.acquireResultOutcomeLock(toRequestId(inserted.id))).toBe(true);
    });

    it('parallel attempts: exactly one wins (concurrency stress)', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const results = await Promise.all(
        Array.from({ length: 20 }, () => repo.acquireResultOutcomeLock(toRequestId(inserted.id))),
      );
      expect(results.filter((r) => r === true)).toHaveLength(1);
    });

    it('returns false for unknown id (no row → nothing to lock)', async () => {
      const won = await repo.acquireResultOutcomeLock(
        toRequestId('22222222-2222-2222-2222-222222222222'),
      );
      expect(won).toBe(false);
    });
  });

  describe('findStaleInFlight', () => {
    // The sweeper's selection contract — three filters, ordered by
    // created_at ASC, capped by `limit`. Each `it` here pins exactly
    // one branch of the WHERE clause; combining branches would mask
    // which filter is the load-bearing one in a regression.

    async function insertWithTimes(opts: {
      projectId: ProjectId;
      status?: 'queued' | 'in_progress' | 'completed' | 'failed' | 'timeout';
      createdAt?: Date;
      lastPolledAt?: Date | null;
    }): Promise<string> {
      // Drizzle insert + a follow-up raw UPDATE for created_at /
      // last_polled_at because both columns have NOT NULL DEFAULT
      // semantics that the insert path doesn't override. Tests need
      // explicit timestamps to exercise the sweep window.
      const inserted = await repo.insert({
        projectId: opts.projectId,
        ...validBase(),
        status: opts.status ?? 'queued',
      });
      if (opts.createdAt !== undefined || opts.lastPolledAt !== undefined) {
        await db.db
          .update(requests)
          .set({
            ...(opts.createdAt !== undefined ? { createdAt: opts.createdAt } : {}),
            ...(opts.lastPolledAt !== undefined ? { lastPolledAt: opts.lastPolledAt } : {}),
          })
          .where(eq(requests.id, inserted.id));
      }
      return inserted.id;
    }

    it('selects only in-flight statuses (queued / in_progress)', async () => {
      // Terminal rows must never appear in the sweep — the sweeper
      // would otherwise re-trigger metric emission paths on
      // already-closed requests.
      const old = new Date('2026-05-15T00:00:00Z');
      const idQueued = await insertWithTimes({
        projectId: projectA,
        status: 'queued',
        createdAt: old,
      });
      const idInProgress = await insertWithTimes({
        projectId: projectA,
        status: 'in_progress',
        createdAt: old,
      });
      await insertWithTimes({
        projectId: projectA,
        status: 'completed',
        createdAt: old,
      });
      await insertWithTimes({
        projectId: projectA,
        status: 'failed',
        createdAt: old,
      });
      await insertWithTimes({
        projectId: projectA,
        status: 'timeout',
        createdAt: old,
      });

      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T00:00:00Z'),
        lastPolledBefore: new Date('2026-05-19T00:00:00Z'),
        limit: 50,
      });
      const ids = stale.map((r) => r.id).sort();
      expect(ids).toEqual([idInProgress, idQueued].sort());
    });

    it('excludes rows that are NEWER than createdBefore (route still owns them)', async () => {
      // Pin: a fresh submission (created 1 minute ago) should not
      // appear in the sweep — the route's sync-poll is handling it.
      const fresh = new Date('2026-05-19T07:59:00Z');
      const old = new Date('2026-05-19T07:30:00Z');
      const oldId = await insertWithTimes({
        projectId: projectA,
        createdAt: old,
      });
      await insertWithTimes({
        projectId: projectA,
        createdAt: fresh,
      });

      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:50:00Z'),
        lastPolledBefore: new Date('2026-05-19T08:00:00Z'),
        limit: 50,
      });
      expect(stale.map((r) => r.id)).toEqual([oldId]);
    });

    it("excludes rows polled recently (don't re-hit fal inside its own re-poll window)", async () => {
      const created = new Date('2026-05-19T06:00:00Z');
      const recentPoll = new Date('2026-05-19T07:59:00Z');
      const oldPoll = new Date('2026-05-19T07:00:00Z');

      const oldPolledId = await insertWithTimes({
        projectId: projectA,
        createdAt: created,
        lastPolledAt: oldPoll,
      });
      await insertWithTimes({
        projectId: projectA,
        createdAt: created,
        lastPolledAt: recentPoll,
      });

      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:50:00Z'),
        lastPolledBefore: new Date('2026-05-19T07:55:00Z'),
        limit: 50,
      });
      expect(stale.map((r) => r.id)).toEqual([oldPolledId]);
    });

    it('always includes never-polled rows (last_polled_at IS NULL passes regardless of threshold)', async () => {
      // Pin: never-polled rows must NEVER be excluded by the
      // last_polled_at filter — otherwise the very first sweep
      // window would skip every fresh row that managed to age past
      // createdBefore without being polled.
      const created = new Date('2026-05-19T06:00:00Z');
      const id = await insertWithTimes({
        projectId: projectA,
        createdAt: created,
        lastPolledAt: null,
      });
      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:50:00Z'),
        lastPolledBefore: new Date('2026-05-19T07:55:00Z'),
        limit: 50,
      });
      expect(stale.map((r) => r.id)).toEqual([id]);
    });

    it('orders by created_at ASC (oldest stale first)', async () => {
      // Under burst, the oldest stuck row should be at index 0. Pin
      // so a future refactor (e.g. switching to id-order or
      // last_polled_at-ASC) is a loud regression.
      const created1 = new Date('2026-05-19T01:00:00Z');
      const created2 = new Date('2026-05-19T02:00:00Z');
      const created3 = new Date('2026-05-19T03:00:00Z');
      const id1 = await insertWithTimes({ projectId: projectA, createdAt: created1 });
      const id3 = await insertWithTimes({ projectId: projectA, createdAt: created3 });
      const id2 = await insertWithTimes({ projectId: projectA, createdAt: created2 });

      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:00:00Z'),
        lastPolledBefore: new Date('2026-05-19T07:00:00Z'),
        limit: 50,
      });
      expect(stale.map((r) => r.id)).toEqual([id1, id2, id3]);
    });

    it('enforces the limit (truncates result set)', async () => {
      // Hard-cap pin per ARCHITECTURE.md §10.4 — if this test fails
      // because someone removed the LIMIT clause, the sweeper would
      // try to process every stale row in one tick which is exactly
      // the failure mode the cap defends against.
      const created = new Date('2026-05-19T01:00:00Z');
      for (let i = 0; i < 5; i++) {
        await insertWithTimes({ projectId: projectA, createdAt: created });
      }
      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:00:00Z'),
        lastPolledBefore: new Date('2026-05-19T07:00:00Z'),
        limit: 2,
      });
      expect(stale).toHaveLength(2);
    });

    it('returns empty array when nothing matches (sweeper short-circuit)', async () => {
      // Empty selection → job emits status='skipped' with reason
      // 'nothing_to_do'. Verified at the job layer, but the repo
      // contract is also pinned here.
      await insertWithTimes({
        projectId: projectA,
        createdAt: new Date('2026-05-19T07:55:00Z'),
      });
      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:50:00Z'),
        lastPolledBefore: new Date('2026-05-19T08:00:00Z'),
        limit: 50,
      });
      expect(stale).toEqual([]);
    });

    it('joins project.fal_api_key into the projection (override resolution without N+1)', async () => {
      // The sweeper resolves apiKey = project.falApiKey ?? defaultFalApiKey
      // for each row. JOINing here avoids a per-row SELECT projects
      // — the test pins that the column actually rides along on the
      // result row.
      await db.db
        .update(projects)
        .set({ falApiKey: 'project-A-override-key' })
        .where(eq(projects.id, projectA));

      await insertWithTimes({
        projectId: projectA,
        createdAt: new Date('2026-05-19T01:00:00Z'),
      });
      await insertWithTimes({
        projectId: projectB,
        createdAt: new Date('2026-05-19T01:00:00Z'),
      });

      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:00:00Z'),
        lastPolledBefore: new Date('2026-05-19T07:00:00Z'),
        limit: 50,
      });
      const byProject = new Map(stale.map((r) => [r.projectId, r.projectFalApiKey]));
      expect(byProject.get(projectA)).toBe('project-A-override-key');
      // Project B never had fal_api_key set → NULL → sweeper falls
      // back to the env default.
      expect(byProject.get(projectB)).toBeNull();
    });

    it('stale requests from disabled projects are STILL swept (billing correctness)', async () => {
      // Regression guard for an easy-to-introduce bug: filtering on
      // projects.status = 'active' in the JOIN would silently leave
      // in-flight requests from disabled projects stuck forever, and
      // their billing rows would never close.
      //
      // Lifecycle: when an operator disables a project (e.g. for non-
      // payment), the auth plugin starts rejecting NEW submissions
      // (ApiKeyService.validate + JwtService.verify both check
      // project status). But existing in-flight rows submitted while
      // active must STILL terminate cleanly — fal will eventually
      // emit completed/failed for them, and the sweeper has to mark
      // them so usage reconciliation (Stage 9) sees the closed row.
      // Otherwise we pay fal for inference we never billed against.
      //
      // This test pins that the sweeper's WHERE clause never grows a
      // `projects.status = 'active'` filter. If someone adds one in
      // the future, this test breaks before the production silent-
      // failure does.
      await db.db.update(projects).set({ status: 'disabled' }).where(eq(projects.id, projectA));

      const id = await insertWithTimes({
        projectId: projectA,
        createdAt: new Date('2026-05-19T01:00:00Z'),
      });

      const stale = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:00:00Z'),
        lastPolledBefore: new Date('2026-05-19T07:00:00Z'),
        limit: 50,
      });
      expect(stale.map((r) => r.id)).toEqual([id]);
    });

    it('returns branded ids (RequestId, ProjectId) for type-safe downstream use', async () => {
      // Brand pin: ensures repo doesn't accidentally regress to raw
      // string ids that callers would have to manually brand at
      // every consumption site.
      await insertWithTimes({
        projectId: projectA,
        createdAt: new Date('2026-05-19T01:00:00Z'),
      });
      const [stale] = await repo.findStaleInFlight({
        createdBefore: new Date('2026-05-19T07:00:00Z'),
        lastPolledBefore: new Date('2026-05-19T07:00:00Z'),
        limit: 50,
      });
      // toProjectId / toRequestId are nominal brands — equality with
      // the branded string still works at runtime, type is exercised
      // by the cast assertions in the import line at the top of this
      // file. We just verify the shape is intact.
      expect(typeof stale?.id).toBe('string');
      expect(typeof stale?.projectId).toBe('string');
      expect(stale?.id).toMatch(/^[0-9a-f-]{36}$/);
      expect(stale?.projectId).toBe(projectA);
    });
  });

  describe('isolation between projects', () => {
    it('two projects can each have a request with the same external_id', async () => {
      // We don't enforce uniqueness on external_id (different providers
      // could collide; reconciliation handles the disambiguation). This
      // test pins that decision so any future UNIQUE constraint addition
      // requires explicit consideration.
      await repo.insert({
        projectId: projectA,
        externalId: 'shared-fal-id',
        ...validBase(),
      });
      await expect(
        repo.insert({
          projectId: projectB,
          externalId: 'shared-fal-id',
          ...validBase(),
        }),
      ).resolves.toBeDefined();

      const rows = await db.db.select().from(requests);
      expect(rows).toHaveLength(2);
    });
  });

  describe('provider-scoped billing', () => {
    // Fixture for the Stage 9 billing paths: a terminal request carrying the
    // billing bookkeeping columns. Unlike `insertWithTimes` above, no
    // follow-up raw UPDATE is needed — every billing column has plain
    // NULL/DEFAULT semantics and is writable straight through the insert.
    const COMPLETED_AT = new Date('2026-06-01T00:00:00Z');
    /** Any `completedBefore` at/after this includes a default fixture row. */
    const AFTER_COMPLETION = new Date('2026-06-02T00:00:00Z');

    async function insertBillingRow(opts: {
      projectId?: ProjectId;
      provider?: string;
      model?: string;
      externalId?: string | null;
      status?: 'queued' | 'in_progress' | 'completed' | 'failed' | 'timeout';
      createdAt?: Date;
      completedAt?: Date | null;
      billedSyncedAt?: Date | null;
      providerChargeMicroUsd?: number | null;
      providerBillingState?: 'settled' | 'pending' | 'unavailable' | null;
      billingAttempts?: number;
      billingNextAttemptAt?: Date | null;
    }) {
      const row = await repo.insert({
        ...validBase(),
        projectId: opts.projectId ?? projectA,
        provider: opts.provider ?? 'fal',
        model: opts.model ?? 'fal-ai/flux/dev',
        status: opts.status ?? 'completed',
        externalId: opts.externalId === undefined ? 'ext-default' : opts.externalId,
        completedAt: opts.completedAt === undefined ? COMPLETED_AT : opts.completedAt,
        ...(opts.createdAt !== undefined ? { createdAt: opts.createdAt } : {}),
        billedSyncedAt: opts.billedSyncedAt ?? null,
        providerChargeMicroUsd: opts.providerChargeMicroUsd ?? null,
        providerBillingState: opts.providerBillingState ?? null,
        billingAttempts: opts.billingAttempts ?? 0,
        billingNextAttemptAt: opts.billingNextAttemptAt ?? null,
      });
      return toRequestId(row.id);
    }

    describe('findUnbilledTerminal — provider scoping', () => {
      it('returns ONLY fal rows for provider: fal', async () => {
        // THE regression this suite exists to prevent. fal's billing-sync
        // queries fal's billing-events API by `external_id`. Handed a Pika
        // job id it gets nothing back, the row stays unbilled, and the
        // abandon window eventually writes off real spend as "never
        // billed" — silent money loss in reconciliation.
        const falId = await insertBillingRow({ provider: 'fal', externalId: 'fal-req-1' });
        await insertBillingRow({ provider: 'pika', externalId: 'pika-job-1' });

        const rows = await repo.findUnbilledTerminal({
          completedBefore: AFTER_COMPLETION,
          limit: 50,
          provider: 'fal',
        });

        expect(rows.map((r) => r.id)).toEqual([falId]);
        expect(rows[0]?.externalId).toBe('fal-req-1');
      });

      it('returns ONLY pika rows for provider: pika (symmetric case)', async () => {
        // Same failure in the other direction: Pika's settle job must never
        // be handed a fal request id.
        await insertBillingRow({ provider: 'fal', externalId: 'fal-req-1' });
        const pikaId = await insertBillingRow({ provider: 'pika', externalId: 'pika-job-1' });

        const rows = await repo.findUnbilledTerminal({
          completedBefore: AFTER_COMPLETION,
          limit: 50,
          provider: 'pika',
        });

        expect(rows.map((r) => r.id)).toEqual([pikaId]);
        expect(rows[0]?.externalId).toBe('pika-job-1');
      });

      it('scoping partitions rather than drops: each row surfaces under its own provider', async () => {
        // Guards the opposite mistake — a filter so tight that rows fall out
        // of BOTH sweeps and never get billed at all.
        const falId = await insertBillingRow({ provider: 'fal', externalId: 'fal-req-1' });
        const pikaId = await insertBillingRow({ provider: 'pika', externalId: 'pika-job-1' });

        const fal = await repo.findUnbilledTerminal({
          completedBefore: AFTER_COMPLETION,
          limit: 50,
          provider: 'fal',
        });
        const pika = await repo.findUnbilledTerminal({
          completedBefore: AFTER_COMPLETION,
          limit: 50,
          provider: 'pika',
        });

        expect([...fal, ...pika].map((r) => r.id).sort()).toEqual([falId, pikaId].sort());
      });
    });

    describe('markBillingAbandoned — provider scoping', () => {
      const ANCIENT = new Date('2026-01-01T00:00:00Z');
      const ABANDON_CUTOFF = new Date('2026-02-01T00:00:00Z');

      it('a fal sweep does NOT write off an ancient unbilled pika row', async () => {
        const falId = await insertBillingRow({
          provider: 'fal',
          externalId: 'fal-req-1',
          createdAt: ANCIENT,
        });
        const pikaId = await insertBillingRow({
          provider: 'pika',
          externalId: 'pika-job-1',
          createdAt: ANCIENT,
        });

        const abandoned = await repo.markBillingAbandoned({
          olderThan: ABANDON_CUTOFF,
          provider: 'fal',
        });
        expect(abandoned).toBe(1);

        expect((await repo.findById(falId, projectA))?.billedSyncedAt).toBeInstanceOf(Date);
        // The pika row is still owed to Pika's own settle job. Writing it off
        // on fal's schedule would drop real spend from reconciliation with
        // no error anywhere.
        expect((await repo.findById(pikaId, projectA))?.billedSyncedAt).toBeNull();
      });

      it('a pika sweep does NOT write off an ancient unbilled fal row (symmetric)', async () => {
        const falId = await insertBillingRow({
          provider: 'fal',
          externalId: 'fal-req-1',
          createdAt: ANCIENT,
        });
        const pikaId = await insertBillingRow({
          provider: 'pika',
          externalId: 'pika-job-1',
          createdAt: ANCIENT,
        });

        const abandoned = await repo.markBillingAbandoned({
          olderThan: ABANDON_CUTOFF,
          provider: 'pika',
        });
        expect(abandoned).toBe(1);

        expect((await repo.findById(pikaId, projectA))?.billedSyncedAt).toBeInstanceOf(Date);
        expect((await repo.findById(falId, projectA))?.billedSyncedAt).toBeNull();
      });

      it('the returned count reflects only the scoped rows', async () => {
        // The count is what the job logs and alerts on — an unscoped count
        // would report a fal write-off of rows fal never owned.
        for (let i = 0; i < 2; i++) {
          await insertBillingRow({
            provider: 'fal',
            externalId: `fal-req-${i}`,
            createdAt: ANCIENT,
          });
        }
        for (let i = 0; i < 3; i++) {
          await insertBillingRow({
            provider: 'pika',
            externalId: `pika-job-${i}`,
            createdAt: ANCIENT,
          });
        }

        expect(
          await repo.markBillingAbandoned({ olderThan: ABANDON_CUTOFF, provider: 'fal' }),
        ).toBe(2);
        expect(
          await repo.markBillingAbandoned({ olderThan: ABANDON_CUTOFF, provider: 'pika' }),
        ).toBe(3);
        // Idempotent: the rows are now billing-resolved, so a repeat sweep
        // abandons nothing.
        expect(
          await repo.markBillingAbandoned({ olderThan: ABANDON_CUTOFF, provider: 'fal' }),
        ).toBe(0);
      });
    });

    describe('recordProviderCharge', () => {
      it('writes state + amount + next-attempt in one statement', async () => {
        const id = await insertBillingRow({ provider: 'pika', externalId: 'pika-job-1' });
        const nextAttemptAt = new Date('2026-06-01T01:00:00Z');

        await repo.recordProviderCharge({
          id,
          state: 'pending',
          microUsd: 1234,
          nextAttemptAt,
        });

        const row = await repo.findById(id, projectA);
        expect(row?.providerBillingState).toBe('pending');
        expect(row?.providerChargeMicroUsd).toBe(1234);
        expect(row?.billingNextAttemptAt?.toISOString()).toBe(nextAttemptAt.toISOString());
        // Untouched by this call — only the settle job bumps attempts.
        expect(row?.billingAttempts).toBe(0);
        expect(row?.billedSyncedAt).toBeNull();
      });

      it('clears next-attempt on settle (nothing owed) while keeping the amount', async () => {
        const id = await insertBillingRow({
          provider: 'pika',
          externalId: 'pika-job-1',
          providerBillingState: 'pending',
          billingNextAttemptAt: new Date('2026-06-01T01:00:00Z'),
        });

        await repo.recordProviderCharge({
          id,
          state: 'settled',
          microUsd: 4200,
          nextAttemptAt: null,
        });

        const row = await repo.findById(id, projectA);
        expect(row?.providerBillingState).toBe('settled');
        expect(row?.providerChargeMicroUsd).toBe(4200);
        // NULL is the "no deferred read owed" signal the settle sweep filters
        // on — a settled row must drop out of findPendingProviderCharges.
        expect(row?.billingNextAttemptAt).toBeNull();
      });

      it('persists microUsd: 0 as 0, not NULL (a zero charge is a real settled charge)', async () => {
        // A failed job collects nothing, and a completed one reads 0 when the
        // quote was $0. If 0 fell through the `!== undefined` guard as
        // "missing", the row would look unread forever and the settle sweep
        // would re-poll it until the abandon window.
        const id = await insertBillingRow({ provider: 'pika', externalId: 'pika-job-1' });

        await repo.recordProviderCharge({ id, state: 'settled', microUsd: 0, nextAttemptAt: null });

        const row = await repo.findById(id, projectA);
        expect(row?.providerChargeMicroUsd).toBe(0);
        expect(row?.providerChargeMicroUsd).not.toBeNull();
        expect(typeof row?.providerChargeMicroUsd).toBe('number');
        expect(row?.providerBillingState).toBe('settled');
      });

      it('omitting microUsd does NOT erase a previously stored amount', async () => {
        // Sequence that happens in production: the terminal poll settles a
        // charge, then a later bookkeeping write records a `pending` state
        // with no figure attached. The settled number must survive — losing
        // it would under-report spend with no trace.
        const id = await insertBillingRow({ provider: 'pika', externalId: 'pika-job-1' });

        await repo.recordProviderCharge({
          id,
          state: 'settled',
          microUsd: 500,
          nextAttemptAt: null,
        });
        await repo.recordProviderCharge({
          id,
          state: 'pending',
          nextAttemptAt: new Date('2026-06-01T01:00:00Z'),
        });

        const row = await repo.findById(id, projectA);
        expect(row?.providerChargeMicroUsd).toBe(500);
        expect(row?.providerBillingState).toBe('pending');
      });

      it('incrementAttempts: true bumps billing_attempts by exactly 1 per call', async () => {
        // Read-modify-write in JS would lose increments between concurrent
        // settle ticks; the repo does it in SQL. Two calls => exactly 2.
        const id = await insertBillingRow({ provider: 'pika', externalId: 'pika-job-1' });
        const nextAttemptAt = new Date('2026-06-01T01:00:00Z');

        await repo.recordProviderCharge({
          id,
          state: 'pending',
          nextAttemptAt,
          incrementAttempts: true,
        });
        expect((await repo.findById(id, projectA))?.billingAttempts).toBe(1);

        await repo.recordProviderCharge({
          id,
          state: 'pending',
          nextAttemptAt,
          incrementAttempts: true,
        });
        expect((await repo.findById(id, projectA))?.billingAttempts).toBe(2);
      });

      it('omitting incrementAttempts leaves billing_attempts unchanged', async () => {
        // The route records the terminal-poll charge without consuming a
        // retry budget — only the settle job pays into the ladder.
        const id = await insertBillingRow({
          provider: 'pika',
          externalId: 'pika-job-1',
          billingAttempts: 3,
        });

        await repo.recordProviderCharge({
          id,
          state: 'pending',
          nextAttemptAt: new Date('2026-06-01T01:00:00Z'),
        });
        expect((await repo.findById(id, projectA))?.billingAttempts).toBe(3);

        await repo.recordProviderCharge({
          id,
          state: 'pending',
          nextAttemptAt: new Date('2026-06-01T02:00:00Z'),
          incrementAttempts: false,
        });
        expect((await repo.findById(id, projectA))?.billingAttempts).toBe(3);
      });

      it('round-trips a value past int4 (bigint column, micro-USD ledger unit)', async () => {
        // $9,000 = 9e9 micro-USD, well past int4's 2.1e9 ceiling. If the
        // column (or the Drizzle mode) ever narrows to integer, this fails
        // loudly instead of silently truncating a large invoice.
        const id = await insertBillingRow({ provider: 'pika', externalId: 'pika-job-1' });

        await repo.recordProviderCharge({
          id,
          state: 'settled',
          microUsd: 9_000_000_000,
          nextAttemptAt: null,
        });

        const row = await repo.findById(id, projectA);
        expect(row?.providerChargeMicroUsd).toBe(9_000_000_000);
        expect(typeof row?.providerChargeMicroUsd).toBe('number');
      });

      it('is a no-op for an unknown id (no row matches WHERE)', async () => {
        await expect(
          repo.recordProviderCharge({
            id: toRequestId('44444444-4444-4444-4444-444444444444'),
            state: 'settled',
            microUsd: 10,
            nextAttemptAt: null,
          }),
        ).resolves.toBeUndefined();
      });
    });

    describe('findPendingProviderCharges', () => {
      const DUE_EARLY = new Date('2026-06-01T01:00:00Z');
      const DUE_LATE = new Date('2026-06-01T03:00:00Z');
      const SWEEP_AT = new Date('2026-06-01T04:00:00Z');
      const NOT_YET_DUE = new Date('2026-06-01T09:00:00Z');

      /** A row that satisfies every filter — tests mutate one field at a time. */
      function duePika(overrides: Parameters<typeof insertBillingRow>[0] = {}) {
        return insertBillingRow({
          provider: 'pika',
          externalId: 'pika-job-1',
          providerBillingState: 'pending',
          billingNextAttemptAt: DUE_EARLY,
          ...overrides,
        });
      }

      it('returns only rows for the requested provider', async () => {
        const pikaId = await duePika();
        await insertBillingRow({
          provider: 'fal',
          externalId: 'fal-req-1',
          providerBillingState: 'pending',
          billingNextAttemptAt: DUE_EARLY,
        });

        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id)).toEqual([pikaId]);
      });

      it('excludes a row whose next attempt is in the FUTURE (backoff not elapsed)', async () => {
        const dueId = await duePika();
        await duePika({ externalId: 'pika-job-2', billingNextAttemptAt: NOT_YET_DUE });

        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id)).toEqual([dueId]);
      });

      it('includes a row due exactly at dueBefore (boundary is inclusive)', async () => {
        // `lte`, not `lt` — an exclusive bound would leave a row that came
        // due on the tick boundary waiting a whole extra cycle.
        const id = await duePika({ billingNextAttemptAt: SWEEP_AT });
        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id)).toEqual([id]);
      });

      it('INCLUDES a settled-inline row with NULL billing_next_attempt_at (owes only the ClickHouse write)', async () => {
        // The COMMON case, and the one that was silently broken: a charge
        // that came back `settled` on the very first terminal poll is
        // stored with nextAttemptAt = NULL. If the scan required
        // `IS NOT NULL`, that row would never reach ClickHouse
        // `request_billing` at all — pika spend would read as zero.
        const dueId = await duePika();
        const settledId = await duePika({
          externalId: 'pika-job-settled',
          providerBillingState: 'settled',
          providerChargeMicroUsd: 1_234_567,
          billingNextAttemptAt: null,
        });

        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id).sort()).toEqual([dueId, settledId].sort());
        const settled = rows.find((r) => r.id === settledId);
        expect(settled?.billingState).toBe('settled');
        // Carried through so the settle job can write ClickHouse without
        // spending an API call re-reading a charge it already has.
        expect(settled?.chargeMicroUsd).toBe(1_234_567);
      });

      it('INCLUDES a terminal row whose charge was never recorded at all (state + next-attempt both NULL)', async () => {
        // The route observed the terminal transition but the best-effort
        // `recordProviderCharge` never landed (process died, or the write
        // failed and was swallowed). Without this branch the charge is
        // lost forever and nothing anywhere says so.
        const neverRecorded = await duePika({
          externalId: 'pika-job-never-recorded',
          providerBillingState: null,
          providerChargeMicroUsd: null,
          billingNextAttemptAt: null,
        });

        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id)).toContain(neverRecorded);
        const row = rows.find((r) => r.id === neverRecorded);
        expect(row?.billingState).toBeNull();
        expect(row?.chargeMicroUsd).toBeNull();
      });

      it('excludes an already billing-resolved row (billed_synced_at set)', async () => {
        const dueId = await duePika();
        await duePika({
          externalId: 'pika-job-2',
          billedSyncedAt: new Date('2026-06-01T00:30:00Z'),
        });

        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id)).toEqual([dueId]);
      });

      it('excludes a row with NULL external_id (nothing to re-read the charge by)', async () => {
        const dueId = await duePika();
        await duePika({ externalId: null });

        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id)).toEqual([dueId]);
      });

      it('excludes non-terminal rows (the charge is not final yet)', async () => {
        const dueId = await duePika();
        await duePika({ externalId: 'pika-job-2', status: 'queued' });
        await duePika({ externalId: 'pika-job-3', status: 'in_progress' });

        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id)).toEqual([dueId]);
      });

      it('includes every terminal status (failed / timeout jobs can still be charged)', async () => {
        const completedId = await duePika({ externalId: 'pika-job-1', status: 'completed' });
        const failedId = await duePika({ externalId: 'pika-job-2', status: 'failed' });
        const timeoutId = await duePika({ externalId: 'pika-job-3', status: 'timeout' });

        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows.map((r) => r.id).sort()).toEqual([completedId, failedId, timeoutId].sort());
      });

      it('orders by completed_at ASC and honours the limit', async () => {
        // Oldest COMPLETION first, deliberately NOT oldest next-attempt: a
        // settled-inline row carries a NULL billing_next_attempt_at, and
        // Postgres sorts NULLs last on ASC — ordering by that column would
        // let a backlog of deferred re-reads starve the common case out of
        // every batch.
        const late = await duePika({
          externalId: 'pika-job-3',
          completedAt: new Date('2026-06-01T00:30:00Z'),
          billingNextAttemptAt: DUE_LATE,
        });
        const early = await duePika({
          externalId: 'pika-job-1',
          completedAt: new Date('2026-06-01T00:10:00Z'),
        });
        // Settled inline → NULL next-attempt, and completed BETWEEN the
        // other two. It must land in the middle, not last.
        const mid = await duePika({
          externalId: 'pika-job-2',
          completedAt: new Date('2026-06-01T00:20:00Z'),
          providerBillingState: 'settled',
          providerChargeMicroUsd: 42,
          billingNextAttemptAt: null,
        });

        const all = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(all.map((r) => r.id)).toEqual([early, mid, late]);

        const capped = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 2,
        });
        expect(capped.map((r) => r.id)).toEqual([early, mid]);
      });

      it('joins project name and carries attempts + state through the projection', async () => {
        // The settle job needs the project name for the per-project
        // `request_events` row and the attempt count to pick the next backoff
        // step — both must ride along, no N+1 follow-up SELECT.
        const id = await duePika({
          model: 'pika/v2/turbo',
          billingAttempts: 4,
          providerBillingState: 'unavailable',
        });

        const [row] = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });

        expect(row?.id).toBe(id);
        expect(row?.projectId).toBe(projectA);
        expect(row?.projectName).toBe('Project A');
        expect(row?.externalId).toBe('pika-job-1');
        expect(row?.model).toBe('pika/v2/turbo');
        expect(row?.provider).toBe('pika');
        expect(row?.statusUrl).toBe(validBase().statusUrl);
        expect(row?.completedAt?.toISOString()).toBe(COMPLETED_AT.toISOString());
        expect(row?.billingAttempts).toBe(4);
        expect(row?.billingState).toBe('unavailable');
        // Branded ids, same contract as findStaleInFlight.
        expect(typeof row?.id).toBe('string');
        expect(row?.id).toMatch(/^[0-9a-f-]{36}$/);
      });

      it('returns [] when nothing is due (settle sweep short-circuit)', async () => {
        await duePika({ billingNextAttemptAt: NOT_YET_DUE });
        const rows = await repo.findPendingProviderCharges({
          provider: 'pika',
          dueBefore: SWEEP_AT,
          limit: 50,
        });
        expect(rows).toEqual([]);
      });
    });
  });
});
