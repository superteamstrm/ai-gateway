import type { QueueService } from '@ai-gateway/core';
import { ValidationError, toRequestId } from '@ai-gateway/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * Params validator for `GET /v1/queue/status/:request_id`.
 *
 * `request_id` is a UUID we minted at submit time; rejecting bad
 * shapes at the route boundary saves the service layer from having
 * to handle nonsense and gives the client a 400 instead of a
 * generic 404. `toRequestId` does the same UUID check via Zod
 * internally, but the schema here puts the failure mode on the
 * route's contract surface where it belongs.
 */
const ParamsSchema = z.object({
  request_id: z.string().uuid('request_id must be a valid UUID'),
});

export interface QueueStatusRouteOptions {
  readonly queueService: QueueService;
}

export async function registerQueueStatusRoute(
  app: FastifyInstance,
  opts: QueueStatusRouteOptions,
): Promise<void> {
  app.get('/queue/status/:request_id', async (request, _reply) => {
    const parsed = ParamsSchema.safeParse(request.params);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const result = await opts.queueService.getStatus({
      requestId: toRequestId(parsed.data.request_id),
      project: request.authContext.project,
      // request.signal NOT forwarded — see TODO #20 and the comment
      // in routes/queue/submit.ts. Fastify v5 fires it prematurely
      // and breaks outbound fetches.
    });
    return {
      request_id: result.requestId,
      status: result.status,
      status_url: result.statusUrl,
      result_url: result.resultUrl,
    };
  });
}
