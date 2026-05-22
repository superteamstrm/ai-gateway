import { createHash, randomBytes } from 'node:crypto';
import { type ApiKeyId, AuthError, toApiKeyId, toProjectId } from '@ai-gateway/shared';
import { z } from 'zod';
import type { RedisClient } from '../cache/client.js';
import { CacheTimeoutError, withTimeout, withTimeoutOrNull } from '../cache/with-timeout.js';
import type { ApiKey } from '../db/schema/api-keys.js';
import type { Project } from '../db/schema/projects.js';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { ApiKeysRepo } from '../repositories/api-keys-repo.js';
import type { AuthenticatedContext, ProjectSummary } from './types.js';

/**
 * Zod schema for cached AuthenticatedContext on the api_key path.
 * Same role as JwtCacheEntrySchema in jwt-service.ts — validates
 * Redis-read JSON before trusting it. On corruption, the service
 * DELs the entry + emits `api_key_cache_corruption_total{type}` +
 * falls through to a fresh DB lookup.
 */
const ApiKeyCacheEntrySchema = z
  .object({
    project: z
      .object({
        id: z.string(),
        name: z.string(),
        firebaseAud: z.string().nullable(),
        status: z.enum(['active', 'disabled']),
        falApiKey: z.string().nullable(),
        rateLimitRpm: z.number().int().nullable(),
      })
      .strict(),
    source: z.literal('api_key'),
    userId: z.string().optional(),
    apiKeyId: z.string().min(1),
  })
  .strict();

export type ApiKeyEnv = 'live' | 'test';

export interface GeneratedApiKey {
  readonly plaintext: string;
  readonly prefix: string;
  readonly hash: string;
}

export interface ApiKeyServiceOptions {
  readonly apiKeysRepo: ApiKeysRepo;
  readonly redis: RedisClient;
  readonly cacheTtlSec?: number;
  /**
   * Stage 11 C6 — optional metrics for Redis op timeouts. When
   * provided, emits `api_key_cache_timeout_total{op}` on per-call
   * timeout. Same fail-open semantics as JwtService.
   */
  readonly metrics?: MetricsRecorder;
  readonly logger?: Logger;
  /** Default 50 ms — TODO #7 read budget. */
  readonly cacheReadTimeoutMs?: number;
  /** Default 200 ms — TODO #7 write budget. */
  readonly cacheWriteTimeoutMs?: number;
}

const DEFAULT_CACHE_READ_MS = 50;
const DEFAULT_CACHE_WRITE_MS = 200;

const KEY_BODY_LENGTH = 32;
const PREFIX_VISIBLE_LENGTH = 14; // "agw_live_abc12" — 9 chars prefix + 5 body chars
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
// Reject byte values that would bias the modulo. 248 = floor(256 / 62) * 62.
const REJECTION_THRESHOLD = 248;

/**
 * Issues and verifies AI Gateway API keys. Keys are stored as SHA-256 hashes
 * with a short visible prefix; the plaintext is shown to the user once at
 * creation and never persisted.
 */
export class ApiKeyService {
  private readonly apiKeysRepo: ApiKeysRepo;
  private readonly redis: RedisClient;
  private readonly cacheTtlSec: number;
  private readonly metrics: MetricsRecorder | undefined;
  private readonly logger: Logger | undefined;
  private readonly cacheReadMs: number;
  private readonly cacheWriteMs: number;

  constructor(options: ApiKeyServiceOptions) {
    this.apiKeysRepo = options.apiKeysRepo;
    this.redis = options.redis;
    this.cacheTtlSec = options.cacheTtlSec ?? 60;
    this.metrics = options.metrics;
    this.logger = options.logger;
    this.cacheReadMs = options.cacheReadTimeoutMs ?? DEFAULT_CACHE_READ_MS;
    this.cacheWriteMs = options.cacheWriteTimeoutMs ?? DEFAULT_CACHE_WRITE_MS;
  }

  /**
   * Mints a new plaintext key without touching the database. Useful for tests
   * and as a building block for createApiKey.
   */
  generateApiKey(env: ApiKeyEnv): GeneratedApiKey {
    const body = generateBase62Token(KEY_BODY_LENGTH);
    const plaintext = `agw_${env}_${body}`;
    return {
      plaintext,
      prefix: plaintext.slice(0, PREFIX_VISIBLE_LENGTH),
      hash: hashKey(plaintext),
    };
  }

