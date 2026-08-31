import { readFileSync } from 'node:fs';
import { ProviderError, ValidationError } from '@ai-gateway/shared';
import { describe, expect, it } from 'vitest';
import {
  type PikaCatalogRoute,
  extractPikaRoutes,
  renderPikaRoutesModule,
} from './route-catalog.js';

/**
 * Unit tests for the `pnpm sync:pika-routes` helpers. Pure functions —
 * no network, no CLI; catalog fixtures are built inline.
 *
 * Two things are load-bearing here and get the most attention:
 *
 * 1. `extractPikaRoutes` THROWS on a row that is invocable but looks
 *    wrong, instead of skipping it. A silent skip would quietly shrink
 *    a SECURITY allowlist and turn a catalog change into a mystery 400
 *    for clients (CLAUDE.md §5.2 — no quiet fallbacks).
 * 2. `renderPikaRoutesModule` is byte-deterministic, which is the only
 *    reason `--check` works as a CI staleness gate.
 */

interface CatalogEntryFixture {
  readonly api_id: string;
  readonly vendor: string;
  readonly function: string | null;
  readonly category: string;
  readonly call?: { readonly method: string; readonly path: string };
}

/** A normal invocable media row: POST, three-segment id, matching path. */
function mediaRow(
  apiId: string,
  category: string,
  overrides: Partial<CatalogEntryFixture> = {},
): CatalogEntryFixture {
  const segments = apiId.split('/');
  return {
    api_id: apiId,
    vendor: segments[0] ?? '',
    function: segments[2] ?? '',
    category,
    call: { method: 'POST', path: `/v1/media/${apiId}` },
    ...overrides,
  };
}

/**
 * An LLM catalog row as Pika actually ships it: priced in the catalog,
 * `function: null`, no `call` block. Pika's catalog carries 20 of these
 * (anthropic/*, deepseek/*, ...) and none may enter the allowlist.
 */
function llmRow(apiId: string): CatalogEntryFixture {
  return {
    api_id: apiId,
    vendor: apiId.split('/')[0] ?? '',
    function: null,
    category: 'llm',
  };
}

function apiIdsOf(routes: readonly PikaCatalogRoute[]): string[] {
  return routes.map((route) => route.apiId);
}

describe('extractPikaRoutes — happy path', () => {
  it('maps an invocable POST row to a route', () => {
    const routes = extractPikaRoutes({ apis: [mediaRow('acme/model-a/text-to-video', 'video')] });

    expect(routes).toEqual([
      {
        apiId: 'acme/model-a/text-to-video',
        vendor: 'acme',
        fn: 'text-to-video',
        category: 'video',
      },
    ]);
  });

  it('takes vendor/fn/category from the row, not from the api_id string', () => {
    // The catalog is authoritative for the metadata columns; only the
    // api_id is re-derived into a URL, so only it is pattern-checked.
    const routes = extractPikaRoutes({
      apis: [
        mediaRow('x-ai/grok-imagine-video/text-to-video', 'video', {
          vendor: 'X.AI Inc',
          function: 'text_to_video',
        }),
      ],
    });

    expect(routes[0]).toEqual({
      apiId: 'x-ai/grok-imagine-video/text-to-video',
      vendor: 'X.AI Inc',
      fn: 'text_to_video',
      category: 'video',
    });
  });

  it('keeps several vendors in one pass', () => {
    const routes = extractPikaRoutes({
      apis: [
        mediaRow('acme/model-a/text-to-video', 'video'),
        mediaRow('beta/model-b/text-to-image', 'image'),
        mediaRow('gamma/model-c/text-to-speech', 'audio'),
      ],
    });

    expect(apiIdsOf(routes)).toEqual([
      'acme/model-a/text-to-video',
      'beta/model-b/text-to-image',
      'gamma/model-c/text-to-speech',
    ]);
  });

  it('returns an empty list for a catalog with no invocable rows', () => {
    expect(extractPikaRoutes({ apis: [] })).toEqual([]);
    expect(extractPikaRoutes({ apis: [llmRow('anthropic/claude-sonnet-4.5')] })).toEqual([]);
  });

  it('ignores unknown extra fields on a row', () => {
    const routes = extractPikaRoutes({
      apis: [{ ...mediaRow('acme/model-a/text-to-video', 'video'), price_micro_usd: 4200 }],
    });

    expect(apiIdsOf(routes)).toEqual(['acme/model-a/text-to-video']);
  });
});

