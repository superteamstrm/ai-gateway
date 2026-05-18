import { AppError, RateLimitError } from '@ai-gateway/shared';
import type { FastifyError, FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

const errorPluginImpl: FastifyPluginAsync = async (app) => {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
      // AppError 5xx → log.error + include cause (pino's `cause`
      // serializer in app.ts renders the full nested error for Sentry).
      // AppError 4xx → log.warn, no cause (validation diagnostics are
      // not actionable for ops — keeps alert noise low). See
      // ARCHITECTURE.md §10.5.
      if (error.statusCode >= 500) {
        request.log.error({ err: error, cause: error.cause }, error.message);
      } else {
        request.log.warn({ err: error }, error.message);
      }
      // RateLimitError carries Retry-After info. Pre-set the header
      // before .send() so the standard envelope sits next to the
      // HTTP-level retry signal — clients reading Retry-After
      // (curl --retry, well-behaved SDKs) get a typed hint without
      // having to parse the JSON body.
      if (error instanceof RateLimitError && typeof error.retryAfterSec === 'number') {
        reply.header('Retry-After', String(error.retryAfterSec));
      }
      reply.code(error.statusCode).send({
        error: {
          code: error.code,
          message: error.message,
        },
      });
      return;
    }

    // Fastify validation errors carry an explicit statusCode we should respect.
    if (typeof error.statusCode === 'number' && error.statusCode >= 400 && error.statusCode < 500) {
      request.log.warn({ err: error }, error.message);
      reply.code(error.statusCode).send({
        error: {
          code: error.code ?? 'BAD_REQUEST',
          message: error.message,
        },
      });
      return;
    }

    request.log.error(
      { err: error, cause: (error as { cause?: unknown }).cause },
      'Unhandled error',
    );
    reply.code(500).send({
      error: {
        code: 'INTERNAL_ERROR',
        message: 'Internal server error',
      },
    });
  });
};

/**
 * Maps AppError subclasses (and Fastify's 4xx validation errors) onto a stable
 * JSON envelope: { error: { code, message } }. Wrapped with fastify-plugin so
 * a single registration covers every route, including ones added later.
 *
 * Logging contract (ARCHITECTURE.md §10.5):
 * - Response body: `{ error: { code, message } }` only. Never `cause`,
 *   `stack`, or upstream payload contents.
 * - AppError 5xx → `request.log.error({ err, cause })`.
 * - AppError 4xx → `request.log.warn({ err })` (no cause noise).
 * - Unhandled (non-AppError) → `request.log.error({ err, cause })`, 500
 *   INTERNAL_ERROR envelope (the original message stays in logs only).
 */
export const errorHandlerPlugin = fp(errorPluginImpl, { name: 'error-handler' });
