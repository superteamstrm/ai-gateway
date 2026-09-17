import type { UsageService } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * Accepts a calendar date (`2026-09-01`) or a full ISO-8601 instant
 * (`2026-09-01T12:00:00Z`).
 *
 * A bare date is interpreted as UTC midnight. That is spelled out rather
 * than left to `new Date()`: `new Date('2026-09-01')` is UTC, but
 * `new Date('2026-09-01T00:00:00')` is LOCAL, so accepting both forms
 * without normalising would silently shift a window by the server's
 * offset — and the server's offset is not something a billing consumer
 * should have to know.
 */
const DateParam = z
  .string()
  .min(1)
  .transform((raw, ctx) => {
    const isBareDate = /^\d{4}-\d{2}-\d{2}$/.test(raw);
    const parsed = new Date(isBareDate ? `${raw}T00:00:00.000Z` : raw);
    if (Number.isNaN(parsed.getTime())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `not a valid date: ${JSON.stringify(raw)} (use YYYY-MM-DD or a full ISO-8601 instant)`,
      });
      return z.NEVER;
    }
    return parsed;
  });

/**
 * Query contract for `GET /v1/admin/usage`.
 *
 * - `firebase_aud` — OPTIONAL. Present: that one project. Absent: every
 *   project. The "one key, all applications" case is the default rather
 *   than a separate endpoint, because an aggregator that must enumerate
 *   apps before it can ask about them needs a discovery call it does not
 *   have.
 * - `from` / `to` — REQUIRED, half-open `[from, to)` in UTC.
 *
 * `.strict()` so a misspelled parameter is a 400 rather than a silently
 * ignored filter returning a wider window than the caller asked for.
 */
const QuerySchema = z
  .object({
    firebase_aud: z.string().min(1).optional(),
    from: DateParam,
    to: DateParam,
  })
  .strict();

export interface AdminUsageRouteOptions {
  readonly usageService: Pick<UsageService, 'getUsage'>;
}

/**
 * `GET /v1/admin/usage?firebase_aud=…&from=…&to=…`
 *
 * Cross-project usage and spend export, authenticated by the admin
 * credential (`X-Admin-Key`) rather than a tenant API key — see
 * `adminAuthPlugin` for why it is a separate scope and a separate
 * header.
 *
 * ## The two cost figures
 *
 * `cost.total_usd` is `table_priced_usd + provider_reported_usd`. They
 * are complementary, never overlapping: synchronous chat is priced from
 * our CSV table because there is no job to bill afterwards, while fal
 * and Pika report their own charge. Both components stay visible in the
 * response so a consumer can see which mechanism produced which part
 * instead of trusting an opaque total.
 *
 * ## Not rate-limited
 *
 * The tenant rate-limit plugin keys on `authContext.project`, which does
 * not exist on this scope. An admin caller polling this endpoint hurts
 * only ClickHouse, and the 366-day window cap plus the repo's 20s query
 * timeout are the bounds that matter. If this ever faces something less
 * trusted than an internal aggregator, it needs its own limiter — not
 * the per-project one.
 */
export async function registerAdminUsageRoute(
  app: FastifyInstance,
  opts: AdminUsageRouteOptions,
): Promise<void> {
  app.get('/admin/usage', async (request, _reply) => {
    const parsed = QuerySchema.safeParse(request.query);
    if (!parsed.success) {
      throw new ValidationError(
        parsed.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; '),
      );
    }
    const { firebase_aud, from, to } = parsed.data;

    return opts.usageService.getUsage({
      ...(firebase_aud !== undefined ? { firebaseAud: firebase_aud } : {}),
      startDate: from,
      endDate: to,
      // request.signal NOT forwarded — Fastify v5 fires it ~40ms into
      // the handler (TODO #20). The repo applies its own 20s timeout.
    });
  });
}