describe('extractPikaRoutes — rows that are skipped', () => {
  it('skips LLM rows (function: null and no call) — they never reach the allowlist', () => {
    const routes = extractPikaRoutes({
      apis: [
        llmRow('anthropic/claude-sonnet-4.5'),
        llmRow('deepseek/deepseek-v3'),
        llmRow('openai/gpt-5'),
        mediaRow('acme/model-a/text-to-video', 'video'),
      ],
    });

    expect(apiIdsOf(routes)).toEqual(['acme/model-a/text-to-video']);
  });

  it('skips a row with function: null even when it does carry a call block', () => {
    const routes = extractPikaRoutes({
      apis: [
        {
          api_id: 'anthropic/claude-sonnet-4.5',
          vendor: 'anthropic',
          function: null,
          category: 'llm',
          call: { method: 'POST', path: '/v1/media/anthropic/claude-sonnet-4.5' },
        },
      ],
    });

    expect(routes).toEqual([]);
  });

  it('skips a row that has a function but no call block', () => {
    const routes = extractPikaRoutes({
      apis: [mediaRow('acme/model-a/text-to-video', 'video', { call: undefined })],
    });

    expect(routes).toEqual([]);
  });

  it.each(['GET', 'DELETE', 'PUT', 'PATCH'])('skips non-POST rows (method %s)', (method) => {
    const routes = extractPikaRoutes({
      apis: [
        mediaRow('acme/model-a/text-to-video', 'video', {
          call: { method, path: '/v1/media/acme/model-a/text-to-video' },
        }),
      ],
    });

    expect(routes).toEqual([]);
  });

  it('accepts a lowercase POST spelling — the method check is case-insensitive', () => {
    const routes = extractPikaRoutes({
      apis: [
        mediaRow('acme/model-a/text-to-video', 'video', {
          call: { method: 'post', path: '/v1/media/acme/model-a/text-to-video' },
        }),
      ],
    });

    expect(apiIdsOf(routes)).toEqual(['acme/model-a/text-to-video']);
  });

  it('does not validate the api_id of a row it skips', () => {
    // An LLM row's api_id is a two-segment `vendor/model` — that must
    // not be mistaken for a malformed media row.
    expect(() =>
      extractPikaRoutes({ apis: [llmRow('anthropic/claude-sonnet-4.5')] }),
    ).not.toThrow();
  });
});

describe('extractPikaRoutes — invocable rows that look wrong throw ValidationError', () => {
  it.each([
    ['two segments', 'acme/model-a'],
    ['one segment', 'acme'],
    ['four segments', 'acme/model-a/text-to-video/extra'],
    ['empty middle segment', 'acme//text-to-video'],
    ['uppercase', 'Acme/Model-A/Text-To-Video'],
    ['leading slash', '/acme/model-a/text-to-video'],
    ['trailing slash', 'acme/model-a/text-to-video/'],
    ['path traversal', 'acme/../../text-to-video'],
    ['segment starting with a dash', 'acme/-model-a/text-to-video'],
  ])('throws on a malformed api_id (%s)', (_label, apiId) => {
    const catalog = {
      apis: [
        {
          api_id: apiId,
          vendor: 'acme',
          function: 'text-to-video',
          category: 'video',
          call: { method: 'POST', path: `/v1/media/${apiId}` },
        },
      ],
    };

    expect(() => extractPikaRoutes(catalog)).toThrow(ValidationError);
    expect(() => extractPikaRoutes(catalog)).toThrow(/vendor\/model\/function triple/);
  });

  it.each(['jobs/0d5f1a2b-1111-2222-3333-444455556666/content', 'uploads/session-1/part'])(
    'throws on a reserved /v1/media first segment (%s)',
    (apiId) => {
      const catalog = { apis: [mediaRow(apiId, 'video')] };

      expect(() => extractPikaRoutes(catalog)).toThrow(ValidationError);
      expect(() => extractPikaRoutes(catalog)).toThrow(/reserved \/v1\/media segment/);
    },
  );

  it('throws when api_id disagrees with call.path', () => {
    const catalog = {
      apis: [
        mediaRow('acme/model-a/text-to-video', 'video', {
          call: { method: 'POST', path: '/v1/media/other/model-b/text-to-video' },
        }),
      ],
    };

    expect(() => extractPikaRoutes(catalog)).toThrow(ValidationError);
    expect(() => extractPikaRoutes(catalog)).toThrow(/disagrees with call.path/);
  });

  it('throws when call.path drops the /v1/media prefix entirely', () => {
    const catalog = {
      apis: [
        mediaRow('acme/model-a/text-to-video', 'video', {
          call: { method: 'POST', path: '/acme/model-a/text-to-video' },
        }),
      ],
    };

    expect(() => extractPikaRoutes(catalog)).toThrow(ValidationError);
  });

  it('surfaces a 400, not a 5xx — the bad row is data we refuse, not an outage', () => {
    let caught: unknown;
    try {
      extractPikaRoutes({ apis: [mediaRow('jobs/abc-123/content', 'video')] });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ValidationError);
    expect((caught as ValidationError).statusCode).toBe(400);
    expect((caught as ValidationError).code).toBe('VALIDATION');
  });

  it('names the offending api_id in the message', () => {
    expect(() =>
      extractPikaRoutes({
        apis: [mediaRow('acme/model-a', 'video', { function: 'text-to-video' })],
      }),
    ).toThrow(/"acme\/model-a"/);
  });

  it('rejects the whole catalog — a good row before the bad one does not survive', () => {
    expect(() =>
      extractPikaRoutes({
        apis: [
          mediaRow('acme/model-a/text-to-video', 'video'),
          mediaRow('acme/model-b', 'video', { function: 'text-to-video' }),
        ],
      }),
    ).toThrow(ValidationError);
  });
});

