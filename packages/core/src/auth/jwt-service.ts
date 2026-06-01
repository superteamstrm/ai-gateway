import { createHash } from 'node:crypto';
import {
  AuthError,
  ForbiddenError,
  ProviderUnavailableError,
  toProjectId,
} from '@ai-gateway/shared';
import { type JWTPayload, type JWTVerifyGetKey, createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import type { RedisClient } from '../cache/client.js';
import { CacheTimeoutError, withTimeout, withTimeoutOrNull } from '../cache/with-timeout.js';
import type { Project } from '../db/schema/projects.js';
import type { Logger } from '../observability/logger.js';
import type { MetricsRecorder } from '../observability/metrics/recorder.js';
import type { ProjectsRepo } from '../repositories/projects-repo.js';
import type { AuthenticatedContext, ProjectSummary } from './types.js';

/**
 * Zod schema for the cached AuthenticatedContext payload. CLAUDE.md
 * §4.3 — Redis is external data; never bypass Zod. On corruption
 * (invalid JSON OR shape mismatch), the JwtService DELs the entry,
 * increments `jwt_cache_corruption_total{type}`, and falls through
 * to a fresh verifyFresh call.
 *
 * Branded IDs (`ProjectId`) are validated as `string` here — at this
 * layer the value already came from a previously-successful
 * verifyFresh call, so the brand was already enforced. Re-coerce on
 * read would just add ceremony.
 */
const JwtCacheEntrySchema = z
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
    source: z.literal('jwt'),
    userId: z.string().min(1).optional(),
    apiKeyId: z.string().optional(),
  })
  .strict();

/**
 * Google's Firebase secure-token JWKS endpoint.
 *
 * ⚠️ MUST be the `/service_accounts/v1/jwk/` URL, NOT the
 * `/robot/v1/metadata/x509/` URL. Google publishes Firebase
 * signing keys in BOTH formats at sibling endpoints:
 *
 *   x509 (PEM certificates):
 *     https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com
 *     → { "<kid>": "-----BEGIN CERTIFICATE-----..." }
 *
 *   JWK (JSON Web Key Set):
 *     https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com
 *     → { "keys": [{ "kid": "...", "n": "...", "e": "..." }] }
 *
 * `jose.createRemoteJWKSet` expects the JWK format. The x509 URL
 * returns a different shape and yields `JWKSInvalid: JSON Web Key
 * Set malformed` on every verification — which surfaces to clients
 * as a generic AUTH_FAILED, hiding the real misconfiguration.
 *
 * This was a Stage 2 bug that escaped unit tests because the test
 * suite uses `createLocalJWKSet` from a generated keypair, never
 * hitting Google. Stage 6 C6 review caught it on the first real
 * Firebase JWT.
 */
const GOOGLE_JWKS_URL = new URL(
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com',
);

/**
 * Distinguishes "we couldn't retrieve / parse Google's JWKS" (our or
 * Google's infrastructure problem) from "this token is genuinely
 * bad" (signature / claims / expiry). The former must surface as a
 * 5xx — returning 401 to a mobile client during a Google JWKS outage
 * would tell every app to log its user out. jose tags JWKS-retrieval
 * failures with an `ERR_JWKS_*` code; a raw network failure fetching
 * the key set arrives as a non-JOSE `TypeError('fetch failed')`.
 *
 * `ERR_JWKS_NO_MATCHING_KEY` is deliberately NOT treated as infra:
 * jose re-fetches once on a kid miss, so a miss that survives the
 * refresh is almost always a forged / stale token → stays 401.
 */
function isJwksInfraError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  if (code === 'ERR_JWKS_TIMEOUT' || code === 'ERR_JWKS_INVALID') {
    return true;
  }
  return err instanceof TypeError && /fetch/i.test(err.message);
}

