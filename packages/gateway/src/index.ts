import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { installShutdownHandlers } from './shutdown.js';

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await buildApp({
    logger: { level: config.LOG_LEVEL },
    // Stage 2-3: no auth services / lifecycle handles yet. Wired by entry
    // points in Stage 5+ once routes start emitting events.
  });

  installShutdownHandlers(app);

  try {
    await app.listen({ port: config.PORT, host: config.HOST });
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

void main();
