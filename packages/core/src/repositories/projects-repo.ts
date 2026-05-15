import { and, eq } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import type * as schema from '../db/schema/index.js';
import { type Project, projects } from '../db/schema/projects.js';

export type ProjectsRepoDbClient = DbClient<typeof schema>;

export interface ProjectsRepo {
  findActiveByFirebaseAud(aud: string): Promise<Project | null>;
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
  };
}
