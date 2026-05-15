import type { FastifyInstance } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type ShutdownHandle, installShutdownHandlers } from './shutdown.js';

interface FakeApp {
  close: ReturnType<typeof vi.fn>;
  log: {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
}

function makeFakeApp(close: () => Promise<void>): FakeApp {
  return {
    close: vi.fn(close),
    log: {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    },
  };
}

describe('installShutdownHandlers', () => {
  let handle: ShutdownHandle | undefined;
  let exit: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    exit = vi.fn();
  });

  afterEach(() => {
    handle?.dispose();
    handle = undefined;
  });

  it('registers handlers for SIGTERM and SIGINT', () => {
    const processOnSpy = vi.spyOn(process, 'on');
    const app = makeFakeApp(async () => {});
    handle = installShutdownHandlers(app as unknown as FastifyInstance, { exit });

    const signals = processOnSpy.mock.calls.map(([sig]) => sig);
    expect(signals).toContain('SIGTERM');
    expect(signals).toContain('SIGINT');
  });

  it('happy path: signal → app.close resolves → exit(0)', async () => {
    const processOnSpy = vi.spyOn(process, 'on');
    const app = makeFakeApp(async () => {});
    handle = installShutdownHandlers(app as unknown as FastifyInstance, {
      exit,
      timeoutMs: 5_000,
    });

    const sigtermCall = processOnSpy.mock.calls.find(([sig]) => sig === 'SIGTERM');
    const sigtermHandler = sigtermCall?.[1] as () => Promise<void>;
    await sigtermHandler();

    expect(app.close).toHaveBeenCalledTimes(1);
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('hard timeout: app.close hangs forever → exit(1) after timeoutMs', async () => {
    const processOnSpy = vi.spyOn(process, 'on');
    const app = makeFakeApp(() => new Promise<void>(() => {}));
    handle = installShutdownHandlers(app as unknown as FastifyInstance, {
      exit,
      timeoutMs: 30,
    });

    const sigtermCall = processOnSpy.mock.calls.find(([sig]) => sig === 'SIGTERM');
    const sigtermHandler = sigtermCall?.[1] as () => Promise<void>;

    // Fire signal; the handler awaits app.close() which never resolves, so
    // the test awaits a short delay to let the setTimeout fire.
    const fired = sigtermHandler();
    await new Promise((r) => setTimeout(r, 60));
    expect(exit).toHaveBeenCalledWith(1);
    // We don't await `fired` because app.close never resolves; the test
    // already verified the timeout path. Discard the promise.
    void fired;
  });

  it('app.close throws → exit(1) with error log', async () => {
    const processOnSpy = vi.spyOn(process, 'on');
    const app = makeFakeApp(async () => {
      throw new Error('close failed');
    });
    handle = installShutdownHandlers(app as unknown as FastifyInstance, { exit });

    const sigtermCall = processOnSpy.mock.calls.find(([sig]) => sig === 'SIGTERM');
    const sigtermHandler = sigtermCall?.[1] as () => Promise<void>;
    await sigtermHandler();

    expect(exit).toHaveBeenCalledWith(1);
    expect(app.log.error).toHaveBeenCalledWith(
      expect.objectContaining({ signal: 'SIGTERM' }),
      expect.stringContaining('failed'),
    );
  });

  it('second signal during shutdown is ignored (re-entrancy guard)', async () => {
    let resolveClose: (() => void) | undefined;
    const closePromise = new Promise<void>((r) => {
      resolveClose = r;
    });
    const processOnSpy = vi.spyOn(process, 'on');
    const app = makeFakeApp(() => closePromise);
    handle = installShutdownHandlers(app as unknown as FastifyInstance, { exit });

    const sigtermCall = processOnSpy.mock.calls.find(([sig]) => sig === 'SIGTERM');
    const sigtermHandler = sigtermCall?.[1] as () => Promise<void>;
    const sigintCall = processOnSpy.mock.calls.find(([sig]) => sig === 'SIGINT');
    const sigintHandler = sigintCall?.[1] as () => Promise<void>;

    // First signal: starts shutdown.
    const firstPromise = sigtermHandler();
    // Second signal arrives while first is still in flight (close hasn't resolved).
    await sigintHandler();

    expect(app.log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ signal: 'SIGINT' }),
      expect.stringContaining('already shutting down'),
    );
    expect(app.close).toHaveBeenCalledTimes(1);

    // Let the first one finish.
    resolveClose?.();
    await firstPromise;
    expect(exit).toHaveBeenCalledWith(0);
  });

  it('dispose() removes both signal listeners', () => {
    const processOffSpy = vi.spyOn(process, 'off');
    const app = makeFakeApp(async () => {});
    handle = installShutdownHandlers(app as unknown as FastifyInstance, { exit });
    handle.dispose();
    handle = undefined; // prevent afterEach double-dispose

    const offSignals = processOffSpy.mock.calls.map(([sig]) => sig);
    expect(offSignals).toContain('SIGTERM');
    expect(offSignals).toContain('SIGINT');
  });
});
