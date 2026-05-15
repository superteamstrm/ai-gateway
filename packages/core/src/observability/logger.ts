/**
 * Logger contract used across `@ai-gateway/core`. Pino-compatible structural
 * subset — anything that exposes these methods (pino, a hand-rolled mock,
 * Stage 11 sampling layer, etc) satisfies it.
 *
 * The two-arity log signature mirrors pino's `(obj, msg?)` and `(msg)` forms.
 * Tests typically pass a `{ trace: vi.fn(), debug: vi.fn(), ..., child: vi.fn(...) }`
 * literal — no need to instantiate pino itself.
 */
export interface LogFn {
  (obj: Record<string, unknown>, msg?: string): void;
  (msg: string): void;
}

export interface Logger {
  trace: LogFn;
  debug: LogFn;
  info: LogFn;
  warn: LogFn;
  error: LogFn;
  fatal: LogFn;
  /**
   * Returns a child logger with additional bindings folded into every log
   * line. Matches pino's child semantics.
   */
  child(bindings: Record<string, unknown>): Logger;
}
