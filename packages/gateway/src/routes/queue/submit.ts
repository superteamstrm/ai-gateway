import { QUEUE_PROVIDER_LABELS, type QueueService } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * Body validator for `POST /v1/queue/submit` per ARCHITECTURE.md §6.2.
 *
 * - `provider`: one of `QUEUE_PROVIDER_LABELS`, imported from core so the
 *   HTTP contract cannot drift from the dispatch table and the metric
 *   label set. Being IN this enum only means the label is known — whether
 *   this deployment actually serves it is the registry's call, and an
 *   unbound provider comes back as a 400 naming the enabled ones.
 * - `model`: any non-empty string. We intentionally don't enforce a
 *   shape here: for fal, a typo in the prefix surfaces as a 422 from fal
 *   with a real diagnostic, far better than a generic 400 from us. For
 *   pika the model must additionally be an allowlisted
 *   `vendor/model/function` id, but that check lives in the provider —
 *   the route stays provider-agnostic.
 * - `input`: opaque object (`z.record`). Gateway is a transparent
 *   proxy (CLAUDE.md §1) — content is forwarded to the provider as-is.
 *   `.passthrough()` is the default for `z.record`, but spelling it
 *   out documents the intent.
 */
const BodySchema = z
  .object({
    provider: z.enum(QUEUE_PROVIDER_LABELS),
    model: z.string().min(1, 'model must be non-empty'),
    input: z.record(z.unknown()),
  })
  .strict();

export interface QueueSubmitRouteOptions {
  readonly queueService: QueueService;
}

export async function registerQueueSubmitRoute(
  app: FastifyInstance,
  opts: QueueSubmitRouteOptions,
): Promise<void> {
  app.post('/queue/submit', async (request, reply) => {
    const parsed = BodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const result = await opts.queueService.submit({
      project: request.authContext.project,
      authSource: request.authContext.source,
      provider: parsed.data.provider,
      model: parsed.data.model,
      input: parsed.data.input,
      // Intentionally NOT forwarding `request.signal`: Fastify v5's
      // request.signal aborts ~40ms after the handler starts (likely
      // tied to request-body-consumed lifecycle, not client-disconnect
      // — verified by repro on Node 20.20 AND Node 22.22). Forwarding
      // it makes every outbound fetch fail with AbortError at ~50ms.
      // The provider's internal AbortSignal.timeout(30_000) still
      // bounds the wall-time. Client-disconnect cancellation is a
      // nice-to-have but currently impossible via request.signal alone.
      // See TODO #20.
    });
    reply.code(202).send({
      request_id: result.requestId,
      status: result.status,
      status_url: result.statusUrl,
      result_url: result.resultUrl,
    });
  });
}