export interface JwtServiceOptions {
  readonly redis: RedisClient;
  readonly projectsRepo: ProjectsRepo;
  /** Override for tests; defaults to Google's Firebase secure-token JWKS. */
  readonly jwksKey?: JWTVerifyGetKey;
  /** Override for tests so TTL math is deterministic. */
  readonly nowMs?: () => number;
  /**
   * Optional metrics recorder. When provided, Redis op timeouts
   * (Stage 11 C6) emit `jwt_cache_timeout_total{op}`. The service
   * never throws on timeout — read paths fall through to JWT
   * verify, write paths log + continue.
   */
  readonly metrics?: MetricsRecorder;
  readonly logger?: Logger;
  /**
   * Per-call wall-clock timeout for Redis reads. Default 50 ms
   * (TODO #7 budget — fast enough to keep the auth latency under
   * the §6 SLO even when Redis is slow). Stage 12 may tune via env.
   */
  readonly cacheReadTimeoutMs?: number;
  /**
   * Per-call wall-clock timeout for Redis writes. Default 200 ms
   * (TODO #7 budget — Redis SET is more variable under burst, but
   * still under the user-facing latency budget).
   */
  readonly cacheWriteTimeoutMs?: number;
}

const DEFAULT_CACHE_READ_MS = 50;
const DEFAULT_CACHE_WRITE_MS = 200;

/**
 * Verifies Firebase-issued JWTs and caches the resulting AuthenticatedContext
 * in Redis. JWKS itself stays in jose's in-memory cache (see ARCHITECTURE §7.1).
 */
export class JwtService {
  private readonly redis: RedisClient;
  private readonly projectsRepo: ProjectsRepo;
  private readonly jwksKey: JWTVerifyGetKey;
  private readonly now: () => number;
  private readonly metrics: MetricsRecorder | undefined;
  private readonly logger: Logger | undefined;
  private readonly cacheReadMs: number;
  private readonly cacheWriteMs: number;

  constructor(options: JwtServiceOptions) {
    this.redis = options.redis;
    this.projectsRepo = options.projectsRepo;
    this.jwksKey = options.jwksKey ?? createRemoteJWKSet(GOOGLE_JWKS_URL);
    this.now = options.nowMs ?? (() => Date.now());
    this.metrics = options.metrics;
    this.logger = options.logger;
    this.cacheReadMs = options.cacheReadTimeoutMs ?? DEFAULT_CACHE_READ_MS;
    this.cacheWriteMs = options.cacheWriteTimeoutMs ?? DEFAULT_CACHE_WRITE_MS;
  }

  async verify(token: string): Promise<AuthenticatedContext> {
    const cacheKey = `jwt:${this.hashToken(token)}`;

    // Cache read with timeout. Timeout / Redis error → null (cache
    // miss path runs); withTimeoutOrNull collapses timeout into
    // null, generic Redis errors still propagate.
    const cached = await withTimeoutOrNull(this.redis.get(cacheKey), {
      ms: this.cacheReadMs,
      service: 'jwt',
      op: 'get',
      metrics: this.metrics,
      logger: this.logger,
    });
    if (cached !== null) {
      const parsed = this.parseCachedContext(cached);
      if (parsed !== null) {
        return parsed;
      }
      // Corruption recovery: DEL the bad key + fall through to a
      // fresh verifyFresh below. DEL is best-effort (timeout swallowed
      // — TTL covers the eventual cleanup).
      await this.deleteCacheKey(cacheKey);
    }

    const { context, expSec } = await this.verifyFresh(token);
    const ttlSec = Math.max(1, expSec - Math.floor(this.now() / 1000));

    // Cache write best-effort: a slow Redis must NOT block the auth
    // path now that we have the verified context. Wrap, swallow
    // CacheTimeoutError, propagate everything else (a real Redis
    // outage still surfaces as 5xx via the auth plugin).
    try {
      await withTimeout(this.redis.set(cacheKey, JSON.stringify(context), 'EX', ttlSec), {
        ms: this.cacheWriteMs,
        service: 'jwt',
        op: 'set',
        metrics: this.metrics,
        logger: this.logger,
      });
    } catch (err) {
      if (!(err instanceof CacheTimeoutError)) throw err;
      // Timeout already logged + counted by withTimeout. Continue
      // with the freshly-verified context.
    }
    return context;
  }

