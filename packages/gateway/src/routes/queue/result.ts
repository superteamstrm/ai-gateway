import type { QueueService } from '@ai-gateway/core';
import { ValidationError, toRequestId } from '@ai-gateway/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * Params validator for `GET /v1/queue/result/:request_id`. Same
 * UUID-shape check as the status route.
 */
const ParamsSchema = z.object({
  request_id: z.string().uuid('request_id must be a valid UUID'),
});

export interface QueueResultRouteOptions {
  readonly queueService: QueueService;
}

export async function registerQueueResultRoute(
  app: FastifyInstance,
  opts: QueueResultRouteOptions,
): Promise<void> {
  app.get('/queue/result/:request_id', async (request, _reply) => {
    const parsed = ParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const result = await opts.queueService.getResult({
      requestId: toRequestId(parsed.data.request_id),
      project: request.authContext.project,
      // request.signal NOT forwarded — see TODO #20 and the comment
      // in routes/queue/submit.ts.
    });
    // Raw pass-through (ARCHITECTURE.md §6.4): every byte fal returned
    // for the completed job lands in the client's response unchanged.
    // Distinct from submit/status DTOs — those are gateway-shaped;
    // this is provider-shaped.
    return result.output;
  });
}
