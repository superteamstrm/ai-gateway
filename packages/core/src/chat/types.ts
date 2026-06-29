import type { AuthSource, ProjectSummary } from '../auth/types.js';

/**
 * Chat providers the gateway proxies. Closed literal (like the queue
 * `provider`) so the type-checker enforces exhaustiveness when a second
 * vendor (anthropic/openai) is added. MVP: Google Gemini only.
 */
export type ChatProviderLabel = 'google';

/**
 * Caller-facing input to `ChatService.complete`. The route builds this from
 * the validated body + the authenticated context.
 */
export interface ChatCompletionInput {
  /** Caller's project (from `request.authContext.project`). */
  readonly project: ProjectSummary;
  readonly authSource: AuthSource;
  readonly provider: ChatProviderLabel;
  /** Vendor model id, e.g. `gemini-3-flash`. */
  readonly model: string;
  /**
   * Pass-through request body for the vendor. Gateway is transparent
   * (CLAUDE.md §1) — we don't inspect or validate `input`, just forward it.
   */
  readonly input: Record<string, unknown>;
  /** External abort signal: request scope + shutdown. */
  readonly signal?: AbortSignal;
}

export interface ChatCompletionOutput {
  /** Raw vendor response body, returned to the client byte-for-byte. */
  readonly output: unknown;
}
