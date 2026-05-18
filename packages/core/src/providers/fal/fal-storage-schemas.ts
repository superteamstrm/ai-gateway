import { z } from 'zod';

/**
 * Schemas for fal.ai storage API responses. Internal — not exported
 * from `@ai-gateway/core`'s public surface. See
 * `docs/fal-api-notes.md` "Storage API" section for the observed
 * shapes these match (verified 2026-05-18).
 *
 * Default `.strip()` behavior gives forward-compat: a new field
 * added by fal is silently dropped, not parsed.
 */

export const FalStorageTokenResponseSchema = z.object({
  token: z.string().min(1),
  /** ISO timestamp from fal. We use this to compute Redis TTL. */
  expires_at: z.string().datetime({ offset: true }),
  /**
   * Observed value: `'Bearer'`. Pinned via literal so any future
   * change in fal's tokenization scheme breaks our Zod parse loud,
   * rather than silently changing the Authorization header we send.
   */
  token_type: z.literal('Bearer'),
  /**
   * The per-token base URL for the upload endpoint. Observed
   * `https://v3b.fal.media`; may vary across regions/accounts.
   * MUST be persisted alongside `token` (atomically) — see
   * §9.4 `CachedStorageToken`.
   */
  base_url: z.string().url(),
});

export type FalStorageTokenResponse = z.infer<typeof FalStorageTokenResponseSchema>;

export const FalStorageUploadResponseSchema = z.object({
  /** Public, content-addressable URL. Returned to the client as `url`. */
  access_url: z.string().url(),
  uploaded: z.literal(true),
});

export type FalStorageUploadResponse = z.infer<typeof FalStorageUploadResponseSchema>;
