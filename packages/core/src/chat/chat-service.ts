import { AppError, type Clock } from '@ai-gateway/shared';
import type { Logger } from '../observability/logger.js';
import { noopMetricsRecorder } from '../observability/metrics/noop.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { PricingService } from '../pricing/pricing-service.js';
import type { ChatProvider } from '../providers/types.js';
import type { RequestEventEmitter } from '../queue/terminal-metrics.js';
import type { RequestEvent } from '../stats/types.js';
import type { ChatCompletionInput, ChatCompletionOutput } from './types.js';

const ENDPOINT = '/v1/chat/completions';

export interface ChatServiceOptions {
  readonly provider: ChatProvider;
  /**
   * Default vendor API key from env (e.g. `config.GEMINI_API_KEY`). The route
   * layer guarantees it's present before a chat request reaches here.
   */
  readonly defaultApiKey: string;
  readonly clock: Clock;
  /** Two-rate token pricing. Required — cost accounting is the point. */
  readonly pricingService: Pick<PricingService, 'getChatPricing' | 'calculateChatCost'>;
  /**
   * Per-request analytics → ClickHouse `request_events`. Optional so unit
   * tests that only assert routing/metrics can omit it; production wires it.
   */
  readonly statsBuffer?: RequestEventEmitter;
  readonly metrics?: MetricsRecorder;
  readonly logger?: Logger;
}

/**
 * Orchestrates a synchronous LLM chat completion: resolve key → call the
 * vendor → compute the two-rate token cost INLINE from the response usage →
 * emit a per-project `RequestEvent` (analytics + spend) → return the raw
 * output. No queue lifecycle, no `requests` row — chat is stateless.
 *
 * Cost timing differs from queue: fal cost is estimated/reconciled after the
 * fact, but a chat response carries its own token usage, so the cost is EXACT
 * and computed in this one call (no billing-sync needed).
 */
export class ChatService {
  private readonly provider: ChatProvider;
  private readonly defaultApiKey: string;
  private readonly clock: Clock;
  private readonly pricingService: Pick<PricingService, 'getChatPricing' | 'calculateChatCost'>;
  private readonly statsBuffer: RequestEventEmitter | undefined;
  private readonly metrics: MetricsRecorder;
  private readonly logger: Logger | undefined;

  constructor(options: ChatServiceOptions) {
    this.provider = options.provider;
    this.defaultApiKey = options.defaultApiKey;
    this.clock = options.clock;
    this.pricingService = options.pricingService;
    this.statsBuffer = options.statsBuffer;
    this.metrics = options.metrics ?? noopMetricsRecorder;
    this.logger = options.logger;
  }

  async complete(input: ChatCompletionInput): Promise<ChatCompletionOutput> {
    const apiKey = this.resolveApiKey(input.project);
    const start = this.clock.now().getTime();

    // Submission-side counter so submitted >= completed stays coherent with
    // the queue path (chat submits + completes in one call).
    this.metrics.inc('gateway_requests_submitted_total', {
      provider: input.provider,
      auth_source: input.authSource,
    });

    let result: Awaited<ReturnType<ChatProvider['complete']>>;
    try {
      result = await this.provider.complete({
        apiKey,
        model: input.model,
        input: input.input,
        signal: input.signal,
      });
    } catch (err) {
      const reason = err instanceof AppError ? (err.providerErrorType ?? err.code) : 'UNKNOWN';
      const httpStatus = err instanceof AppError ? err.statusCode : 500;
      const latencyMs = this.elapsedMs(start);
      this.emitTerminalMetrics('failed', input, latencyMs);
      // reason-labelled failure counter (parallel to fal's
      // gateway_submit_failed_total) → gateway_chat_failure_any → Telegram.
      // reason = Gemini error.status (RESOURCE_EXHAUSTED = no balance, …) when
      // present, else the AppError code.
      this.metrics.inc('gateway_chat_failed_total', { provider: input.provider, reason });
      await this.emitEvent({
        input,
        status: 'failed',
        httpStatus,
        latencyMs,
        costUsd: null,
        costUnit: '',
        isUnpriced: 0,
        inputTokens: 0,
        outputTokens: 0,
        errorCode: reason,
      });
      throw err;
    }

    const latencyMs = this.elapsedMs(start);
    // Inline two-rate cost from the response usage. Best-effort: a pricing
    // failure must NOT deny the client their (already-generated) result.
    const cost = await this.computeCost(input, result.usage);

    this.emitTerminalMetrics('completed', input, latencyMs);
    await this.emitEvent({
      input,
      status: 'completed',
      httpStatus: 200,
      latencyMs,
      costUsd: cost.costUsd,
      costUnit: cost.isUnpriced ? '' : 'token',
      isUnpriced: cost.isUnpriced ? 1 : 0,
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      errorCode: '',
    });

    return { output: result.output };
  }

