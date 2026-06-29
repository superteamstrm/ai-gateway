import type { ApiKeyService, ChatService, JwtService } from '@ai-gateway/core';
import {
  type AuthenticatedContext,
  ProviderAuthError,
  toApiKeyId,
  toProjectId,
} from '@ai-gateway/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildApp } from '../../app.js';

/**
 * Integration tests for `POST /v1/chat/completions`. Auth + chat services
 * are mocked at their public interfaces — no DB / Redis / Gemini. The point
 * is the route boundary: body validation, auth-context plumbing, raw
 * pass-through of the vendor body, and the error envelope. Service logic is
 * unit-tested in core/chat/chat-service.test.ts.
 */

const PROJECT_ID = toProjectId('11111111-1111-1111-1111-111111111111');

const JWT_CONTEXT: AuthenticatedContext = {
  project: {
    id: PROJECT_ID,
    name: 'jwt-project',
    firebaseAud: 'firebase-aud',
    status: 'active',
    falApiKey: null,
    rateLimitRpm: null,
  },
  source: 'jwt',
  userId: 'firebase-user-1',
};

const API_KEY_CONTEXT: AuthenticatedContext = {
  project: {
    id: toProjectId('22222222-2222-2222-2222-222222222222'),
    name: 'api-key-project',
    firebaseAud: null,
    status: 'active',
    falApiKey: null,
    rateLimitRpm: 120,
  },
  source: 'api_key',
  apiKeyId: toApiKeyId('44444444-4444-4444-4444-444444444444'),
};

const VALID_BODY = {
  provider: 'google',
  model: 'gemini-3-flash',
  input: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
};

function makeChatService(): ChatService & { complete: ReturnType<typeof vi.fn> } {
  const stub = { complete: vi.fn() };
  return stub as unknown as ChatService & typeof stub;
}

type JwtMock = Pick<JwtService, 'verify'>;
type ApiKeyMock = Pick<ApiKeyService, 'verify'>;

interface AppHandles {
  app: Awaited<ReturnType<typeof buildApp>>;
  jwt: JwtMock & { verify: ReturnType<typeof vi.fn> };
  apiKey: ApiKeyMock & { verify: ReturnType<typeof vi.fn> };
  chatService: ReturnType<typeof makeChatService>;
}

async function setup(): Promise<AppHandles> {
  const jwt = { verify: vi.fn(async () => JWT_CONTEXT) };
  const apiKey = { verify: vi.fn(async () => API_KEY_CONTEXT) };
  const chatService = makeChatService();
  const app = await buildApp({
    logger: false,
    authServices: { jwtService: jwt, apiKeyService: apiKey },
    chatService,
  });
  return { app, jwt, apiKey, chatService };
}

describe('POST /v1/chat/completions', () => {
  let handles: AppHandles;
  afterEach(async () => {
    await handles.app.close();
  });

  it('happy path: 200, returns vendor output verbatim, service gets auth context', async () => {
    handles = await setup();
    const geminiBody = {
      candidates: [{ content: { parts: [{ text: 'hello' }] } }],
      usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
    };
    handles.chatService.complete.mockResolvedValue({ output: geminiBody });

    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer eyJhbGciOi-fake-jwt' },
      payload: VALID_BODY,
    });

    expect(res.statusCode).toBe(200);
    // Raw pass-through — the client gets Gemini's body unchanged.
    expect(res.json()).toEqual(geminiBody);
    expect(handles.chatService.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        project: JWT_CONTEXT.project,
        authSource: 'jwt',
        provider: 'google',
        model: 'gemini-3-flash',
        input: VALID_BODY.input,
      }),
    );
    // Must NOT forward request.signal (Fastify v5 abort caveat).
    expect(handles.chatService.complete.mock.calls[0]?.[0]).not.toHaveProperty('signal');
  });

  it('API-key path: authSource=api_key, JWT not consulted', async () => {
    handles = await setup();
    handles.chatService.complete.mockResolvedValue({ output: {} });
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer agw_live_abcdefghijklmnopqrstuvwxyz012345' },
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(200);
    expect(handles.apiKey.verify).toHaveBeenCalledTimes(1);
    expect(handles.jwt.verify).not.toHaveBeenCalled();
    expect(handles.chatService.complete).toHaveBeenCalledWith(
      expect.objectContaining({ authSource: 'api_key' }),
    );
  });

  it('401 when Authorization header is missing — service not called', async () => {
    handles = await setup();
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(401);
    expect(handles.chatService.complete).not.toHaveBeenCalled();
  });

  it.each([
    [{ provider: 'openai', model: 'x', input: {} }, 'wrong provider literal'],
    [{ provider: 'google', model: '', input: {} }, 'empty model'],
    [{ provider: 'google', model: 'm' }, 'missing input'],
    [{ provider: 'google', model: 'm', input: {}, extra: 1 }, 'unknown key (strict)'],
  ])('400 VALIDATION for bad body (%s)', async (payload) => {
    handles = await setup();
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer eyJhbGciOi-fake-jwt' },
      payload,
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.code).toBe('VALIDATION');
    expect(handles.chatService.complete).not.toHaveBeenCalled();
  });

  it('propagates a provider error through the AppError envelope', async () => {
    handles = await setup();
    handles.chatService.complete.mockRejectedValue(
      new ProviderAuthError('gemini rejected our API key'),
    );
    const res = await handles.app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer eyJhbGciOi-fake-jwt' },
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(500);
    expect(res.json().error.code).toBe('PROVIDER_AUTH_FAILED');
  });

  it('404 when chat is not enabled (no chatService wired)', async () => {
    const jwt = { verify: vi.fn(async () => JWT_CONTEXT) };
    const apiKey = { verify: vi.fn(async () => API_KEY_CONTEXT) };
    const app = await buildApp({
      logger: false,
      authServices: { jwtService: jwt, apiKeyService: apiKey },
      // no chatService → route not mounted
    });
    handles = { app, jwt, apiKey, chatService: makeChatService() };
    const res = await app.inject({
      method: 'POST',
      url: '/v1/chat/completions',
      headers: { authorization: 'Bearer eyJhbGciOi-fake-jwt' },
      payload: VALID_BODY,
    });
    expect(res.statusCode).toBe(404);
  });
});
