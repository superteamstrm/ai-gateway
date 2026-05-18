import type { RequestId } from '@ai-gateway/shared';
import type { AuthSource, ProjectSummary } from '../auth/types.js';
import type { RequestStatus } from '../repositories/requests-repo.js';

/**
 * Caller-facing input to `QueueService.submit`. The route handler
 * builds this from validated body + the authenticated context.
 *
 * Stage 5 supports only `provider: 'fal'`. A second provider value
 * (e.g. 'replicate') is a Stage post-MVP change that adds a second
 * branch in `QueueService.submit` for `apiKey` resolution. We use a
 * literal type rather than `string` so the type-checker enforces
 * exhaustiveness when that branch arrives.
 */
export interface SubmitInput {
  /**
   * Caller's project (from `request.authContext.project`). `ProjectSummary`
   * — the auth-derived shape — not the full Drizzle `Project` row. The
   * timestamps and notes on `Project` are repo-layer concerns; post-auth
   * consumers should never see them.
   */
  readonly project: ProjectSummary;
  readonly authSource: AuthSource;
  readonly provider: 'fal';
  readonly model: string;
  /**
   * Pass-through payload for the model. Gateway is transparent
   * (CLAUDE.md §1) — we don't inspect or validate `input`, just
   * forward it to the provider.
   */
  readonly input: Record<string, unknown>;
  /** External abort signal: request scope + shutdown. */
  readonly signal?: AbortSignal;
}

export interface SubmitOutput {
  readonly requestId: RequestId;
  readonly status: 'queued';
  /** Relative URL the client polls for progress (`/v1/queue/status/<id>`). */
  readonly statusUrl: string;
  /** Relative URL the client fetches the final output from. */
  readonly resultUrl: string;
}

export interface GetStatusInput {
  readonly requestId: RequestId;
  readonly project: ProjectSummary;
  readonly signal?: AbortSignal;
}

export interface GetStatusOutput {
  readonly requestId: RequestId;
  readonly status: RequestStatus;
  readonly statusUrl: string;
  readonly resultUrl: string;
}

export interface GetResultInput {
  readonly requestId: RequestId;
  readonly project: ProjectSummary;
  readonly signal?: AbortSignal;
}

export interface GetResultOutput {
  /**
   * Raw provider output, returned to the client byte-for-byte. The
   * gateway is a transparent proxy — we don't normalize images[],
   * timings, etc. across providers.
   */
  readonly output: unknown;
}

/** Bounded set of provider labels we track in metrics. */
export type ProviderLabel = 'fal';

/**
 * Helper: is this status a terminal one (for emit-lock + metric purposes)?
 * Exported so route handlers and the Stage 8 sweeper can share the
 * predicate without duplicating the enum.
 */
export const TERMINAL_STATUSES = ['completed', 'failed', 'timeout'] as const;
export type TerminalRequestStatus = (typeof TERMINAL_STATUSES)[number];

export function isTerminalStatus(status: RequestStatus): status is TerminalRequestStatus {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

// projectIdOf removed in S6 refactor — `ProjectSummary.id` is already
// branded as `ProjectId` (auth services emit branded ids), so consumers
// read `project.id` directly without a helper cast.