  /**
   * MVP: env default only. Hook for a future per-project key override
   * (mirror of `QueueService.resolveApiKey` once `projects` carries a
   * `gemini_api_key` column).
   */
  protected resolveApiKey(_project: ChatCompletionInput['project']): string {
    return this.defaultApiKey;
  }

  private elapsedMs(startMs: number): number {
    return Math.max(0, this.clock.now().getTime() - startMs);
  }

  private emitTerminalMetrics(
    status: 'completed' | 'failed',
    input: ChatCompletionInput,
    latencyMs: number,
  ): void {
    this.metrics.inc('gateway_requests_total', {
      provider: input.provider,
      status,
      auth_source: input.authSource,
    });
    this.metrics.observe('gateway_request_duration_seconds', latencyMs / 1000, {
      provider: input.provider,
      status,
    });
  }

  private async computeCost(
    input: ChatCompletionInput,
    usage: { readonly inputTokens: number; readonly outputTokens: number },
  ): Promise<{ costUsd: string | null; isUnpriced: boolean }> {
    try {
      const pricing = await this.pricingService.getChatPricing(input.provider, input.model);
      const cost = this.pricingService.calculateChatCost(pricing, usage);
      return { costUsd: cost.costUsd, isUnpriced: cost.isUnpriced };
    } catch (err) {
      // Pricing lookup failed (e.g. Redis/DB hiccup). Record the request as
      // unpriced rather than dropping it or failing the client.
      this.logger?.error(
        {
          event: 'chat_cost_failed',
          provider: input.provider,
          model: input.model,
          err,
          cause: err,
        },
        'chat: cost computation failed — recording request as unpriced',
      );
      return { costUsd: null, isUnpriced: true };
    }
  }

  /**
   * Pushes a `RequestEvent` to the stats buffer (→ ClickHouse). Best-effort:
   * `emit` never throws (Redis LPUSH, self-metering). `errorMessage` stays
   * EMPTY — vendor messages can echo the prompt (CLAUDE.md §6.3).
   */
  private async emitEvent(args: {
    input: ChatCompletionInput;
    status: 'completed' | 'failed';
    httpStatus: number;
    latencyMs: number;
    costUsd: string | null;
    costUnit: string;
    isUnpriced: 0 | 1;
    inputTokens: number;
    outputTokens: number;
    errorCode: string;
  }): Promise<void> {
    if (!this.statsBuffer) return;
    const event: RequestEvent = {
      ts: this.clock.now().toISOString(),
      projectId: args.input.project.id,
      projectName: args.input.project.name,
      provider: args.input.provider,
      model: args.input.model,
      endpoint: ENDPOINT,
      status: args.status,
      httpStatus: args.httpStatus,
      latencyMs: args.latencyMs,
      requestBytes: 0,
      responseBytes: 0,
      numImagesInput: 0,
      numImagesOutput: 0,
      inputTokens: args.inputTokens,
      outputTokens: args.outputTokens,
      costUsd: args.costUsd,
      costUnit: args.costUnit,
      isUnpriced: args.isUnpriced,
      authSource: args.input.authSource,
      requestId: '',
      falRequestId: '',
      errorCode: args.errorCode,
      errorMessage: '',
    };
    await this.statsBuffer.emit(event);
  }
}
