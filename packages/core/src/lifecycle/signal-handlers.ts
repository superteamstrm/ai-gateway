import type { Logger } from '../observability/logger.js';

const HANDLED_SIGNALS = ['SIGTERM', 'SIGINT'] as const;
type HandledSignal = (typeof HANDLED_SIGNALS)[number];

export interface InstallSignalHandlersOptions {
  /**
   * Called once on the FIRST SIGTERM or SIGINT. Should perform the
   * full graceful-shutdown sequence and resolve when done. A throw
   * is logged and the process exits 1. A second signal while this is
   * still resolving is logged and ignored (no re-entry).
   */
  readonly onShutdown: (signal: HandledSignal) => Promise<void>;
  /**
   * Hard cap on graceful shutdown. After this, `exit(1)` regardless
   * of whether `onShutdown` has resolved. Default: caller's choice;
   * gateway uses 15s, worker uses the same.
   */
  readonly timeoutMs: number;
  /** Logger for signal-receipt / timeout-tripped events. */
  readonly logger: Logger;
  /**
   * Injected for tests so we can observe exit codes without killing
   * vitest. Defaults to `process.exit`. Type is `void` so a vi.fn()
   * satisfies it — `process.exit` returns `never` which is assignable
   * to `void`.
   */
  readonly exit?: (code: number) => void;
}

export interface SignalHandle {
  /** Unregisters SIGTERM/SIGINT listeners. Useful for tests / hot-reload. */
  dispose(): void;
}

/**
 * Generic SIGTERM/SIGINT handler for graceful shutdown. Used by:
 *
 * - `packages/gateway/src/shutdown.ts` (passes `() => app.close()` as
 *   `onShutdown` so Fastify runs its `onClose` hook chain).
 * - `packages/worker/src/index.ts` (passes a custom shutdown function
 *   that stops the scheduler, drains the stats buffer, then closes
 *   db / redis).
 *
 * The two sites differ in the cleanup action; the signal-wiring, the
 * timeout race, the re-entry guard, and the exit-code semantics are
 * identical and live here.
 *
 * ## Behavior on signal
 *
 * 1. Log `Received signal, starting graceful shutdown` at info level.
 * 2. Start a `setTimeout(timeoutMs).unref()` that calls `exit(1)` if
 *    we haven't finished by then. `.unref()` so the timer doesn't
 *    keep the process alive if shutdown completes first.
 * 3. `await onShutdown(signal)`.
 * 4. On success: clearTimeout + `exit(0)`.
 * 5. On error: log + clearTimeout + `exit(1)`.
 *
 * ## Re-entry guard
 *
 * A second signal arriving while shutdown is in progress is logged
 * at warn level and ignored — we don't restart the cleanup. This is
 * important under orchestration tools that send SIGTERM repeatedly
 * (Kubernetes sends a second SIGKILL after the termination grace
 * period, but operators sometimes hand-fire extra SIGTERMs).
 */
export function installSignalHandlers(options: InstallSignalHandlersOptions): SignalHandle {
  const { onShutdown, timeoutMs, logger } = options;
  const exit = options.exit ?? ((code: number) => process.exit(code));

  let shuttingDown = false;

  function makeHandler(signal: HandledSignal): () => Promise<void> {
    return async () => {
      if (shuttingDown) {
        logger.warn(
          { signal },
          'Received second shutdown signal — ignoring (already shutting down)',
        );
        return;
      }
      shuttingDown = true;
      logger.info({ signal, timeoutMs }, 'Received signal, starting graceful shutdown');

      const timer = setTimeout(() => {
        logger.error({ signal, timeoutMs }, 'Graceful shutdown exceeded timeout — forcing exit(1)');
        exit(1);
      }, timeoutMs);
      timer.unref();

      try {
        await onShutdown(signal);
        clearTimeout(timer);
        logger.info({ signal }, 'Graceful shutdown complete');
        exit(0);
      } catch (err) {
        clearTimeout(timer);
        logger.error({ signal, err }, 'Graceful shutdown failed');
        exit(1);
      }
    };
  }

  const handlers = new Map<HandledSignal, () => Promise<void>>();
  for (const signal of HANDLED_SIGNALS) {
    const handler = makeHandler(signal);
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
