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

void main();
