import { z } from 'zod';

/**
 * Schemas for Pika's media job API. Internal — not part of
 * `@ai-gateway/core`'s public surface. See docs/pika-api-notes.md for
 * the shapes these match and where they were verified.
 *
 * Default Zod behavior is `.strip()` (unknown fields dropped), same
 * forward-compat stance as the fal schemas: Pika adding a field must
 * not break us. The live test uses `.strict()` to detect drift.
 */

/**
 * Lifecycle states, documented as monotonic:
 * `queued` -> `running` -> `completed` | `failed`.
 *
 * Note `running`, where fal says `IN_PROGRESS`. Pika's own docs warn
 * that `queued` is rarely observed because dispatch is usually inline.
 */
export const PikaJobStatus = z.enum(['queued', 'running', 'completed', 'failed']);
export type PikaJobStatus = z.infer<typeof PikaJobStatus>;

/**
 * Pika's stable machine-readable failure taxonomy. Kept as a plain
 * string in the parsed shape (not `z.enum`) on purpose: an unrecognised
 * code must still reach our analytics rather than fail the whole parse
 * and hide the failure behind a schema error. The known values are
 * listed here for the error mapper to branch on.
 */
export const PIKA_ERROR_CODES = [
  'invalid_input',
  'content_moderation',
  'provider_error',
  'provider_timeout',
  'provider_unavailable',
  'rate_limited',
  'insufficient_balance',
  'membership_required',
  'cycle_limit_exceeded',
  'admission_suspended',
  'timed_out',
  'internal',
] as const;

export type PikaErrorCode = (typeof PIKA_ERROR_CODES)[number];

export const PikaJobErrorSchema = z.object({
  code: z.string().min(1),
  message: z.string(),
});

export type PikaJobError = z.infer<typeof PikaJobErrorSchema>;

/**
 * Provider-reported units for one job. Every key optional and sparse —
 * a job carries only the units it actually meters. Pika's own docs warn
 * that usage does NOT always reproduce the charge (pricing can include
 * per-request components no unit reports), so `billing.charge_micro_usd`
 * is authoritative and this is diagnostic only.
 */
export const PikaJobUsageSchema = z.object({
  input_tokens: z.number().optional(),
  image_input_tokens: z.number().optional(),
  cached_input_tokens: z.number().optional(),
  output_tokens: z.number().optional(),
  image_output_tokens: z.number().optional(),
  video_output_tokens: z.number().optional(),
  output_seconds: z.number().optional(),
  video_input_seconds: z.number().optional(),
  megapixel_seconds: z.number().optional(),
});

export type PikaJobUsage = z.infer<typeof PikaJobUsageSchema>;

/**
 * What the job cost us, in micro-USD (1_000_000 = $1).
 *
 * - `settled`   — durable and final. `charge_micro_usd` of 0 is a REAL
 *                 value (a failed job collects nothing; a completed job
 *                 reads 0 when billing was disabled or the quote was $0),
 *                 so 0 must never be treated as "missing".
 * - `pending`   — terminal job, charge not durable yet. Retry ~1s/2s/5s.
 * - `unavailable` — the billing READ failed. Says nothing about the
 *                 charge itself. Retry no sooner than 30s.
 *
 * Populated only on the terminal `GET /v1/media/jobs/{id}`; always null
 * on submit responses, list entries and webhook payloads.
 */
export const PikaJobBillingSchema = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('settled'),
    charge_micro_usd: z.number().int(),
  }),
  z.object({ state: z.literal('pending') }),
  z.object({ state: z.literal('unavailable') }),
]);

export type PikaJobBilling = z.infer<typeof PikaJobBillingSchema>;

/**
 * The one public job envelope: submit responses, status responses AND
 * webhook callbacks all use it. Only `id` and `status` are required.
 *
 * Because submit and poll share this shape, a Pika submit can legitimately
 * come back already `failed` (or even `completed`) — see the provider's
 * error mapping, which dispatches on body shape rather than HTTP status.
 */
export const PikaJobEnvelopeSchema = z.object({
  id: z.string().min(1),
  status: PikaJobStatus,
  model_id: z.string().nullish(),
  runtime_s: z.number().nullish(),
  output: z.unknown().optional(),
  error: PikaJobErrorSchema.nullish(),
  usage: PikaJobUsageSchema.nullish(),
  billing: PikaJobBillingSchema.nullish(),
});

export type PikaJobEnvelope = z.infer<typeof PikaJobEnvelopeSchema>;

/**
 * The pre-creation error body — returned when no durable job exists yet
 * (400 webhook-policy, 409 idempotency reuse, 422 validation, 500
 * billing-plan misconfiguration).
 */
export const PikaPlainErrorSchema = z.object({
  message: z.string(),
});

export type PikaPlainError = z.infer<typeof PikaPlainErrorSchema>;
