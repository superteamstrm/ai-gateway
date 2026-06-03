import { z } from 'zod';

/**
 * One row from `GET https://api.fal.ai/v1/models/billing-events` — fal's
 * own per-request billing estimate (TODO #40). `request_id` is the fal
 * request id (= our `requests.external_id`). Nullable usage fields per
 * the fal spec; `cost_estimate_nano_usd` is the billed cost in
 * nano-USD (1 USD = 1e9). `.passthrough()` tolerates fal adding fields.
 */
export const FalBillingEventSchema = z
  .object({
    request_id: z.string(),
    endpoint_id: z.string(),
    timestamp: z.string(),
    output_units: z.number().nullable().optional(),
    unit_price: z.number().nullable().optional(),
    percent_discount: z.number().nullable().optional(),
    cost_estimate_nano_usd: z.number(),
  })
  .passthrough();

export type FalBillingEvent = z.infer<typeof FalBillingEventSchema>;

/** Envelope of the billing-events endpoint (cursor-paginated). */
export const FalBillingEventsResponseSchema = z
  .object({
    billing_events: z.array(FalBillingEventSchema),
    next_cursor: z.string().nullable().optional(),
    has_more: z.boolean().optional(),
  })
  .passthrough();

export type FalBillingEventsResponse = z.infer<typeof FalBillingEventsResponseSchema>;
