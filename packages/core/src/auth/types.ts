import type { ApiKeyId, ProjectId } from '@ai-gateway/shared';

/**
 * Subset of the projects row that auth-derived consumers actually need.
 * Excludes timestamps and notes so the structure survives JSON.stringify
 * round-trips through Redis without lossy Date conversions.
 */
export interface ProjectSummary {
  readonly id: ProjectId;
  readonly name: string;
  readonly firebaseAud: string | null;
  readonly status: 'active' | 'disabled';
  readonly falApiKey: string | null;
  readonly rateLimitRpm: number | null;
}

export type AuthSource = 'jwt' | 'api_key';

export interface AuthenticatedContext {
  readonly project: ProjectSummary;
  readonly source: AuthSource;
  /** Firebase user id (token.sub) when source = 'jwt'. */
  readonly userId?: string;
  /** Branded UUID of the api_keys row when source = 'api_key'. */
  readonly apiKeyId?: ApiKeyId;
}
