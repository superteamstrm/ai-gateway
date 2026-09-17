import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { type NewProject, projects } from '../db/schema/projects.js';
import { type TestDbClient, connectTestDb, truncateAllTables } from '../db/testing.js';
import { type ProjectIdentity, type ProjectsRepo, createProjectsRepo } from './projects-repo.js';

const POSTGRES_TEST_URL = process.env.POSTGRES_TEST_URL;

// Distinctive values so a leak is detectable by content and not only by key
// name: an aliased or renamed column would still carry the secret itself.
const FAL_KEY_SENTINEL = 'fal-key-must-never-leave-the-database';
const FAL_ADMIN_KEY_SENTINEL = 'fal-admin-key-must-never-leave-the-database';

/**
 * The whole protection of the export path is the column projection in
 * `IDENTITY_COLUMNS`. A future `select()` with no argument would silently
 * widen it to `SELECT *` and carry plain-text provider credentials into a
 * response DTO — without changing a single type, since `Project` is
 * assignable to nothing the caller checks. So assert on the runtime shape:
 * the exact key set, the absence of each credential key under both the
 * Drizzle (camelCase) and the SQL (snake_case) spelling, and the absence of
 * the secret values anywhere in the serialized object.
 */
function expectNoProviderCredentials(identity: ProjectIdentity): void {
  expect(Object.keys(identity).sort()).toEqual(['firebaseAud', 'id', 'name', 'status']);
  expect(identity).not.toHaveProperty('falApiKey');
  expect(identity).not.toHaveProperty('falAdminKey');
  expect(identity).not.toHaveProperty('fal_api_key');
  expect(identity).not.toHaveProperty('fal_admin_key');

  const serialized = JSON.stringify(identity);
  expect(serialized).not.toContain(FAL_KEY_SENTINEL);
  expect(serialized).not.toContain(FAL_ADMIN_KEY_SENTINEL);
}