  /**
   * Generates a key and inserts the corresponding api_keys row, returning
   * the plaintext to the caller exactly once. The plaintext is never stored
   * — only the SHA-256 hash and the visible prefix end up in Postgres.
   */
  async createApiKey(input: {
    projectId: string;
    label: string;
    env: ApiKeyEnv;
  }): Promise<{ apiKey: ApiKey; plaintext: string }> {
    const generated = this.generateApiKey(input.env);
    const apiKey = await this.apiKeysRepo.insert({
      projectId: input.projectId,
      keyHash: generated.hash,
      keyPrefix: generated.prefix,
      label: input.label,
    });
    return { apiKey, plaintext: generated.plaintext };
  }

  async verify(token: string): Promise<AuthenticatedContext> {
    const hash = hashKey(token);
    const cacheKey = `apikey:${hash}`;

    // Read with timeout (fall-through to DB on timeout / null).
    const cached = await withTimeoutOrNull(this.redis.get(cacheKey), {
      ms: this.cacheReadMs,
      service: 'api_key',
      op: 'get',
      metrics: this.metrics,
      logger: this.logger,
    });
    if (cached !== null) {
      const parsed = this.parseCachedContext(cached);
      if (parsed !== null) {
        return parsed;
      }
      await this.deleteCacheKey(cacheKey);
    }

    const found = await this.apiKeysRepo.findActiveWithProject(hash);
    if (!found) {
      throw new AuthError('Invalid, revoked, or disabled API key');
    }

    const context: AuthenticatedContext = {
      project: toProjectSummary(found.project),
      source: 'api_key',
      apiKeyId: toApiKeyId(found.key.id),
    };
    // Write best-effort — same shape as JwtService.
    try {
      await withTimeout(this.redis.set(cacheKey, JSON.stringify(context), 'EX', this.cacheTtlSec), {
        ms: this.cacheWriteMs,
        service: 'api_key',
        op: 'set',
        metrics: this.metrics,
        logger: this.logger,
      });
    } catch (err) {
      if (!(err instanceof CacheTimeoutError)) throw err;
    }
    return context;
  }

  async markUsed(apiKeyId: ApiKeyId): Promise<void> {
    await this.apiKeysRepo.updateLastUsed(apiKeyId);
  }

  /**
   * Zod-validates cached AuthenticatedContext. Returns null + emits
   * corruption metric on JSON parse failure or shape mismatch. Same
   * pattern as JwtService.parseCachedContext + PricingService's
   * parseCachedPriceEntry. CLAUDE.md §4.3 — Redis is external data.
   */
  private parseCachedContext(raw: string): AuthenticatedContext | null {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.metrics?.inc('api_key_cache_corruption_total', { type: 'json_parse' });
      this.logger?.warn({ service: 'api_key' }, 'api_key: cache JSON.parse failed; DELing');
      return null;
    }
    const result = ApiKeyCacheEntrySchema.safeParse(json);
    if (!result.success) {
      this.metrics?.inc('api_key_cache_corruption_total', { type: 'schema' });
      this.logger?.warn(
        { service: 'api_key', issues: result.error.issues },
        'api_key: cache shape mismatch; DELing',
      );
      return null;
    }
    const data = result.data;
    return {
      project: { ...data.project, id: toProjectId(data.project.id) },
      source: 'api_key',
      apiKeyId: toApiKeyId(data.apiKeyId),
      ...(data.userId !== undefined ? { userId: data.userId } : {}),
    };
  }

  private async deleteCacheKey(key: string): Promise<void> {
    try {
      await withTimeout(this.redis.del(key), {
        ms: this.cacheReadMs,
        service: 'api_key',
        op: 'del',
        metrics: this.metrics,
        logger: this.logger,
      });
    } catch (err) {
      if (!(err instanceof CacheTimeoutError)) throw err;
    }
  }
}

function hashKey(plaintext: string): string {
  return createHash('sha256').update(plaintext).digest('hex');
}

function toProjectSummary(project: Project): ProjectSummary {
  return {
    id: toProjectId(project.id),
    name: project.name,
    firebaseAud: project.firebaseAud,
    status: project.status,
    falApiKey: project.falApiKey,
    rateLimitRpm: project.rateLimitRpm,
  };
}

function generateBase62Token(length: number): string {
  const out: string[] = [];
  while (out.length < length) {
    const buffer = randomBytes(length * 2);
    for (let i = 0; i < buffer.length && out.length < length; i++) {
      const byte = buffer[i];
      if (byte === undefined || byte >= REJECTION_THRESHOLD) {
        continue;
      }
      const char = BASE62[byte % 62];
      if (char) {
        out.push(char);
      }
    }
  }
  return out.join('');
}
