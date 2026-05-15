import type { ApiKeyService, JwtService } from '@ai-gateway/core';
import { AuthError } from '@ai-gateway/shared';
import type { FastifyPluginAsync } from 'fastify';
import fp from 'fastify-plugin';

export interface AuthPluginOptions {
  readonly jwtService: Pick<JwtService, 'verify'>;
  readonly apiKeyService: Pick<ApiKeyService, 'verify'>;
}

const BEARER_PREFIX = 'bearer ';
const API_KEY_PREFIXES = ['agw_live_', 'agw_test_'] as const;

const authPluginImpl: FastifyPluginAsync<AuthPluginOptions> = async (app, opts) => {
  const { jwtService, apiKeyService } = opts;

  app.addHook('onRequest', async (request) => {
    const header = request.headers.authorization;
    if (!header || !header.toLowerCase().startsWith(BEARER_PREFIX)) {
      throw new AuthError('Missing or malformed Authorization header');
    }
    const token = header.slice(BEARER_PREFIX.length).trim();
    if (!token) {
      throw new AuthError('Authorization header is missing the bearer token');
    }

    const isApiKey = API_KEY_PREFIXES.some((p) => token.startsWith(p));
    const context = isApiKey ? await apiKeyService.verify(token) : await jwtService.verify(token);
    request.authContext = context;
  });
};

/**
 * Auth plugin wrapped with fastify-plugin so the onRequest hook lifts to the
 * scope it's registered in (instead of staying inside its own encapsulation
 * context, where sibling routes wouldn't see it). Routes registered after
 * authPlugin in the same scope get the hook automatically.
 *
 * Production wiring: register inside an async wrapper with prefix '/v1' so
 * /health stays public. See ARCHITECTURE.md §7.5.
 */
export const authPlugin = fp(authPluginImpl, { name: 'auth' });
