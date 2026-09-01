import { readFileSync } from 'node:fs';
import { ValidationError } from '@ai-gateway/shared';
import { describe, expect, it, vi } from 'vitest';
import { PikaQueueProvider } from './pika-queue-provider.js';
import { PIKA_ROUTES, isKnownPikaRoute } from './pika-routes.js';
import { type PikaCatalogRoute, renderPikaRoutesModule } from './route-catalog.js';

/**
 * MATRIX tests over the generated allowlist itself (`pika-routes.ts`).
 *
 * `pika-queue-provider.test.ts` proves the provider's *behaviour* on a
 * handful of representative ids. This file proves the *set*: that every
 * one of the shipped routes is forwardable AND lands on a well-formed
 * outbound URL, and that nothing outside the set can reach `fetch` at
 * all. Both halves matter because a client-supplied `model` becomes
 * path segments of our outbound URL, and `/v1/media/jobs/{id}` and
 * `/v1/media/uploads` share the `/v1/media` prefix with the submit
 * routes — see the doc comment on `PIKA_ROUTES`.
 *
 * No network: every provider is constructed with an injected `fetchFn`,
 * and the only file touched is a READ of the generated module.
 *
 * The counts are never hardcoded in the matrix — `it.each` is driven off
 * `PIKA_ROUTES` itself, so regenerating the allowlist widens the matrix
 * instead of silently leaving new routes untested. The literal 117 is
 * asserted once, on purpose, as a "the catalog moved, look at it" tripwire.
 */

const BASE_URL = 'https://api.dev.pika.art';
const MEDIA_PREFIX = `${BASE_URL}/v1/media/`;
const JOB_ID = '019e2be1-70c1-7160-a15b-c01922d6e9d3';

/** The generated set, in list form. Derived — never a literal. */
const ROUTES: readonly string[] = [...PIKA_ROUTES];

/** A real id from the set, used as the base for every bypass attempt. */
const REAL_ROUTE = 'pika/pika-audio/pika-sfx';

/**
 * Mirror of `API_ID_PATTERN` in `route-catalog.ts` (module-private
 * there). Used to show the pattern is NOT what admits a route — the set
 * membership is.
 */
const API_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9-]*$/;

/** Route-catalog's non-vendor first segments — both live under /v1/media. */
const RESERVED_FIRST_SEGMENTS = ['jobs', 'uploads'];

const GENERATED_SOURCE = readFileSync(new URL('./pika-routes.ts', import.meta.url), 'utf8');

