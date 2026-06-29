import { z } from 'zod';

/**
 * Token usage block from a Gemini `generateContent` response. We parse ONLY
 * this slice — the rest of the body is forwarded to the client untouched
 * (transparent proxy, CLAUDE.md §1). `.passthrough()` so a shape change in
 * the unparsed fields never rejects an otherwise-valid response.
 *
 * Field meaning (per Gemini docs):
 * - `promptTokenCount`     — input tokens (billed at the input rate).
 * - `candidatesTokenCount` — generated output tokens (output rate).
 * - `thoughtsTokenCount`   — thinking/reasoning tokens, billed at the OUTPUT
 *   rate, so we fold them into output. Absent for non-thinking models (and
 *   omitted by some previews — treated as 0).
 *
 * All optional: a 200 response can omit `usageMetadata` (rare). The provider
 * logs a warn and reports 0/0 in that case rather than failing the request.
 */
export const GeminiUsageMetadataSchema = z
  .object({
    promptTokenCount: z.number().int().nonnegative().optional(),
    candidatesTokenCount: z.number().int().nonnegative().optional(),
    thoughtsTokenCount: z.number().int().nonnegative().optional(),
    totalTokenCount: z.number().int().nonnegative().optional(),
  })
  .passthrough();

export type GeminiUsageMetadata = z.infer<typeof GeminiUsageMetadataSchema>;

/** Just enough of the response to find `usageMetadata`; everything else passes through. */
export const GeminiResponseSchema = z
  .object({
    usageMetadata: GeminiUsageMetadataSchema.optional(),
  })
  .passthrough();