describe('extractPikaRoutes — dedup and ordering', () => {
  it('dedups repeated api_ids, keeping the first occurrence', () => {
    const routes = extractPikaRoutes({
      apis: [
        mediaRow('acme/model-a/text-to-video', 'video', { vendor: 'first' }),
        mediaRow('acme/model-a/text-to-video', 'video', { vendor: 'second' }),
        mediaRow('acme/model-a/text-to-video', 'video', { vendor: 'third' }),
      ],
    });

    expect(routes).toHaveLength(1);
    expect(routes[0]?.vendor).toBe('first');
  });

  it('sorts output by apiId regardless of catalog order', () => {
    const apiIds = [
      'zeta/model-z/text-to-video',
      'acme/model-a/text-to-video',
      'acme/model-a/image-to-video',
      'beta/model-b/text-to-image',
      'acme/model-b/text-to-video',
    ];
    const routes = extractPikaRoutes({ apis: apiIds.map((id) => mediaRow(id, 'video')) });

    expect(apiIdsOf(routes)).toEqual([
      'acme/model-a/image-to-video',
      'acme/model-a/text-to-video',
      'acme/model-b/text-to-video',
      'beta/model-b/text-to-image',
      'zeta/model-z/text-to-video',
    ]);
  });

  it('is order-independent: shuffling the catalog yields identical output', () => {
    const apis = [
      mediaRow('gamma/model-c/text-to-speech', 'audio'),
      mediaRow('acme/model-a/text-to-video', 'video'),
      mediaRow('beta/model-b/text-to-image', 'image'),
    ];

    expect(extractPikaRoutes({ apis })).toEqual(extractPikaRoutes({ apis: [...apis].reverse() }));
  });
});