/** A fetch that always answers with a freshly queued job envelope. */
function makeQueuedFetch(): typeof fetch {
  return vi.fn(
    async () =>
      new Response(JSON.stringify({ id: JOB_ID, status: 'queued' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
  ) as typeof fetch;
}

/** A fetch that must never be reached. Any call at all is the bug. */
function makeUnreachableFetch(): typeof fetch {
  return vi.fn() as typeof fetch;
}

function fetchCalls(fetchFn: typeof fetch): unknown[][] {
  return (fetchFn as unknown as ReturnType<typeof vi.fn>).mock.calls;
}

/** The single URL the provider actually requested. */
function submittedUrl(fetchFn: typeof fetch): string {
  const url = fetchCalls(fetchFn)[0]?.[0];
  if (typeof url !== 'string') {
    throw new ValidationError(`expected a string URL, got ${JSON.stringify(url)}`);
  }
  return url;
}

/**
 * Everything an outbound submit URL must satisfy, whatever the route.
 * Kept in one place so the matrix and the ad-hoc cases assert the same
 * contract.
 */
function expectSafeSubmitUrl(outbound: string, apiId: string): void {
  expect(outbound.startsWith(MEDIA_PREFIX)).toBe(true);

  // EXACTLY three segments under /v1/media — a fourth would mean the id
  // reached past the submit routes (e.g. onto `jobs/{id}/content`).
  const segments = outbound.slice(MEDIA_PREFIX.length).split('/');
  expect(segments).toHaveLength(3);
  expect(segments.every((segment) => segment.length > 0)).toBe(true);

  // Round-trip through the URL parser: what we built is what a server
  // would route on, with no normalisation surprises.
  expect(new URL(outbound).pathname).toBe(`/v1/media/${apiId}`);

  expect(outbound).not.toContain('..');
  expect(outbound).not.toContain('?');
  expect(outbound).not.toContain('#');
  expect(outbound).not.toMatch(/\s/);
  // No `//` past the scheme — a doubled slash is an empty path segment,
  // i.e. a segment boundary we did not intend.
  expect(outbound.slice(outbound.indexOf('://') + 3)).not.toContain('//');
}

async function submitRoute(apiId: string): Promise<{ fetchFn: typeof fetch; url: string }> {
  const fetchFn = makeQueuedFetch();
  const provider = new PikaQueueProvider({ fetchFn, baseUrl: BASE_URL });
  await provider.submit({ apiKey: 'k', model: apiId, input: { prompt: 'x' } });
  return { fetchFn, url: submittedUrl(fetchFn) };
}

async function expectRejectedWithoutFetch(model: string): Promise<void> {
  const fetchFn = makeUnreachableFetch();
  const provider = new PikaQueueProvider({ fetchFn, baseUrl: BASE_URL });
  await expect(provider.submit({ apiKey: 'k', model, input: {} })).rejects.toBeInstanceOf(
    ValidationError,
  );
  expect(fetchFn).not.toHaveBeenCalled();
}

describe('PIKA_ROUTES structural invariants', () => {
  it('ships exactly 117 routes — the count the generated header declares', () => {
    expect(PIKA_ROUTES.size).toBe(117);
    expect(ROUTES).toHaveLength(117);
  });

  it('is sorted by apiId, with no duplicates', () => {
    expect(ROUTES).toEqual([...ROUTES].sort());
    expect(new Set(ROUTES).size).toBe(ROUTES.length);
  });

  it('is entirely lowercase — a case variant must never be a second entry', () => {
    expect(ROUTES.filter((route) => route !== route.toLowerCase())).toEqual([]);
  });

  it('claims no reserved first segment (`jobs`, `uploads` are not vendors)', () => {
    const reserved = ROUTES.filter((route) =>
      RESERVED_FIRST_SEGMENTS.includes(route.slice(0, route.indexOf('/'))),
    );
    expect(reserved).toEqual([]);
  });

  it('every entry matches the vendor/model/function api_id pattern', () => {
    expect(ROUTES.filter((route) => !API_ID_PATTERN.test(route))).toEqual([]);
  });

  it('every entry is exactly three non-empty segments', () => {
    const malformed = ROUTES.filter((route) => {
      const segments = route.split('/');
      return segments.length !== 3 || segments.some((segment) => segment.length === 0);
    });
    expect(malformed).toEqual([]);
  });

  it('no entry contains a character percent-encoding would rewrite', () => {
    // `assertForwardableModel` encodes per segment. If encoding is ever a
    // no-op for every shipped id, no allowlisted route can smuggle a
    // reserved character into the path — and the URL assertions below
    // are testing the real string, not an encoded stand-in.
    const rewritten = ROUTES.filter(
      (route) => route.split('/').map(encodeURIComponent).join('/') !== route,
    );
    expect(rewritten).toEqual([]);
  });

  it('isKnownPikaRoute is backed by the exported set, not a copy', () => {
    for (const route of ROUTES) {
      expect(PIKA_ROUTES.has(route)).toBe(true);
    }
    expect(isKnownPikaRoute(`${REAL_ROUTE}-not-real`)).toBe(false);
  });
});

describe('every allowlisted route is forwardable', () => {
  it.each(ROUTES)('isKnownPikaRoute accepts %s', (route) => {
    expect(isKnownPikaRoute(route)).toBe(true);
  });
});

describe('every allowlisted route builds a safe outbound submit URL', () => {
  it.each(ROUTES)('%s → {baseUrl}/v1/media/{apiId}, three clean segments', async (route) => {
    const { fetchFn, url } = await submitRoute(route);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(url).toBe(`${MEDIA_PREFIX}${route}`);
    expectSafeSubmitUrl(url, route);
  });

  it('maps the whole allowlist onto distinct URLs — no two routes collide', async () => {
    const urls = new Set<string>();
    for (const route of ROUTES) {
      const { url } = await submitRoute(route);
      urls.add(url);
    }
    expect(urls.size).toBe(ROUTES.length);
  });

  it('honours a configured non-default baseUrl for every route', async () => {
    // Trailing slash included on purpose: normalisation must not leave a
    // `//` in the path for any entry in the set.
    const fetchFn = makeQueuedFetch();
    const provider = new PikaQueueProvider({ fetchFn, baseUrl: 'https://pika.test:8443/' });
    for (const route of ROUTES) {
      await provider.submit({ apiKey: 'k', model: route, input: {} });
    }

    const urls = fetchCalls(fetchFn).map((call) => call[0] as string);
    expect(urls).toHaveLength(ROUTES.length);
    for (const [index, url] of urls.entries()) {
      expect(url).toBe(`https://pika.test:8443/v1/media/${ROUTES[index]}`);
      expect(url.slice(url.indexOf('://') + 3)).not.toContain('//');
      expect(new URL(url).pathname).toBe(`/v1/media/${ROUTES[index]}`);
    }
  });
});

/**
 * The point of the allowlist. Each of these is a plausible way to aim
 * our outbound URL somewhere it should not go; each must be refused
 * BEFORE any string is spliced into a URL, which is why every case also
 * asserts zero fetch calls.
 */
const BYPASS_ATTEMPTS: ReadonlyArray<{ readonly name: string; readonly model: string }> = [
  { name: 'the job-read route jobs/{id}', model: `jobs/${JOB_ID}` },
  { name: 'the job-content route jobs/{id}/content', model: `jobs/${JOB_ID}/content` },
  { name: 'the uploads route', model: 'uploads/a/b' },
  { name: 'uploads with a single segment', model: 'uploads' },
  { name: 'an uppercased vendor of a real route', model: 'PIKA/pika-audio/pika-sfx' },
  { name: 'a mixed-case function of a real route', model: 'pika/pika-audio/Pika-Sfx' },
  { name: 'a fully uppercased real route', model: REAL_ROUTE.toUpperCase() },
  { name: 'a real route with a trailing slash', model: `${REAL_ROUTE}/` },
  { name: 'a real route with a leading slash', model: `/${REAL_ROUTE}` },
  { name: 'a real route with ../ inserted mid-path', model: 'pika/../pika-audio/pika-sfx' },
  { name: 'a real route escaping to the job route via ../', model: `${REAL_ROUTE}/../jobs` },
  { name: 'a real route escaping the /v1/media prefix', model: `${REAL_ROUTE}/../../../admin` },
  {
    name: 'a percent-encoded slash in place of the first separator',
    model: 'pika%2Fpika-audio/pika-sfx',
  },
  { name: 'a percent-encoded traversal', model: `${REAL_ROUTE}%2F..%2Fjobs` },
  { name: 'a real route with a query string appended', model: `${REAL_ROUTE}?webhook_url=evil` },
  { name: 'a real route with a fragment appended', model: `${REAL_ROUTE}#frag` },
  { name: 'a real route with trailing whitespace', model: `${REAL_ROUTE} ` },
  { name: 'a real route with leading whitespace', model: ` ${REAL_ROUTE}` },
  { name: 'a real route with an embedded NUL', model: `${REAL_ROUTE}\u0000` },
  { name: 'a real route with a trailing newline', model: `${REAL_ROUTE}\n` },
  { name: 'a real route with CRLF header injection', model: `${REAL_ROUTE}\r\nX-API-Key: leaked` },
  { name: 'a real route with a tab inside a segment', model: 'pika/pika\taudio/pika-sfx' },
  { name: 'a real route plus a fourth segment', model: `${REAL_ROUTE}/content` },
  { name: 'a real route missing its function segment', model: 'pika/pika-audio' },
  { name: 'a real route missing its vendor segment', model: 'pika-audio/pika-sfx' },
  { name: 'an absolute https URL', model: 'https://evil.example.com/x/y/z' },
  { name: 'a protocol-relative URL', model: '//evil.example.com/x/y' },
  {
    name: 'an absolute URL wearing a real route as its path',
    model: `https://evil.test/${REAL_ROUTE}`,
  },
  { name: 'a backslash-separated look-alike', model: 'pika\\pika-audio\\pika-sfx' },
  { name: 'the empty string', model: '' },
  { name: 'a lone slash', model: '/' },
  { name: 'nothing but separators', model: '//' },
];

describe('bypass attempts are refused before a URL is ever built', () => {
  it.each(BYPASS_ATTEMPTS)('isKnownPikaRoute rejects $name', ({ model }) => {
    expect(isKnownPikaRoute(model)).toBe(false);
    expect(PIKA_ROUTES.has(model)).toBe(false);
  });

  it.each(BYPASS_ATTEMPTS)('submit rejects $name with no fetch at all', async ({ model }) => {
    await expectRejectedWithoutFetch(model);
  });

  it('covers every bypass attempt with a distinct model string', () => {
    expect(new Set(BYPASS_ATTEMPTS.map((attempt) => attempt.model)).size).toBe(
      BYPASS_ATTEMPTS.length,
    );
  });
});

/**
 * The allowlist — not the api_id shape — is what admits a route. These
 * strings are perfectly well-formed `vendor/model/function` triples and
 * would sail through a format-only regex; membership is what stops them.
 */
const WELL_FORMED_BUT_UNKNOWN = [
  'acme/model/text-to-video',
  'openai/gpt-image-3/text-to-image',
  'pika/pika-audio/pika-whistle',
  'bytedance/seedream-9.9/text-to-image',
  'evil/evil/evil',
];

describe('membership, not shape, is what admits a route', () => {
  it.each(WELL_FORMED_BUT_UNKNOWN)(
    '%s matches the api_id pattern but is rejected',
    async (model) => {
      // Precondition: a format-only guard WOULD have let this through.
      expect(API_ID_PATTERN.test(model)).toBe(true);

      expect(isKnownPikaRoute(model)).toBe(false);
      await expectRejectedWithoutFetch(model);
    },
  );
});

/**
 * Consistency with the generator: the checked-in module must be exactly
 * what `renderPikaRoutesModule` emits for the routes it lists. Fails if
 * the file was hand-edited or the renderer changed without a regen.
 *
 * The catalog is reconstructed from the file itself: categories only
 * ever reach the renderer as counts in the header summary, and that
 * summary is emitted in category order, so handing each category its
 * slice of the (already sorted) id list reproduces the header exactly.
 */
interface GeneratedHeader {
  readonly sourceUrl: string;
  readonly declaredCount: number;
  readonly categoryCounts: ReadonlyArray<readonly [string, number]>;
  readonly apiIds: readonly string[];
}

function parseGeneratedHeader(source: string): GeneratedHeader {
  const sourceUrl = /^\/\/ Source: (\S+)\/catalog\/apis \(public, unauthenticated\)$/m.exec(
    source,
  )?.[1];
  const summary = /^\/\/ (\d+) invocable media routes \(([^)]+)\)\.$/m.exec(source);
  if (sourceUrl === undefined || summary?.[1] === undefined || summary[2] === undefined) {
    throw new ValidationError('pika-routes.ts header is not in the generated shape');
  }

  const categoryCounts = summary[2].split(', ').map((pair) => {
    const [category, count] = pair.split('=');
    if (category === undefined || count === undefined) {
      throw new ValidationError(`unparseable category summary entry ${JSON.stringify(pair)}`);
    }
    return [category, Number(count)] as const;
  });

  const apiIds = [...source.matchAll(/^ {2}'([^']+)',$/gm)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );

  return { sourceUrl, declaredCount: Number(summary[1]), categoryCounts, apiIds };
}

function catalogFromGenerated(header: GeneratedHeader): PikaCatalogRoute[] {
  const routes: PikaCatalogRoute[] = [];
  for (const [category, count] of header.categoryCounts) {
    for (let i = 0; i < count; i += 1) {
      const apiId = header.apiIds[routes.length];
      if (apiId === undefined) {
        throw new ValidationError('category counts exceed the api_id list in pika-routes.ts');
      }
      const segments = apiId.split('/');
      routes.push({
        apiId,
        vendor: segments[0] ?? '',
        fn: segments[2] ?? '',
        category,
      });
    }
  }
  return routes;
}

describe('the checked-in module is exactly what the generator emits', () => {
  const header = parseGeneratedHeader(GENERATED_SOURCE);

  it('lists the same ids the exported Set contains, in the same order', () => {
    expect(header.apiIds).toEqual(ROUTES);
    expect(header.declaredCount).toBe(PIKA_ROUTES.size);
    expect(header.categoryCounts.reduce((sum, [, count]) => sum + count, 0)).toBe(
      header.declaredCount,
    );
  });

  it('re-rendering the reconstructed catalog reproduces the file byte for byte', () => {
    expect(renderPikaRoutesModule(catalogFromGenerated(header), header.sourceUrl)).toBe(
      GENERATED_SOURCE,
    );
  });

  it('is byte-deterministic across two renders of the same catalog', () => {
    const routes = catalogFromGenerated(header);
    expect(renderPikaRoutesModule(routes, header.sourceUrl)).toBe(
      renderPikaRoutesModule(routes, header.sourceUrl),
    );
  });
});
