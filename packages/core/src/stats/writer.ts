import { ValidationError } from '@ai-gateway/shared';
import type { ClickHouseClient } from '@clickhouse/client';
import type { RedisClient } from '../cache/client.js';
import { type LpopBatcher, createLpopBatcher } from '../cache/lpop-batcher.js';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import { type RequestEvent, RequestEventSchema } from './types.js';

const SAMPLE_LOG_LENGTH = 200;

const DEFAULT_KEY = 'stats:buffer';
const DEFAULT_BATCH_SIZE = 500;
const DEFAULT_TABLE = 'request_events';

/**
 * Internal snake_case shape that matches the ClickHouse `request_events`
 * schema 1-to-1. NOT exported — consumers use the camelCase `RequestEvent`
 * from `types.ts` and never see this representation.
 */
interface ClickHouseRequestEventRow {
  readonly ts: string;
  readonly project_id: string;
  readonly project_name: string;
  readonly provider: string;
  readonly model: string;
  readonly endpoint: string;
  readonly status: string;
  readonly http_status: number;
  readonly latency_ms: number;
  readonly request_bytes: number;
  readonly response_bytes: number;
  readonly num_images_input: number;
  readonly num_images_output: number;
  readonly cost_usd: string | null;
  readonly cost_unit: string;
  readonly is_unpriced: 0 | 1;
  readonly auth_source: 'jwt' | 'api_key';
  readonly fal_request_id: string;
  readonly error_code: string;
  readonly error_message: string;
}

/**
 * Translates the camelCase `RequestEvent` into the snake_case shape that
 * ClickHouse expects via JSONEachRow.
 *
 * Exhaustiveness: every `RequestEvent` field is destructured explicitly,
 * and any remaining fields land in `...rest`. The next line asserts
 * `rest: Record<string, never>`, which fails to typecheck if a future
 * change adds a field to `RequestEvent` without updating this mapper.
 * Combined with the trailing `satisfies ClickHouseRequestEventRow`, the
 * mapper is locked at both ends — neither schema can drift silently.
 */
function toClickHouseRow(event: RequestEvent): ClickHouseRequestEventRow {
  const {
    ts,
    projectId,
    projectName,
    provider,
    model,
    endpoint,
    status,
    httpStatus,
    latencyMs,
    requestBytes,
    responseBytes,
    numImagesInput,
    numImagesOutput,
    costUsd,
    costUnit,
    isUnpriced,
    authSource,
    falRequestId,
    errorCode,
    errorMessage,
    ...rest
  } = event;
  // Exhaustiveness check — see JSDoc above.
  const _exhaustive: Record<string, never> = rest;
  void _exhaustive;

  return {
    ts: toClickHouseTimestamp(ts),
    project_id: projectId,
    project_name: projectName,
    provider,
    model,
    endpoint,
    status,
    http_status: httpStatus,
    latency_ms: latencyMs,
    request_bytes: requestBytes,
    response_bytes: responseBytes,
    num_images_input: numImagesInput ?? 0,
    num_images_output: numImagesOutput ?? 0,
    cost_usd: costUsd ?? null,
    cost_unit: costUnit,
    is_unpriced: isUnpriced,
    auth_source: authSource,
    fal_request_id: falRequestId,
    error_code: errorCode ?? '',
    error_message: errorMessage ?? '',
  } satisfies ClickHouseRequestEventRow;
}

export interface ClickHouseStatsWriterOptions {
  readonly redis: RedisClient;
  readonly clickhouse: ClickHouseClient;
  readonly metrics: MetricsRecorder;
  readonly logger: Logger;
  /** Buffer key in Redis. Defaults to `stats:buffer`. */
  readonly key?: string;
  /** Max events per drain round-trip. Defaults to 500. */
  readonly batchSize?: number;
  /** CH table name. Defaults to `request_events`. */
  readonly table?: string;
}

export interface DrainResult {
  /** Number of events successfully INSERTed into ClickHouse. */
  readonly written: number;
  /** Number of events LPUSHed back to Redis after a CH insert failure. */
  readonly reEnqueued: number;
  /** Number of events lost (CH failed AND re-push failed). */
  readonly lost: number;
}

