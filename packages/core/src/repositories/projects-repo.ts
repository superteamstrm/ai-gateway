import { and, asc, eq } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import type * as schema from '../db/schema/index.js';
import { type Project, projects } from '../db/schema/projects.js';

export type ProjectsRepoDbClient = DbClient<typeof schema>;

/**
 * Identity of a project for the admin usage export. Deliberately a
 * NARROW projection rather than the full `Project` row: that row carries
 * `fal_api_key` and `fal_admin_key` in plain text, and the export path
 * has no business loading provider credentials into memory, let alone
 * risking them reaching a response DTO.
 */
export interface ProjectIdentity {
  readonly id: string;
  readonly name: string;
  readonly firebaseAud: string | null;
  readonly status: 'active' | 'disabled';
}

const IDENTITY_COLUMNS = {
  id: projects.id,
  name: projects.name,
  firebaseAud: projects.firebaseAud,
  status: projects.status,
} as const;

export interface ProjectsRepo {
  findActiveByFirebaseAud(aud: string): Promise<Project | null>;

  /**
   * Resolves a Firebase audience to a project identity REGARDLESS of
   * status, for the admin usage export.
   *
   * Distinct from `findActiveByFirebaseAud` on purpose. That one gates
   * the request path, where a disabled project must not be able to spend
   * money. Reporting is the opposite case: a project that was disabled
   * last week is exactly the one an operator needs a final usage and
   * spend report for, and 404-ing it would hide historical data that
   * exists and was paid for. `status` rides along in the projection so
   * the caller can surface it.
   */
  findIdentityByFirebaseAud(aud: string): Promise<ProjectIdentity | null>;

  /**
   * Every project, for the "one key, all applications" export. Ordered
   * by name so the response is stable across calls.
   *
   * No pagination: `projects` is an operator-curated table holding one
   * row per company app — tens of rows, not thousands. If it ever grows
   * past a few hundred, this is the place to add keyset paging.
   */
  listIdentities(): Promise<readonly ProjectIdentity[]>;
}

export function createProjectsRepo(client: ProjectsRepoDbClient): ProjectsRepo {
  return {
    async findActiveByFirebaseAud(aud) {
      const rows = await client.db
        .select()
        .from(projects)
        .where(and(eq(projects.firebaseAud, aud), eq(projects.status, 'active')))
        .limit(1);
      return rows[0] ?? null;
    },

    async findIdentityByFirebaseAud(aud) {
      const rows = await client.db
        .select(IDENTITY_COLUMNS)
        .from(projects)
        .where(eq(projects.firebaseAud, aud))
        .limit(1);
      return rows[0] ?? null;
    },

    async listIdentities() {
      return await client.db
        .select(IDENTITY_COLUMNS)
        .from(projects)
        // A project with no firebase_aud is a backend-only tenant: it has
        // no Firebase app, so it cannot be addressed by one. It is still
        // returned by the all-projects export — omitting it would make
        // company-wide spend silently understate itself.
        .orderBy(asc(projects.name));
    },
  };
}