describe('extractPikaRoutes — catalog shape', () => {
  it.each([
    ['null', null],
    ['undefined', undefined],
    ['a bare array', []],
    ['an object with no apis key', {}],
    ['apis as a string', { apis: 'nope' }],
    ['a JSON string', '{"apis":[]}'],
  ])('throws ProviderError when the catalog is %s', (_label, catalog) => {
    expect(() => extractPikaRoutes(catalog)).toThrow(ProviderError);
  });

  it.each([
    ['api_id missing', { vendor: 'acme', function: 'text-to-video', category: 'video' }],
    ['api_id empty', { api_id: '', vendor: 'acme', function: 'text-to-video', category: 'video' }],
    ['vendor missing', { api_id: 'acme/model-a/text-to-video', function: 'f', category: 'video' }],
    ['category missing', { api_id: 'acme/model-a/text-to-video', vendor: 'acme', function: 'f' }],
    [
      'function undefined rather than null',
      { api_id: 'acme/model-a/text-to-video', vendor: 'acme', category: 'video' },
    ],
    [
      'call.method missing',
      {
        api_id: 'acme/model-a/text-to-video',
        vendor: 'acme',
        function: 'text-to-video',
        category: 'video',
        call: { path: '/v1/media/acme/model-a/text-to-video' },
      },
    ],
  ])('throws ProviderError when a row has %s', (_label, row) => {
    expect(() => extractPikaRoutes({ apis: [row] })).toThrow(ProviderError);
  });

  it('a schema failure is a 502, distinct from the 400 a bad-but-well-formed row gets', () => {
    let caught: unknown;
    try {
      extractPikaRoutes({ apis: 'nope' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ProviderError);
    expect(caught).not.toBeInstanceOf(ValidationError);
    expect((caught as ProviderError).statusCode).toBe(502);
    expect((caught as ProviderError).code).toBe('PROVIDER_ERROR');
    expect((caught as ProviderError).cause).toBeDefined();
  });
});

const FIXTURE_CATALOG = {
  apis: [
    mediaRow('zeta/model-b/text-to-video', 'video'),
    mediaRow('acme/model-a/image-to-video', 'video'),
    mediaRow('acme/model-a/text-to-image', 'image'),
    llmRow('anthropic/claude-sonnet-4.5'),
  ],
};

/**
 * The exact module `renderPikaRoutesModule` must emit for
 * FIXTURE_CATALOG. Spelled out in full on purpose: this is the shape of
 * the checked-in `pika-routes.ts`, and any drift in the header, the
 * doc comment, the export names or the trailing newline is a breaking
 * change to a generated, committed source file.
 */
const FIXTURE_RENDERED = `// GENERATED FILE — DO NOT EDIT BY HAND.
// Regenerate with: pnpm sync:pika-routes
// Source: https://api.example.test/catalog/apis (public, unauthenticated)
//
// 3 invocable media routes (image=1, video=2).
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
  'acme/model-a/image-to-video',
  'acme/model-a/text-to-image',
  'zeta/model-b/text-to-video',
]);

/** True when \`apiId\` is a forwardable Pika submit route. */
export function isKnownPikaRoute(apiId: string): boolean {
  return PIKA_ROUTES.has(apiId);
}
`;

describe('renderPikaRoutesModule', () => {
  it('renders byte-identical output for the same input twice', () => {
    const routes = extractPikaRoutes(FIXTURE_CATALOG);

    expect(renderPikaRoutesModule(routes, 'https://api.example.test')).toBe(
      renderPikaRoutesModule(routes, 'https://api.example.test'),
    );
  });

  it('renders byte-identical output for a shuffled catalog', () => {
    // Determinism has to survive the catalog reordering rows, or
    // `--check` flaps in CI for no reason.
    const shuffled = { apis: [...FIXTURE_CATALOG.apis].reverse() };

    expect(renderPikaRoutesModule(extractPikaRoutes(shuffled), 'https://api.example.test')).toBe(
      FIXTURE_RENDERED,
    );
  });

  it('renders exactly the expected module for the fixture catalog', () => {
    expect(
      renderPikaRoutesModule(extractPikaRoutes(FIXTURE_CATALOG), 'https://api.example.test'),
    ).toBe(FIXTURE_RENDERED);
  });

  it('marks the output as generated and not hand-editable', () => {
    const rendered = renderPikaRoutesModule(extractPikaRoutes(FIXTURE_CATALOG), 'https://x.test');

    expect(rendered).toContain('GENERATED FILE');
    expect(rendered).toContain('DO NOT EDIT');
    expect(rendered).toContain('pnpm sync:pika-routes');
  });

  it('lists every apiId as a quoted Set entry', () => {
    const routes = extractPikaRoutes(FIXTURE_CATALOG);
    const rendered = renderPikaRoutesModule(routes, 'https://api.example.test');

    for (const route of routes) {
      expect(rendered).toContain(`  '${route.apiId}',\n`);
    }
  });

  it('states the route count and a per-category summary sorted by category', () => {
    const rendered = renderPikaRoutesModule(
      extractPikaRoutes({
        apis: [
          mediaRow('v/m/text-to-video', 'video'),
          mediaRow('v/m2/text-to-video', 'video'),
          mediaRow('i/m/text-to-image', 'image'),
          mediaRow('a/m/text-to-speech', 'audio'),
          mediaRow('a/m2/text-to-speech', 'audio'),
          mediaRow('a/m3/text-to-speech', 'audio'),
        ],
      }),
      'https://api.example.test',
    );

    expect(rendered).toContain('// 6 invocable media routes (audio=3, image=1, video=2).');
  });

  it('embeds the source base URL in the header', () => {
    const rendered = renderPikaRoutesModule(
      extractPikaRoutes(FIXTURE_CATALOG),
      'https://api.staging.pika.art',
    );

    expect(rendered).toContain(
      '// Source: https://api.staging.pika.art/catalog/apis (public, unauthenticated)',
    );
  });

  it('renders an empty Set body for zero routes', () => {
    const rendered = renderPikaRoutesModule([], 'https://api.example.test');

    expect(rendered).toContain('// 0 invocable media routes ().');
    expect(rendered).toContain('export const PIKA_ROUTES: ReadonlySet<string> = new Set([\n\n]);');
  });

  it('ends with a trailing newline', () => {
    expect(
      renderPikaRoutesModule(extractPikaRoutes(FIXTURE_CATALOG), 'https://api.example.test'),
    ).toMatch(/}\n$/);
  });
});

/**
 * REGRESSION GUARD against the real checked-in artifact.
 *
 * Reconstructs a catalog from `pika-routes.ts` itself (its api_id list,
 * its declared source URL and its per-category counts), re-runs the
 * real extract + render, and demands a byte-for-byte match. It fails
 * if the renderer template changes without regenerating the file, if
 * the file is hand-edited, or if any shipped route stops surviving
 * `extractPikaRoutes` — the same conditions `--check` guards in CI,
 * but without a network call.
 */
const GENERATED_SOURCE = readFileSync(new URL('./pika-routes.ts', import.meta.url), 'utf8');

interface GeneratedModuleFacts {
  readonly sourceUrl: string;
  readonly declaredCount: number;
  readonly categoryCounts: ReadonlyArray<readonly [string, number]>;
  readonly apiIds: readonly string[];
}

function parseGeneratedModule(source: string): GeneratedModuleFacts {
  const sourceUrl = /^\/\/ Source: (\S+)\/catalog\/apis \(public, unauthenticated\)$/m.exec(
    source,
  )?.[1];
  const summary = /^\/\/ (\d+) invocable media routes \(([^)]+)\)\.$/m.exec(source);
  const declaredCount = summary?.[1];
  const categorySummary = summary?.[2];
  if (sourceUrl === undefined || declaredCount === undefined || categorySummary === undefined) {
    throw new ValidationError('pika-routes.ts header is not in the generated shape');
  }

  const categoryCounts = categorySummary.split(', ').map((pair) => {
    const [category, count] = pair.split('=');
    if (category === undefined || count === undefined) {
      throw new ValidationError(`unparseable category summary entry ${JSON.stringify(pair)}`);
    }
    return [category, Number(count)] as const;
  });

  const apiIds = [...source.matchAll(/^ {2}'([^']+)',$/gm)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );

  return { sourceUrl, declaredCount: Number(declaredCount), categoryCounts, apiIds };
}