/**
 * Drains `RequestEvent`s from the Redis `stats:buffer` list and INSERTs them
 * into the ClickHouse `request_events` table.
 *
 * ## Flow per `drainOnce`
 *
 * 1. `lpopBatcher.lpopBatch(key, batchSize)` pops up to `batchSize` JSON
 *    strings off the head.
 * 2. Each string is JSON.parsed into a `RequestEvent`. Malformed events
 *    increment `worker_stats_parse_failed_total` and are dropped — they
 *    can't go back to Redis because they're already garbage.
 * 3. `toClickHouseRow` maps each event to the snake_case CH shape.
 * 4. `clickhouse.insert({ table, values, format: 'JSONEachRow' })`.
 *    - On success: increment `worker_stats_written_total` by N, return.
 *    - On error: increment `worker_stats_repush_total` by N, log a warn,
 *      and attempt `redis.lpush(key, ...originalStrings)` to re-enqueue.
 *      - If LPUSH succeeds: events are back in the buffer; next drain
 *        retries them.
 *      - If LPUSH ALSO fails: increment `worker_stats_data_loss_total` by
 *        N, log an error with `event: 'data_loss', tag: 'data_loss',
 *        sample: true` (Stage 11 Sentry pickup hints).
 *
 * ## FIFO caveat
 *
 * Re-push uses LPUSH, which places events back at the head of the list.
 * New events arrive at the head too, so the re-pushed batch may be
 * interleaved with newer events on the next drain — buffer order is no
 * longer strict insertion order. Tracked in TODO.md.
 *
 * ## `drainLoop(signal)`
 *
 * Stage 8 will use this for the worker job. Calls `drainOnce` on a fixed
 * interval until the AbortSignal aborts. Sleeps with the signal so a clean
 * shutdown can interrupt mid-sleep.
 */
export class ClickHouseStatsWriter {
  private readonly redis: RedisClient;
  private readonly clickhouse: ClickHouseClient;
  private readonly metrics: MetricsRecorder;
  private readonly logger: Logger;
  private readonly batcher: LpopBatcher;
  private readonly key: string;
  private readonly batchSize: number;
  private readonly table: string;

  constructor(options: ClickHouseStatsWriterOptions) {
    if (options.batchSize !== undefined) {
      if (!Number.isSafeInteger(options.batchSize) || options.batchSize < 1) {
        throw new ValidationError(
          `ClickHouseStatsWriter: batchSize must be a positive integer, got ${String(options.batchSize)}`,
        );
      }
    }
    if (options.key !== undefined && options.key.length === 0) {
      throw new ValidationError('ClickHouseStatsWriter: key must be a non-empty string');
    }
    if (options.table !== undefined && options.table.length === 0) {
      throw new ValidationError('ClickHouseStatsWriter: table must be a non-empty string');
    }
    this.redis = options.redis;
    this.clickhouse = options.clickhouse;
    this.metrics = options.metrics;
    this.logger = options.logger;
    this.batcher = createLpopBatcher(options.redis);
    this.key = options.key ?? DEFAULT_KEY;
    this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
    this.table = options.table ?? DEFAULT_TABLE;
  }

  async drainOnce(): Promise<DrainResult> {
    const raw = await this.batcher.lpopBatch(this.key, this.batchSize);
    if (raw.length === 0) {
      return { written: 0, reEnqueued: 0, lost: 0 };
    }

    const parsed: Array<{ raw: string; event: RequestEvent }> = [];
    for (const item of raw) {
      const event = this.parseEvent(item);
      if (event !== null) {
        parsed.push({ raw: item, event });
      }
    }

    if (parsed.length === 0) {
      return { written: 0, reEnqueued: 0, lost: 0 };
    }

    const rows = parsed.map((p) => toClickHouseRow(p.event));

    try {
      await this.clickhouse.insert({
        table: this.table,
        values: rows,
        format: 'JSONEachRow',
      });
      this.metrics.inc('worker_stats_written_total', undefined, parsed.length);
      return { written: parsed.length, reEnqueued: 0, lost: 0 };
    } catch (chError) {
      return this.handleInsertFailure(parsed, chError);
    }
  }

