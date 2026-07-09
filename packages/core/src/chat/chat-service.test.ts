import {
  type Clock,
  ProviderAuthError,
  ProviderRateLimitError,
  toProjectId,
} from '@ai-gateway/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectSummary } from '../auth/types.js';
import { ChatService } from './chat-service.js';
import type { ChatCompletionInput } from './types.js';

const PROJECT_ID = '11111111-1111-1111-1111-111111111111';
const FIXED_NOW = new Date('2026-06-29T12:00:00.000Z');
const clock: Clock = { now: () => FIXED_NOW };

function makeProject(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    id: toProjectId(PROJECT_ID),
    name: 'Project A',
    firebaseAud: null,
    status: 'active',
    falApiKey: null,
    rateLimitRpm: null,
    ...overrides,
  };
}

function baseInput(overrides: Partial<ChatCompletionInput> = {}): ChatCompletionInput {
  return {
    project: makeProject(),
    authSource: 'api_key',
    provider: 'google',
    model: 'gemini-3-flash',
    input: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    ...overrides,
  };
}

function makeProvider() {
  return { complete: vi.fn() };
}
function makePricing() {
  return { getChatPricing: vi.fn(), calculateChatCost: vi.fn() };
}
function makeStatsBuffer() {
  return { emit: vi.fn(async () => {}) };
}
function makeMetrics() {
  return { inc: vi.fn(), observe: vi.fn() };
}

type ChatServiceCtorOptions = ConstructorParameters<typeof ChatService>[0];

function makeService(parts: {
  provider: ReturnType<typeof makeProvider>;
  pricing: ReturnType<typeof makePricing>;
  statsBuffer?: ReturnType<typeof makeStatsBuffer>;
  metrics?: ReturnType<typeof makeMetrics>;
}): ChatService {
  return new ChatService({
    provider: parts.provider as unknown as ChatServiceCtorOptions['provider'],
    defaultApiKey: 'env-gemini-key',
    clock,
    pricingService: parts.pricing as unknown as ChatServiceCtorOptions['pricingService'],
    statsBuffer: parts.statsBuffer as unknown as ChatServiceCtorOptions['statsBuffer'],
    metrics: parts.metrics as unknown as ChatServiceCtorOptions['metrics'],
  });
}

