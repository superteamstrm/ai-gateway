import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { buildAppFromConfig } from './di.js';
import { installShutdownHandlers } from './shutdown.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const built = buildAppFromConfig(config);
  const app = await buildApp(built.appOptions);

  installShutdownHandlers(app);

  try {
    await app.listen({ port: config.PORT, host: config.HOST });
  } catch (err) {
    app.log.error(err);
    await built.close();
    process.exit(1);
  }
}

// Boot failures BEFORE `app.listen` (invalid env → ValidationError
// from loadConfig, DI/client construction, plugin registration) sit
// outside the inner try/catch. Catch them here so a bad config exits
// cleanly with code 1 (CLAUDE.md §11.1) instead of surfacing as an
// unhandledRejection — mirrors the worker's top-level boot guard.
main().catch((err) => {
  process.stderr.write(
    `Fatal: gateway failed to start: ${err instanceof Error ? err.message : String(err)}\n`,
  );
  if (err instanceof Error && err.stack) {
    process.stderr.write(`${err.stack}\n`);
  }
  process.exit(1);
});
