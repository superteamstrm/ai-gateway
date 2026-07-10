import type { ChatService } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * Chat request bodies (full histories + inline base64 images for vision
 * models) routinely exceed the 1 MB default. 20 MB matches Gemini's own
 * inline-request cap AND the /v1/images/upload limit (CLAUDE.md §8.6) —
 * larger media must use the provider's File API, which Gemini would reject
 * inline anyway. Base64 inflates raw bytes ~33%, so a ~15 MB photo already
 * approaches this ceiling.
 */
const CHAT_BODY_LIMIT = 20 * 1024 * 1024;

/**
 * Body validator for `POST /v1/chat/completions`.
 *
 * - `provider`: literal `'google'` (Gemini) for the MVP. Becomes a union
 *   when anthropic/openai land — at which point ChatService grows a dispatch
 *   branch, exactly like the queue `provider` literal.
 * - `model`: any non-empty string (e.g. `gemini-3-flash`). Not shape-checked
 *   — a bad model surfaces as a real 4xx from Gemini, better than a generic
 *   400 from us.
 * - `input`: opaque object forwarded to the vendor verbatim (transparent
 *   proxy, CLAUDE.md §1) — the Gemini `generateContent` request body
 *   (`contents`, `generationConfig`, `systemInstruction`, …).
 */
const BodySchema = z
  .object({
    provider: z.literal('google'),
    model: z.string().min(1, 'model must be non-empty'),
    input: z.record(z.unknown()),
  })
  .strict();

export interface ChatCompletionsRouteOptions {
  readonly chatService: Pick<ChatService, 'complete'>;
}

export async function registerChatCompletionsRoute(
  app: FastifyInstance,
  opts: ChatCompletionsRouteOptions,
): Promise<void> {
  app.post('/chat/completions', { bodyLimit: CHAT_BODY_LIMIT }, async (request, reply) => {
    const parsed = BodySchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ValidationError(parsed.error.issues.map((i) => i.message).join('; '));
    }
    const result = await opts.chatService.complete({
      project: request.authContext.project,
      authSource: request.authContext.source,
      provider: parsed.data.provider,
      model: parsed.data.model,
      input: parsed.data.input,
      // NOT forwarding request.signal — same Fastify v5 caveat as the queue
      // routes (request.signal aborts ~40ms in). The provider's own
      // AbortSignal.timeout bounds the call. See routes/queue/submit.ts.
    });
    // Raw pass-through: the client gets Gemini's response body unchanged
    // (transparent proxy). 200 — synchronous completion, no queue lifecycle.
    reply.code(200).send(result.output);
  });
}
