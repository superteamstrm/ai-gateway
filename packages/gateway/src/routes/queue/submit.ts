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
      // Fastify v5 exposes `request.signal` (an AbortSignal that fires
      // when the client disconnects or the server is shutting down).
      // Forwarding it to the provider means an aborted request actually
      // cancels the in-flight outbound HTTP — no orphan fal calls.
      signal: request.signal,
    });
    reply.code(202).send({
      request_id: result.requestId,
      status: result.status,
      status_url: result.statusUrl,
      result_url: result.resultUrl,
    });
  });
}
