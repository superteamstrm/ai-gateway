import { type Logger, type SignalHandle, installSignalHandlers } from '@ai-gateway/core';
import type { FastifyInstance } from 'fastify';

const DEFAULT_TIMEOUT_MS = 15_000;

export interface InstallShutdownHandlersOptions {
  /** Hard cap on graceful shutdown. After this, exit(1). Default 15_000ms. */
  readonly timeoutMs?: number;
  /**
   * Injected for tests so we can observe exit codes without terminating
   * vitest. Defaults to `process.exit`. Type is `void` so a vi.fn()
   * satisfies it — `process.exit` returns `never` which is assignable to `void`.
   */
  readonly exit?: (code: number) => void;
}

/** Re-exported from core so existing gateway tests stay structural. */
export type ShutdownHandle = SignalHandle;

/**
 * Wires SIGTERM/SIGINT to `app.close()` with a 15s hard deadline.
 * Thin Fastify-specific adapter around `installSignalHandlers` from
 * core — same primitive used by the worker entry point, with a
 * different `onShutdown` callback.
 *
 * On signal: log → start timer → `await app.close()` (which runs
 * Fastify's `onClose` hook chain: statsWriter drain → redis quit →
 * db close, in LIFO) → clearTimeout → `exit(0)` or `exit(1)` on
 * failure. The core primitive owns the re-entry guard, the timer,
 * and the exit-code semantics.
 */
export function installShutdownHandlers(
  app: FastifyInstance,
  options: InstallShutdownHandlersOptions = {},
): ShutdownHandle {
  return installSignalHandlers({
    onShutdown: async () => {
      await app.close();
    },
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    logger: app.log as Logger,
    exit: options.exit,
  });
}