  private async verifyFresh(
    token: string,
  ): Promise<{ context: AuthenticatedContext; expSec: number }> {
    let payload: JWTPayload;
    try {
      const result = await jwtVerify(token, this.jwksKey, {
        algorithms: ['RS256'],
        clockTolerance: 5,
        currentDate: new Date(this.now()),
      });
      payload = result.payload;
    } catch (err) {
      // A JWKS-retrieval / parse failure is OUR (or Google's) infra
      // problem, not a bad token — surface 5xx so clients retry
      // rather than logging the user out. Genuine token failures
      // (signature, claims, expiry) stay 401.
      if (isJwksInfraError(err)) {
        throw new ProviderUnavailableError('Firebase JWKS unavailable', { cause: err });
      }
      throw new AuthError('Invalid JWT signature or claims', { cause: err });
    }

    const aud = this.requireStringAud(payload);
    const sub = this.requireStringClaim(payload, 'sub');
    const iss = this.requireStringClaim(payload, 'iss');
    const exp = payload.exp;
    if (typeof exp !== 'number') {
      throw new AuthError('JWT missing exp claim');
    }
    // jose does not validate iat by default (only when maxTokenAge is set).
    // CLAUDE.md §7.1 requires iat < now + 5s — guard against future-iat tokens.
    const iat = payload.iat;
    if (typeof iat === 'number' && iat > Math.floor(this.now() / 1000) + 5) {
      throw new AuthError('JWT iat is in the future');
    }

    const expectedIss = `https://securetoken.google.com/${aud}`;
    if (iss !== expectedIss) {
      throw new AuthError(`Unexpected JWT issuer: ${iss}`);
    }

    const project = await this.projectsRepo.findActiveByFirebaseAud(aud);
    if (!project) {
      throw new ForbiddenError(`No active project for Firebase aud=${aud}`);
    }

    return {
      context: {
        project: this.toProjectSummary(project),
        source: 'jwt',
        userId: sub,
      },
      expSec: exp,
    };
  }

  private requireStringAud(payload: JWTPayload): string {
    const aud = payload.aud;
    if (typeof aud !== 'string' || aud.length === 0) {
      throw new AuthError('JWT aud must be a non-empty string');
    }
    return aud;
  }

  private requireStringClaim(payload: JWTPayload, name: 'sub' | 'iss'): string {
    const value = payload[name];
    if (typeof value !== 'string' || value.length === 0) {
      throw new AuthError(`JWT missing claim: ${name}`);
    }
    return value;
  }

  private toProjectSummary(project: Project): ProjectSummary {
    return {
      id: toProjectId(project.id),
      name: project.name,
      firebaseAud: project.firebaseAud,
      status: project.status,
      falApiKey: project.falApiKey,
      rateLimitRpm: project.rateLimitRpm,
    };
  }

  private hashToken(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  /**
   * Parses + Zod-validates the cached AuthenticatedContext payload.
   * Returns null + emits `jwt_cache_corruption_total{type}` on
   * invalid JSON (`type='json_parse'`) or shape mismatch
   * (`type='schema'`). On success, returns the typed context — same
   * shape the route layer expects.
   *
   * Mirrors `parseCachedPriceEntry` in pricing-service.ts. The
   * common "DEL + metric + fallthrough" pattern keeps cache
   * corruption invisible to clients (CLAUDE.md §4.3).
   */
  private parseCachedContext(raw: string): AuthenticatedContext | null {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.metrics?.inc('jwt_cache_corruption_total', { type: 'json_parse' });
      this.logger?.warn({ service: 'jwt' }, 'jwt: cache JSON.parse failed; DELing');
      return null;
    }
    const result = JwtCacheEntrySchema.safeParse(json);
    if (!result.success) {
      this.metrics?.inc('jwt_cache_corruption_total', { type: 'schema' });
      this.logger?.warn(
        { service: 'jwt', issues: result.error.issues },
        'jwt: cache shape mismatch; DELing',
      );
      return null;
    }
    // Re-coerce the project id back to its branded type — the
    // schema validated as `string` for runtime cost reasons.
    const data = result.data;
    return {
      project: { ...data.project, id: toProjectId(data.project.id) },
      source: 'jwt',
      ...(data.userId !== undefined ? { userId: data.userId } : {}),
    };
  }

  private async deleteCacheKey(key: string): Promise<void> {
    try {
      await withTimeout(this.redis.del(key), {
        ms: this.cacheReadMs,
        service: 'jwt',
        op: 'del',
        metrics: this.metrics,
        logger: this.logger,
      });
    } catch (err) {
      if (!(err instanceof CacheTimeoutError)) throw err;
      // Timeout already logged + counted; TTL covers the cleanup.
    }
  }
}
