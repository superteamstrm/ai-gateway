/**
 * Time source abstraction. Services that read wall-clock time accept
 * a `Clock` instead of calling `new Date()` / `Date.now()` directly,
 * so tests can supply a deterministic value without monkey-patching
 * globals.
 *
 * Production uses `systemClock`; tests typically build a fixed-time
 * clock inline (e.g. `{ now: () => new Date('2026-05-15T12:00:00Z') }`)
 * or a manually-advanced clock for sequence-sensitive scenarios.
 *
 * The interface is intentionally minimal — only `now()`. A
 * `monotonic()` for benchmark-style measurements can be added later
 * without breaking existing implementers.
 */
export interface Clock {
  /** Current wall-clock time as a `Date`. */
  now(): Date;
}

/**
 * Production clock backed by the system `Date` constructor. Pure
 * passthrough; no caching, no time zone manipulation.
 */
export const systemClock: Clock = {
  now: () => new Date(),
};
