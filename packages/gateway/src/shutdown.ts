import type { FastifyInstance } from 'fastify';

const DEFAULT_TIMEOUT_MS = 15_000;

const HANDLED_SIGNALS = ['SIGTERM', 'SIGINT'] as const;
type HandledSignal = (typeof HANDLED_SIGNALS)[number];

export interface InstallShutdownHandlersOptions {
  /** Hard cap on graceful shutdown. After this, exit(1). Default 15_000ms. */
  readonly timeoutMs?: number;
  /**
   * Injected for tests so we can observe exit codes without terminating
   * vitest. Defaults to `process.exit`. Type is `void` so a vi.fn() satisfies it
   * — `process.exit` returns `never` which is assignable to `void`.
   */
  readonly exit?: (code: number) => void;
}

export interface ShutdownHandle {
  /** Unregisters SIGTERM/SIGINT listeners. Useful for tests / hot-reload. */
  dispose(): void;
}

/**
 * Wires SIGTERM/SIGINT to `app.close()` with a 15s hard deadline.
 *
 * Flow on signal:
 * 1. Log `Received signal, starting graceful shutdown`.
 * 2. Start a `setTimeout(timeoutMs).unref()` that calls `exit(1)` if we
 *    haven't finished by then (`.unref()` so the timer doesn't keep the
 *    process alive if shutdown completes first).
 * 3. `await app.close()` — Fastify runs all onClose hooks (lifecycle from
 *    C11: statsWriter drain → redis quit → db close, in LIFO).
 * 4. On success: clearTimeout + `exit(0)`.
 * 5. On error: log + clearTimeout + `exit(1)`.
 *
 * Re-entrancy guard: a second signal while shutdown is in progress is
 * logged and ignored — we don't restart the close cycle.
 *
 * Returns a `ShutdownHandle` whose `dispose()` unregisters the listeners.
 * Production wiring keeps the handle alive for the process lifetime;
 * tests call `dispose()` in `afterEach` so the spy doesn't leak.
 */
export function installShutdownHandlers(
  app: FastifyInstance,
  options: InstallShutdownHandlersOptions = {},
): ShutdownHandle {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const exit = options.exit ?? ((code: number) => process.exit(code));

  let shuttingDown = false;

  function handleSignal(signal: HandledSignal): () => Promise<void> {
    return async () => {
      if (shuttingDown) {
        app.log.warn(
          { signal },
          'Received second shutdown signal — ignoring (already shutting down)',
        );
        return;
      }
      shuttingDown = true;
      app.log.info({ signal, timeoutMs }, 'Received signal, starting graceful shutdown');

      const timer = setTimeout(() => {
        app.log.error(
          { signal, timeoutMs },
          'Graceful shutdown exceeded timeout — forcing exit(1)',
        );
        exit(1);
      }, timeoutMs);
      timer.unref();

      try {
        await app.close();
        clearTimeout(timer);
        app.log.info({ signal }, 'Graceful shutdown complete');
        exit(0);
      } catch (err) {
        clearTimeout(timer);
        app.log.error({ signal, err }, 'Graceful shutdown failed');
        exit(1);
      }
    };
  }

  const handlers = new Map<HandledSignal, () => Promise<void>>();
  for (const signal of HANDLED_SIGNALS) {
    const handler = handleSignal(signal);
    handlers.set(signal, handler);
    process.on(signal, handler);
  }

  return {
    dispose() {
      for (const [signal, handler] of handlers) {
        process.off(signal, handler);
      }
      handlers.clear();
    },
  };
}
