import type { QueueService } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * Body validator for `POST /v1/queue/submit` per ARCHITECTURE.md §6.2.
 *
 * - `provider`: literal `'fal'` for Stage 5. A second variant lands
 *   when Replicate ships post-MVP — at that point this becomes a
 *   union and the apiKey resolution in QueueService grows a branch.
 * - `model`: any non-empty string. We intentionally don't enforce a
 *   `fal-ai/...` shape: a typo in the prefix surfaces as a 422 from
 *   fal with a real diagnostic, far better than a generic 400 from
 *   us that hides the actual failure.
 * - `input`: opaque object (`z.record`). Gateway is a transparent
 *   proxy (CLAUDE.md §1) — content is forwarded to the provider as-is.
 *   `.passthrough()` is the default for `z.record`, but spelling it
 *   out documents the intent.
 */
const BodySchema = z
  .object({
    provider: z.literal('fal'),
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
