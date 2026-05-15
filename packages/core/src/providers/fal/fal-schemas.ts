import { z } from 'zod';

/**
 * Schemas for fal.ai queue API responses. Internal — not exported from
 * @ai-gateway/core's public API. See docs/fal-api-notes.md for the
 * observed shapes these match.
 *
 * Default Zod behavior is `.strip()` (extra fields are silently dropped)
 * which gives forward-compat: fal adding new fields doesn't break us.
 * The C7 live-test variant uses `.strict()` to detect schema drift.
 */

export const FalSubmitResponseSchema = z.object({
  status: z.string(),
  request_id: z.string(),
  response_url: z.string().url(),
  status_url: z.string().url(),
});

export type FalSubmitResponse = z.infer<typeof FalSubmitResponseSchema>;

export const FalStatus = z.enum(['IN_QUEUE', 'IN_PROGRESS', 'COMPLETED', 'FAILED']);
export type FalStatus = z.infer<typeof FalStatus>;

export const FalStatusResponseSchema = z.object({
  status: FalStatus,
  request_id: z.string(),
  metrics: z
    .object({
      inference_time: z.number().optional(),
    })
    .optional(),
});

export type FalStatusResponse = z.infer<typeof FalStatusResponseSchema>;
