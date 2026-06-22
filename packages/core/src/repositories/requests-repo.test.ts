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
});
