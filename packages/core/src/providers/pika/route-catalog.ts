import { ProviderError, ValidationError } from '@ai-gateway/shared';
import { z } from 'zod';

/**
 * Pure helpers behind `pnpm sync:pika-routes` — parsing Pika's public
 * catalog into the generated route allowlist. Lives in core (not in
 * `scripts/`) so it is unit-testable without spawning a CLI or touching
 * the network, per CLAUDE.md §3.2 (scripts stay thin).
 *
 * See `pika-routes.ts` (generated) for what this produces and WHY the
 * allowlist exists at all.
 */

const CatalogEntrySchema = z.object({
  api_id: z.string().min(1),
  vendor: z.string().min(1),
  function: z.string().min(1).nullable(),
  category: z.string().min(1),
  call: z
    .object({
      method: z.string().min(1),
      path: z.string().min(1),
    })
    .optional(),
});

const CatalogResponseSchema = z.object({
  apis: z.array(CatalogEntrySchema),
});

/** `vendor/model/function` — three non-empty, URL-safe segments. */
const API_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9-]*$/;

/**
 * First-segment values that are NOT vendors. `/v1/media/jobs/{job_id}`
 * and `/v1/media/uploads` share the `/v1/media` prefix with the 117
 * submit routes, so a catalog row (or a hand edit) claiming one of these
 * as a vendor must be rejected rather than turned into an allowlist entry.
 */
const RESERVED_FIRST_SEGMENTS: ReadonlySet<string> = new Set(['jobs', 'uploads']);

export interface PikaCatalogRoute {
  readonly apiId: string;
  readonly vendor: string;
  readonly fn: string;
  readonly category: string;
}

/**
 * Filters Pika's catalog down to the invocable media-submit routes.
 *
 * Excluded: LLM rows (`function: null`, no `call`) — they are priced in
 * the catalog but are not addressable under `/v1/media`. Non-POST rows.
 *
 * Throws `ValidationError` when a row that IS invocable looks wrong
 * (malformed api_id, reserved first segment, api_id/call.path mismatch).
 * A silent skip there would quietly shrink the allowlist and turn a
 * catalog change into a confusing 400 for clients — CLAUDE.md §5.2
 * forbids the quiet fallback.
 */
export function extractPikaRoutes(catalog: unknown): PikaCatalogRoute[] {
  const parsed = CatalogResponseSchema.safeParse(catalog);
  if (!parsed.success) {
    throw new ProviderError('pika catalog response did not match schema', {
      cause: parsed.error,
    });
  }

  const routes: PikaCatalogRoute[] = [];
  const seen = new Set<string>();
  for (const entry of parsed.data.apis) {
    if (!entry.call || entry.function === null) continue;
    if (entry.call.method.toUpperCase() !== 'POST') continue;

    const apiId = entry.api_id;
    if (!API_ID_PATTERN.test(apiId)) {
      throw new ValidationError(
        `pika catalog: api_id ${JSON.stringify(apiId)} is not a vendor/model/function triple`,
      );
    }
    const firstSegment = apiId.slice(0, apiId.indexOf('/'));
    if (RESERVED_FIRST_SEGMENTS.has(firstSegment)) {
      throw new ValidationError(
        `pika catalog: api_id ${JSON.stringify(apiId)} collides with a reserved /v1/media segment`,
      );
    }
    if (entry.call.path !== `/v1/media/${apiId}`) {
      throw new ValidationError(
        `pika catalog: api_id ${JSON.stringify(apiId)} disagrees with call.path ${JSON.stringify(
          entry.call.path,
        )}`,
      );
    }
    if (seen.has(apiId)) continue;
    seen.add(apiId);
    routes.push({
      apiId,
      vendor: entry.vendor,
      fn: entry.function,
      category: entry.category,
    });
  }

  routes.sort((a, b) => (a.apiId < b.apiId ? -1 : a.apiId > b.apiId ? 1 : 0));
  return routes;
}

/**
 * Renders the generated `pika-routes.ts` module. Deterministic: the same
 * catalog always produces byte-identical output, which is what makes
 * `pnpm sync:pika-routes --check` usable as a CI staleness gate.
 */
export function renderPikaRoutesModule(
  routes: readonly PikaCatalogRoute[],
  sourceUrl: string,
): string {
  const byCategory = new Map<string, number>();
  for (const route of routes) {
    byCategory.set(route.category, (byCategory.get(route.category) ?? 0) + 1);
  }
  const categorySummary = [...byCategory.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : 1))
    .map(([category, count]) => `${category}=${count}`)
    .join(', ');
  const entries = routes.map((route) => `  '${route.apiId}',`).join('\n');

  return `// GENERATED FILE — DO NOT EDIT BY HAND.
// Regenerate with: pnpm sync:pika-routes
// Source: ${sourceUrl}/catalog/apis (public, unauthenticated)
//
// ${routes.length} invocable media routes (${categorySummary}).
// LLM catalog rows are excluded — they carry \`function: null\` and no
// \`call\`, so they are not addressable under /v1/media.

/**
 * Every \`vendor/model/function\` triple the gateway will forward to Pika.
 *
 * A SECURITY control, not a convenience. A client-supplied \`model\`
 * becomes path segments of our outbound URL, and \`/v1/media/jobs/{id}\`
 * and \`/v1/media/uploads\` sit under the same \`/v1/media\` prefix as the
 * submit routes — so a format-only regex would admit
 * \`jobs/<uuid>/content\`. Membership here is checked before a URL is built.
 */
export const PIKA_ROUTES: ReadonlySet<string> = new Set([
${entries}
]);

/** True when \`apiId\` is a forwardable Pika submit route. */
export function isKnownPikaRoute(apiId: string): boolean {
  return PIKA_ROUTES.has(apiId);
}
`;
}
