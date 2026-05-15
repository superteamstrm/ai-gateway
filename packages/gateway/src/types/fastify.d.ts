import type { AuthenticatedContext } from '@ai-gateway/core';

declare module 'fastify' {
  interface FastifyRequest {
    /**
     * Populated by the auth plugin after the token has been verified.
     * Present on every /v1/* request, absent on public routes.
     */
    authContext: AuthenticatedContext;
  }
}