/**
 * Rebuilds the catalog rows the generated file must have come from.
 * Categories are only ever aggregated into counts by the renderer, so
 * handing each alphabetical category its slice of the (already sorted)
 * api_id list reproduces the header summary exactly.
 */
function catalogFromGenerated(facts: GeneratedModuleFacts): { apis: CatalogEntryFixture[] } {
  const apis: CatalogEntryFixture[] = [];
  for (const [category, count] of facts.categoryCounts) {
    for (let i = 0; i < count; i += 1) {
      const apiId = facts.apiIds[apis.length];
      if (apiId === undefined) {
        throw new ValidationError('category counts in pika-routes.ts exceed its api_id list');
      }
      apis.push(mediaRow(apiId, category));
    }
  }
  return { apis };
}

describe('checked-in pika-routes.ts round-trip', () => {
  const facts = parseGeneratedModule(GENERATED_SOURCE);

  it('declares a route count matching the entries it lists', () => {
    expect(facts.apiIds.length).toBeGreaterThan(0);
    expect(facts.apiIds).toHaveLength(facts.declaredCount);
    expect(facts.categoryCounts.reduce((sum, [, count]) => sum + count, 0)).toBe(
      facts.declaredCount,
    );
  });

  it('lists its routes already sorted by apiId, with no duplicates', () => {
    expect(facts.apiIds).toEqual([...facts.apiIds].sort());
    expect(new Set(facts.apiIds).size).toBe(facts.apiIds.length);
  });

  it('every shipped api_id survives extractPikaRoutes unchanged', () => {
    const routes = extractPikaRoutes(catalogFromGenerated(facts));

    expect(apiIdsOf(routes)).toEqual([...facts.apiIds]);
  });

  it('re-rendering reproduces the checked-in file byte for byte', () => {
    const routes = extractPikaRoutes(catalogFromGenerated(facts));

    expect(renderPikaRoutesModule(routes, facts.sourceUrl)).toBe(GENERATED_SOURCE);
  });
});
