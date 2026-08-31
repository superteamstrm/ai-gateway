import { readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { extractPikaRoutes, renderPikaRoutesModule } from '@ai-gateway/core';
import { ProviderError } from '@ai-gateway/shared';

/**
 * Operator CLI that regenerates the Pika route allowlist from Pika's
 * PUBLIC catalog (`GET /catalog/apis` — `security: []`, no API key).
 *
 * ## Usage
 *
 *   pnpm sync:pika-routes                       # write the module
 *   pnpm sync:pika-routes --check               # exit 1 if stale (CI)
 *   pnpm sync:pika-routes --base-url <url>      # non-default host
 *
 * ## Why generated TypeScript and not a data file under ops/
 *
 * `.dockerignore` excludes `ops/` and `**\/*.md` from the runtime image,
 * so a CSV/JSON allowlist placed there would NOT reach production.
 * Source under `packages/core/src` ships, gets type-checked, and is
 * linted like any other module.
 *
 * ## Why operator-triggered and not fetched at boot
 *
 * Which models we accept is a deliberate decision, not a third party's
 * to make at our startup. A boot-time fetch would also couple gateway
 * availability to Pika's catalog uptime.
 *
 * Parsing/rendering live in `@ai-gateway/core`
 * (providers/pika/route-catalog.ts) so they are unit-tested without a
 * network call; this file is only fetch + file I/O + exit codes.
 */

const DEFAULT_BASE_URL = 'https://api.dev.pika.art';
const FETCH_TIMEOUT_MS = 60_000;

function printUsage(stream: NodeJS.WritableStream): void {
  stream.write('Usage:\n');
  stream.write('  pnpm sync:pika-routes [--check] [--base-url <url>]\n');
  stream.write('\n');
  stream.write('  --check      exit 1 if the generated file is stale (no write)\n');
  stream.write(`  --base-url   Pika API base (default ${DEFAULT_BASE_URL})\n`);
  stream.write('\n');
  stream.write('See docs/pika-api-notes.md for cadence and what to do on drift.\n');
}

async function fetchCatalog(baseUrl: string): Promise<unknown> {
  const url = `${baseUrl}/catalog/apis`;
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
  } catch (err) {
    throw new ProviderError(`pika catalog fetch failed (${url})`, { cause: err });
  }
  if (!response.ok) {
    throw new ProviderError(
      `pika catalog ${url} returned ${response.status} ${response.statusText}`,
    );
  }
  try {
    return await response.json();
  } catch (err) {
    throw new ProviderError(`pika catalog ${url} returned non-JSON`, { cause: err });
  }
}

async function main(): Promise<number> {
  let args: ReturnType<typeof parseArgs>;
  try {
    args = parseArgs({
      args: process.argv.slice(2),
      options: {
        check: { type: 'boolean', default: false },
        'base-url': { type: 'string' },
        help: { type: 'boolean', default: false },
      },
      allowPositionals: false,
    });
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    printUsage(process.stderr);
    return 1;
  }

  if (args.values.help === true) {
    printUsage(process.stdout);
    return 0;
  }

  const rawBaseUrl = args.values['base-url'];
  const baseUrl = (typeof rawBaseUrl === 'string' ? rawBaseUrl : DEFAULT_BASE_URL).replace(
    /\/$/,
    '',
  );
  const target = resolve(
    dirname(fileURLToPath(import.meta.url)),
    '../packages/core/src/providers/pika/pika-routes.ts',
  );

  const routes = extractPikaRoutes(await fetchCatalog(baseUrl));
  if (routes.length === 0) {
    process.stderr.write('[sync-pika-routes] FAIL: catalog returned no invocable routes\n');
    return 1;
  }
  const rendered = renderPikaRoutesModule(routes, baseUrl);

  if (args.values.check === true) {
    let current: string | null = null;
    try {
      current = await readFile(target, 'utf8');
    } catch {
      current = null;
    }
    if (current !== rendered) {
      process.stdout.write(
        `${JSON.stringify({ status: 'stale', routes: routes.length, target })}\n`,
      );
      process.stderr.write('[sync-pika-routes] STALE: run `pnpm sync:pika-routes`\n');
      return 1;
    }
    process.stdout.write(
      `${JSON.stringify({ status: 'up_to_date', routes: routes.length, target })}\n`,
    );
    process.stderr.write(`[sync-pika-routes] OK: ${routes.length} routes up to date\n`);
    return 0;
  }

  await writeFile(target, rendered, 'utf8');
  process.stdout.write(
    `${JSON.stringify({ status: 'success', routes: routes.length, target, baseUrl })}\n`,
  );
  process.stderr.write(`[sync-pika-routes] SUCCESS: wrote ${routes.length} routes to ${target}\n`);
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
    if (err instanceof Error && err.stack) {
      process.stderr.write(`${err.stack}\n`);
    }
    process.exit(1);
  });
