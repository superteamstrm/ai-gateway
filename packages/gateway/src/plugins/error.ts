import { AppError } from '@ai-gateway/shared';
import type { FastifyError, FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

const errorPluginImpl: FastifyPluginAsync = async (app) => {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error instanceof AppError) {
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
      reply.code(error.statusCode).send({
        error: {
          code: error.code ?? 'BAD_REQUEST',
          message: error.message,
        },
      });
      return;
    }

    request.log.error({ err: error }, 'Unhandled error');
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
 */
export const errorHandlerPlugin = fp(errorPluginImpl, { name: 'error-handler' });
