import { ProviderError } from '@ai-gateway/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { DbClient } from '../db/client.js';
import { type ApiKey, type NewApiKey, apiKeys } from '../db/schema/api-keys.js';
import type * as schema from '../db/schema/index.js';
import { type Project, projects } from '../db/schema/projects.js';

export type ApiKeysRepoDbClient = DbClient<typeof schema>;

export interface ActiveApiKey {
  readonly key: ApiKey;
  readonly project: Project;
}

export interface ApiKeysRepo {
  /**
   * Returns the active api_key joined with its active project, or null when
   * the hash doesn't match, the key is revoked, or the project is disabled.
   * Combines the §7.2 lookup query in a single round-trip.
   */
  findActiveWithProject(keyHash: string): Promise<ActiveApiKey | null>;
  insert(values: NewApiKey): Promise<ApiKey>;
  revoke(id: string): Promise<void>;
  updateLastUsed(id: string): Promise<void>;
}

export function createApiKeysRepo(client: ApiKeysRepoDbClient): ApiKeysRepo {
  return {
    async findActiveWithProject(keyHash) {
      const rows = await client.db
        .select({ key: apiKeys, project: projects })
        .from(apiKeys)
        .innerJoin(projects, eq(apiKeys.projectId, projects.id))
        .where(
          and(
            eq(apiKeys.keyHash, keyHash),
            isNull(apiKeys.revokedAt),
            eq(projects.status, 'active'),
          ),
        )
        .limit(1);
      return rows[0] ?? null;
    },

    async insert(values) {
      const [row] = await client.db.insert(apiKeys).values(values).returning();
      if (!row) {
        throw new ProviderError('api_keys insert returned no rows');
      }
      return row;
    },

    async revoke(id) {
      await client.db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, id));
    },

    async updateLastUsed(id) {
      await client.db.update(apiKeys).set({ lastUsedAt: new Date() }).where(eq(apiKeys.id, id));
    },
  };
}
