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
  let projectA: string;
  let projectB: string;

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
    projectA = inserted[0].id;
    projectB = inserted[1].id;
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
      await expect(
        repo.insert({
          projectId: '00000000-0000-0000-0000-000000000000',
          ...validBase(),
        }),
      ).rejects.toThrow(/foreign key|projects_id_fk|violates/i);
    });
  });

  describe('findById', () => {
    it('returns the row when id+project match', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const found = await repo.findById(inserted.id, projectA);
      expect(found?.id).toBe(inserted.id);
    });

    it('returns null when id exists but belongs to another project (info-hiding)', async () => {
      // This is the tenant-isolation contract: cross-project access
      // returns the same response as not-found, so probing for
      // existence by random UUID can't leak whether it exists.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const found = await repo.findById(inserted.id, projectB);
      expect(found).toBeNull();
    });

    it('returns null when id is unknown', async () => {
      const found = await repo.findById('11111111-1111-1111-1111-111111111111', projectA);
      expect(found).toBeNull();
    });
  });

  describe('updateStatusAndPolled', () => {
    it('updates status and stamps last_polled_at; leaves completed_at NULL for non-terminal', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      const polledAt = new Date('2026-05-15T12:00:00Z');
      await repo.updateStatusAndPolled({
        id: inserted.id,
        status: 'in_progress',
        lastPolledAt: polledAt,
      });

      const row = await repo.findById(inserted.id, projectA);
      expect(row?.status).toBe('in_progress');
      expect(row?.lastPolledAt?.toISOString()).toBe(polledAt.toISOString());
      expect(row?.completedAt).toBeNull();
    });

    it('sets completed_at when status flips to terminal', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const completedAt = new Date('2026-05-15T12:00:05Z');
      await repo.updateStatusAndPolled({
        id: inserted.id,
        status: 'completed',
        lastPolledAt: completedAt,
        completedAt,
      });
      const row = await repo.findById(inserted.id, projectA);
      expect(row?.status).toBe('completed');
      expect(row?.completedAt?.toISOString()).toBe(completedAt.toISOString());
    });

    it('does not overwrite terminal status (race protection: completed → timeout attempt)', async () => {
      // Race scenario in production: the /v1/queue/status route and
      // the Stage 8 sweeper both poll fal at the same time. Route
      // sees COMPLETED with a real result, writes status='completed'.
      // Sweeper has a stale view (took longer to dispatch its fal
      // call) and times out the request locally → tries to write
      // status='timeout'. Without the WHERE clause filter on the
      // current status, the second writer would clobber the first
      // and we'd lose the actual completion record.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      // Observer A finishes first with 'completed'.
      const completedAt = new Date('2026-05-15T12:00:05Z');
      await repo.updateStatusAndPolled({
        id: inserted.id,
        status: 'completed',
        lastPolledAt: completedAt,
        completedAt,
      });

      // Observer B arrives late with a stale view, tries to time it out.
      await repo.updateStatusAndPolled({
        id: inserted.id,
        status: 'timeout',
        lastPolledAt: new Date('2026-05-15T12:01:00Z'),
        completedAt: new Date('2026-05-15T12:01:00Z'),
      });

      // Observer A's record is preserved verbatim.
      const row = await repo.findById(inserted.id, projectA);
      expect(row?.status).toBe('completed');
      expect(row?.completedAt?.toISOString()).toBe(completedAt.toISOString());
      expect(row?.lastPolledAt?.toISOString()).toBe(completedAt.toISOString());
    });

    it('does not overwrite completed with failed (terminal-to-terminal also no-op)', async () => {
      // Same row-immutability guarantee applies between any two
      // terminal statuses. A buggy retry that re-classifies a
      // completed request as failed must not be able to corrupt
      // the source of truth.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      const completedAt = new Date('2026-05-15T12:00:05Z');
      await repo.updateStatusAndPolled({
        id: inserted.id,
        status: 'completed',
        lastPolledAt: completedAt,
        completedAt,
      });

      // Adversary attempts terminal-to-terminal overwrite.
      await repo.updateStatusAndPolled({
        id: inserted.id,
        status: 'failed',
        lastPolledAt: new Date('2026-05-15T12:02:00Z'),
        completedAt: new Date('2026-05-15T12:02:00Z'),
      });

      const row = await repo.findById(inserted.id, projectA);
      expect(row?.status).toBe('completed');
      expect(row?.completedAt?.toISOString()).toBe(completedAt.toISOString());
    });

    it('omitting completedAt leaves an already-set completed_at intact', async () => {
      // Regression guard: an in-flight update after terminal should never
      // clobber completed_at. Drizzle's set({...}) writes only supplied
      // keys, but a careless future change could break this.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const completedAt = new Date('2026-05-15T12:00:05Z');
      await repo.updateStatusAndPolled({
        id: inserted.id,
        status: 'completed',
        lastPolledAt: completedAt,
        completedAt,
      });
      // Second sweep ticks last_polled_at without re-setting completedAt.
      await repo.updateStatusAndPolled({
        id: inserted.id,
        status: 'completed',
        lastPolledAt: new Date('2026-05-15T12:30:00Z'),
      });
      const row = await repo.findById(inserted.id, projectA);
      expect(row?.completedAt?.toISOString()).toBe(completedAt.toISOString());
    });
  });

  describe('acquireMetricEmitLock', () => {
    it('returns true on first call, stamps metric_emitted_at', async () => {
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      const won = await repo.acquireMetricEmitLock(inserted.id);
      expect(won).toBe(true);

      const row = await repo.findById(inserted.id, projectA);
      expect(row?.metricEmittedAt).toBeInstanceOf(Date);
    });

    it('returns false on subsequent calls — exactly-once across observers', async () => {
      // The single-writer invariant: even if the route AND the Stage 8
      // sweeper both observe a transition, only one of them emits.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });

      expect(await repo.acquireMetricEmitLock(inserted.id)).toBe(true);
      expect(await repo.acquireMetricEmitLock(inserted.id)).toBe(false);
      expect(await repo.acquireMetricEmitLock(inserted.id)).toBe(false);
    });

    it('parallel attempts: exactly one wins (concurrency stress)', async () => {
      // Spawning 20 concurrent acquire calls hits the row hard enough
      // to flush out any non-atomicity in the UPDATE...WHERE...IS NULL
      // pattern. Postgres MVCC guarantees only one succeeds, but the
      // test pins the guarantee so a future refactor (e.g. swapping
      // for a read-then-write pattern) breaks loudly.
      const inserted = await repo.insert({ projectId: projectA, ...validBase() });
      const results = await Promise.all(
        Array.from({ length: 20 }, () => repo.acquireMetricEmitLock(inserted.id)),
      );
      const winners = results.filter((r) => r === true);
      expect(winners).toHaveLength(1);
    });

    it('returns false for unknown id (no row → nothing to lock)', async () => {
      const won = await repo.acquireMetricEmitLock('22222222-2222-2222-2222-222222222222');
      expect(won).toBe(false);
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