  /**
   * Parses one raw buffer item into a validated `RequestEvent`, or returns
   * `null` if JSON.parse fails or Zod schema rejects. Both failure modes
   * increment `worker_stats_parse_failed_total` (one inc per dropped event)
   * and emit a warn log with a 200-char sample of the offending payload
   * for forensics. Items are unrecoverable garbage — never re-pushed.
   */
  private parseEvent(item: string): RequestEvent | null {
    let json: unknown;
    try {
      json = JSON.parse(item);
    } catch (err) {
      this.metrics.inc('worker_stats_parse_failed_total');
      this.logger.warn(
        {
          source: 'stats_writer',
          err,
          sample: item.slice(0, SAMPLE_LOG_LENGTH),
        },
        'Dropping malformed event from stats:buffer (JSON parse failed)',
      );
      return null;
    }
    const result = RequestEventSchema.safeParse(json);
    if (!result.success) {
      this.metrics.inc('worker_stats_parse_failed_total');
      this.logger.warn(
        {
          source: 'stats_writer',
          err: result.error,
          sample: item.slice(0, SAMPLE_LOG_LENGTH),
        },
        'Dropping malformed event from stats:buffer (schema validation failed)',
      );
      return null;
    }
    return result.data;
  }

  private async handleInsertFailure(
    parsed: Array<{ raw: string; event: RequestEvent }>,
    chError: unknown,
  ): Promise<DrainResult> {
    this.metrics.inc('worker_stats_repush_total', undefined, parsed.length);
    this.logger.warn(
      {
        source: 'stats_writer',
        count: parsed.length,
        err: chError,
      },
      'ClickHouse insert failed; pushing events back to Redis',
    );

    try {
      // LPUSH variadic: ioredis accepts (key, ...values).
      await this.redis.lpush(this.key, ...parsed.map((p) => p.raw));
      return { written: 0, reEnqueued: parsed.length, lost: 0 };
    } catch (redisError) {
      this.metrics.inc('worker_stats_data_loss_total', undefined, parsed.length);
      this.logger.error(
        {
          event: 'data_loss',
          tag: 'data_loss',
          sample: true,
          source: 'stats_writer',
          count: parsed.length,
          err: redisError,
          chErr: chError,
        },
        'Stats writer dropped events: ClickHouse insert AND Redis re-push both failed',
      );
      return { written: 0, reEnqueued: 0, lost: parsed.length };
    }
  }

  /**
   * Long-running drain loop for the worker (Stage 8). Calls `drainOnce` on a
   * fixed interval until the signal is aborted. Errors inside `drainOnce`
   * (which itself never throws) are caught defensively here.
   */
  async drainLoop(opts: { intervalMs: number; signal: AbortSignal }): Promise<void> {
    if (!Number.isSafeInteger(opts.intervalMs) || opts.intervalMs < 1) {
      throw new ValidationError(
        `ClickHouseStatsWriter.drainLoop: intervalMs must be a positive integer, got ${String(opts.intervalMs)}`,
      );
    }
    while (!opts.signal.aborted) {
      try {
        await this.drainOnce();
      } catch (err) {
        this.logger.error(
          { source: 'stats_writer', err },
          'drainOnce threw unexpectedly — continuing loop',
        );
      }
      if (opts.signal.aborted) return;
      await sleep(opts.intervalMs, opts.signal);
    }
  }
}

/**
 * Converts an ISO-8601 UTC timestamp (`2026-05-15T10:00:00.000Z`) into the
 * `YYYY-MM-DD HH:MM:SS.sss` form that ClickHouse `DateTime64(3)` parses
 * natively via JSONEachRow. CH does not accept the ISO `T` separator nor
 * the `Z` suffix without `parseDateTime64BestEffort`; we control the input
 * shape so the explicit conversion is cheaper than relying on best-effort
 * parsing.
 */
function toClickHouseTimestamp(iso: string): string {
  return iso.replace('T', ' ').replace(/Z$/, '');
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms).unref();
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