describe.skipIf(!POSTGRES_TEST_URL)('ProjectsRepo (integration)', () => {
  let db: TestDbClient;
  let repo: ProjectsRepo;

  beforeAll(() => {
    db = connectTestDb();
    repo = createProjectsRepo(db);
  });

  afterAll(async () => {
    await db.close();
  });

  // `projects` is the table under test, so nothing is seeded globally:
  // every test builds exactly the population it asserts about, and the
  // empty-table case stays reachable.
  beforeEach(async () => {
    await truncateAllTables(db);
  });

  async function insertProject(values: NewProject): Promise<string> {
    const inserted = await db.db.insert(projects).values(values).returning({ id: projects.id });
    const row = inserted[0];
    if (!row) {
      throw new Error(`seed: insert of project "${values.name}" returned no row`);
    }
    return row.id;
  }

  /** A project carrying BOTH plain-text provider credentials. */
  function withCredentials(values: NewProject): NewProject {
    return { ...values, falApiKey: FAL_KEY_SENTINEL, falAdminKey: FAL_ADMIN_KEY_SENTINEL };
  }

  describe('findIdentityByFirebaseAud', () => {
    it('resolves an active project by its firebase audience', async () => {
      const id = await insertProject({
        name: 'orion-app',
        firebaseAud: 'orion-firebase-project',
        status: 'active',
      });

      const identity = await repo.findIdentityByFirebaseAud('orion-firebase-project');

      expect(identity).not.toBeNull();
      expect(identity?.id).toBe(id);
      expect(identity?.name).toBe('orion-app');
      expect(identity?.firebaseAud).toBe('orion-firebase-project');
      expect(identity?.status).toBe('active');
    });

    it('resolves a DISABLED project too — the operator still needs its final usage and spend report', async () => {
      // THE point of this method, and the only difference from
      // `findActiveByFirebaseAud`. A project switched off last week is
      // precisely the one an operator asks for a closing report on: the
      // requests were made, the money was spent, and the rows are still in
      // the database. 404-ing it would hide history that exists and was
      // paid for — an export that silently drops a shut-down app understates
      // the company-wide total and nobody can tell from the response.
      const id = await insertProject({
        name: 'sunset-app',
        firebaseAud: 'sunset-firebase-project',
        status: 'disabled',
      });

      const identity = await repo.findIdentityByFirebaseAud('sunset-firebase-project');

      expect(identity).not.toBeNull();
      expect(identity?.id).toBe(id);
      expect(identity?.name).toBe('sunset-app');
      // Not merely "resolved anyway": the disabled state rides along in the
      // projection so the caller can label the report as final.
      expect(identity?.status).toBe('disabled');
    });

    it('returns null for an unknown audience', async () => {
      await insertProject({ name: 'orion-app', firebaseAud: 'orion-firebase-project' });

      expect(await repo.findIdentityByFirebaseAud('no-such-firebase-project')).toBeNull();
    });

    it('returns null — not a crash — when the stored project has firebase_aud NULL and another aud is looked up', async () => {
      // A backend-only tenant has no Firebase app at all, so it cannot be
      // addressed by an audience. SQL equality never matches NULL, and the
      // lookup must come back empty rather than throw or match by accident.
      await insertProject({ name: 'backend-only-app', firebaseAud: null });

      expect(await repo.findIdentityByFirebaseAud('some-firebase-project')).toBeNull();
    });

    it('does not carry fal_api_key / fal_admin_key into the returned identity', async () => {
      await insertProject(
        withCredentials({
          name: 'orion-app',
          firebaseAud: 'orion-firebase-project',
          status: 'active',
        }),
      );

      const identity = await repo.findIdentityByFirebaseAud('orion-firebase-project');

      expect(identity).not.toBeNull();
      if (!identity) {
        throw new Error('expected an identity to assert the projection on');
      }
      expectNoProviderCredentials(identity);
    });

    it('keeps the credential projection narrow for a disabled project as well', async () => {
      // The disabled branch is the new code path; it must not be the one
      // that widens the projection.
      await insertProject(
        withCredentials({
          name: 'sunset-app',
          firebaseAud: 'sunset-firebase-project',
          status: 'disabled',
        }),
      );

      const identity = await repo.findIdentityByFirebaseAud('sunset-firebase-project');

      expect(identity?.status).toBe('disabled');
      if (!identity) {
        throw new Error('expected an identity to assert the projection on');
      }
      expectNoProviderCredentials(identity);
    });
  });

  describe('listIdentities', () => {
    it('returns every project, including backend-only tenants (firebase_aud NULL) and disabled ones', async () => {
      // Three kinds of row that an over-eager WHERE would drop, and each
      // omission makes a company-wide spend export understate itself
      // silently — the response still looks complete.
      await insertProject({ name: 'alpha-app', firebaseAud: 'alpha-firebase-project' });
      await insertProject({ name: 'backend-only-app', firebaseAud: null });
      await insertProject({
        name: 'sunset-app',
        firebaseAud: 'sunset-firebase-project',
        status: 'disabled',
      });
      await insertProject({ name: 'silent-backend-app', firebaseAud: null, status: 'disabled' });

      const identities = await repo.listIdentities();

      expect(identities).toHaveLength(4);
      expect(identities.map((p) => p.name)).toEqual([
        'alpha-app',
        'backend-only-app',
        'silent-backend-app',
        'sunset-app',
      ]);
      expect(identities.find((p) => p.name === 'backend-only-app')?.firebaseAud).toBeNull();
      expect(identities.find((p) => p.name === 'sunset-app')?.status).toBe('disabled');
      expect(identities.find((p) => p.name === 'silent-backend-app')).toEqual({
        id: expect.any(String),
        name: 'silent-backend-app',
        firebaseAud: null,
        status: 'disabled',
      });
    });

    it('orders by name ascending, stably across calls', async () => {
      // Inserted in deliberately scrambled order: without the ORDER BY,
      // Postgres is free to return heap order and the export would reshuffle
      // between two calls that read the same data.
      await insertProject({ name: 'zephyr-app', firebaseAud: 'zephyr-firebase-project' });
      await insertProject({ name: 'alpha-app', firebaseAud: null });
      await insertProject({
        name: 'mango-app',
        firebaseAud: 'mango-firebase-project',
        status: 'disabled',
      });

      const first = await repo.listIdentities();
      const second = await repo.listIdentities();

      expect(first.map((p) => p.name)).toEqual(['alpha-app', 'mango-app', 'zephyr-app']);
      expect(second.map((p) => p.name)).toEqual(first.map((p) => p.name));
      expect(second.map((p) => p.id)).toEqual(first.map((p) => p.id));
    });

    it('returns [] on an empty table', async () => {
      expect(await repo.listIdentities()).toEqual([]);
    });

    it('does not carry fal_api_key / fal_admin_key into any row', async () => {
      await insertProject(
        withCredentials({ name: 'alpha-app', firebaseAud: 'alpha-firebase-project' }),
      );
      await insertProject(withCredentials({ name: 'backend-only-app', firebaseAud: null }));
      await insertProject(
        withCredentials({
          name: 'sunset-app',
          firebaseAud: 'sunset-firebase-project',
          status: 'disabled',
        }),
      );

      const identities = await repo.listIdentities();

      expect(identities).toHaveLength(3);
      for (const identity of identities) {
        expectNoProviderCredentials(identity);
      }
    });
  });

  describe('findActiveByFirebaseAud (regression guard — sits beside the identity lookup now)', () => {
    it('still filters to active: a disabled project must not resolve on the request path', async () => {
      // The two lookups differ in exactly this, and they now sit next to each
      // other in the same file. Reporting may read a disabled project;
      // the request path may not — a disabled project must not be able to
      // spend money.
      await insertProject({
        name: 'sunset-app',
        firebaseAud: 'sunset-firebase-project',
        status: 'disabled',
      });

      expect(await repo.findActiveByFirebaseAud('sunset-firebase-project')).toBeNull();
      // Same aud, same row, opposite answer — the contrast is the contract.
      expect((await repo.findIdentityByFirebaseAud('sunset-firebase-project'))?.status).toBe(
        'disabled',
      );
    });

    it('resolves an active project and — unlike the identity projection — carries the provider credentials the request path needs', async () => {
      const id = await insertProject(
        withCredentials({
          name: 'orion-app',
          firebaseAud: 'orion-firebase-project',
          status: 'active',
        }),
      );

      const project = await repo.findActiveByFirebaseAud('orion-firebase-project');

      expect(project?.id).toBe(id);
      expect(project?.status).toBe('active');
      // Deliberate asymmetry: the request path needs the per-project key
      // override to call the provider, the export path does not.
      expect(project?.falApiKey).toBe(FAL_KEY_SENTINEL);
      expect(project?.falAdminKey).toBe(FAL_ADMIN_KEY_SENTINEL);
    });

    it('returns null for an unknown audience', async () => {
      await insertProject({ name: 'orion-app', firebaseAud: 'orion-firebase-project' });

      expect(await repo.findActiveByFirebaseAud('no-such-firebase-project')).toBeNull();
    });
  });
});