describe('ChatService.complete', () => {
  let provider: ReturnType<typeof makeProvider>;
  let pricing: ReturnType<typeof makePricing>;
  let statsBuffer: ReturnType<typeof makeStatsBuffer>;
  let metrics: ReturnType<typeof makeMetrics>;

  beforeEach(() => {
    provider = makeProvider();
    pricing = makePricing();
    statsBuffer = makeStatsBuffer();
    metrics = makeMetrics();
  });

  it('happy path: calls vendor with env key, computes cost inline, emits completed event, returns output', async () => {
    provider.complete.mockResolvedValue({
      output: { candidates: [{ content: { parts: [{ text: 'hello' }] } }] },
      usage: { inputTokens: 100, outputTokens: 50 },
    });
    pricing.getChatPricing.mockResolvedValue({ inputRate: {}, outputRate: {} });
    pricing.calculateChatCost.mockReturnValue({
      costUsd: '0.005',
      isUnpriced: false,
      errorReason: null,
    });
    const svc = makeService({ provider, pricing, statsBuffer, metrics });

    const result = await svc.complete(baseInput());

    expect(provider.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        apiKey: 'env-gemini-key',
        model: 'gemini-3-flash',
      }),
    );
    // cost computed from the SAME response's usage (no billing-sync).
    expect(pricing.getChatPricing).toHaveBeenCalledWith('google', 'gemini-3-flash');
    expect(pricing.calculateChatCost).toHaveBeenCalledWith(
      { inputRate: {}, outputRate: {} },
      { inputTokens: 100, outputTokens: 50 },
    );

    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_submitted_total', {
      provider: 'google',
      auth_source: 'api_key',
    });
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'google',
      status: 'completed',
      auth_source: 'api_key',
    });

    expect(statsBuffer.emit).toHaveBeenCalledTimes(1);
    expect(statsBuffer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT_ID,
        provider: 'google',
        model: 'gemini-3-flash',
        endpoint: '/v1/chat/completions',
        status: 'completed',
        httpStatus: 200,
        costUsd: '0.005',
        costUnit: 'token',
        isUnpriced: 0,
        inputTokens: 100,
        outputTokens: 50,
        authSource: 'api_key',
        requestId: '',
        falRequestId: '',
        errorMessage: '',
      }),
    );

    expect(result.output).toEqual({ candidates: [{ content: { parts: [{ text: 'hello' }] } }] });
  });

  it('records unpriced (cost null, is_unpriced 1) when the model has no token rate', async () => {
    provider.complete.mockResolvedValue({
      output: {},
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    pricing.getChatPricing.mockResolvedValue(null);
    pricing.calculateChatCost.mockReturnValue({
      costUsd: null,
      isUnpriced: true,
      errorReason: 'no_price',
    });
    const svc = makeService({ provider, pricing, statsBuffer, metrics });

    await svc.complete(baseInput());

    expect(statsBuffer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed', costUsd: null, costUnit: '', isUnpriced: 1 }),
    );
  });

  it('cost lookup failure → unpriced, but the client still gets the output', async () => {
    provider.complete.mockResolvedValue({
      output: { ok: true },
      usage: { inputTokens: 1, outputTokens: 1 },
    });
    pricing.getChatPricing.mockRejectedValue(new Error('redis down'));
    const svc = makeService({ provider, pricing, statsBuffer, metrics });

    const result = await svc.complete(baseInput());

    expect(result.output).toEqual({ ok: true });
    expect(statsBuffer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'completed', costUsd: null, isUnpriced: 1 }),
    );
  });

  it('vendor failure: emits a failed event with error_code, counts failed, rethrows', async () => {
    provider.complete.mockRejectedValue(new ProviderAuthError('gemini rejected our API key'));
    const svc = makeService({ provider, pricing, statsBuffer, metrics });

    await expect(svc.complete(baseInput())).rejects.toBeInstanceOf(ProviderAuthError);

    // submitted counter fired before the failure.
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_submitted_total', {
      provider: 'google',
      auth_source: 'api_key',
    });
    expect(metrics.inc).toHaveBeenCalledWith('gateway_requests_total', {
      provider: 'google',
      status: 'failed',
      auth_source: 'api_key',
    });
    // reason-labelled chat-failure counter → gateway_chat_failure_any → Telegram.
    // No providerErrorType here → reason falls back to the AppError code.
    expect(metrics.inc).toHaveBeenCalledWith('gateway_chat_failed_total', {
      provider: 'google',
      reason: 'PROVIDER_AUTH_FAILED',
    });
    expect(statsBuffer.emit).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'failed',
        // ProviderAuthError surfaces to the client as 500 (it's an upstream
        // credential failure, not the caller's auth).
        httpStatus: 500,
        errorCode: 'PROVIDER_AUTH_FAILED',
        costUsd: null,
        inputTokens: 0,
        outputTokens: 0,
        errorMessage: '',
      }),
    );
    // No cost work on the failure path.
    expect(pricing.getChatPricing).not.toHaveBeenCalled();
  });

  it('chat-failure metric reason uses the provider error status (e.g. RESOURCE_EXHAUSTED = no balance)', async () => {
    // Gemini quota / no-balance surfaces as a rate-limit error whose
    // providerErrorType carries the Google status enum — that becomes the
    // metric reason (and error_code), so the Telegram alert names the cause.
    provider.complete.mockRejectedValue(
      new ProviderRateLimitError('gemini quota exceeded', {
        providerErrorType: 'RESOURCE_EXHAUSTED',
      }),
    );
    const svc = makeService({ provider, pricing, statsBuffer, metrics });

    await expect(svc.complete(baseInput())).rejects.toBeInstanceOf(ProviderRateLimitError);

    expect(metrics.inc).toHaveBeenCalledWith('gateway_chat_failed_total', {
      provider: 'google',
      reason: 'RESOURCE_EXHAUSTED',
    });
    expect(statsBuffer.emit).toHaveBeenCalledWith(
      expect.objectContaining({ status: 'failed', errorCode: 'RESOURCE_EXHAUSTED' }),
    );
  });

  it('works without a stats buffer (metrics only, no emit, no throw)', async () => {
    provider.complete.mockResolvedValue({ output: {}, usage: { inputTokens: 1, outputTokens: 1 } });
    pricing.getChatPricing.mockResolvedValue(null);
    pricing.calculateChatCost.mockReturnValue({
      costUsd: null,
      isUnpriced: true,
      errorReason: 'no_price',
    });
    const svc = makeService({ provider, pricing, metrics });

    await expect(svc.complete(baseInput())).resolves.toEqual({ output: {} });
  });
});
