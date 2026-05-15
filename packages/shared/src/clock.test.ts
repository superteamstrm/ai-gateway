import { describe, expect, it, vi } from 'vitest';
import { type Clock, systemClock } from './clock.js';

describe('Clock', () => {
  describe('systemClock', () => {
    it('returns a Date instance', () => {
      expect(systemClock.now()).toBeInstanceOf(Date);
    });

    it('returns approximately the current wall-clock time', () => {
      const before = Date.now();
      const clockNow = systemClock.now().getTime();
      const after = Date.now();
      expect(clockNow).toBeGreaterThanOrEqual(before);
      expect(clockNow).toBeLessThanOrEqual(after);
    });

    it('returns a fresh Date on each call (not cached)', () => {
      const a = systemClock.now();
      // tiny delay so the timestamps can differ even on fast CPUs
      const b = systemClock.now();
      // The contract is "fresh Date", not "different timestamps" — calls
      // can fall in the same millisecond on fast machines. Identity is
      // what we assert: distinct object refs.
      expect(a).not.toBe(b);
    });
  });

  describe('Clock interface — test usage patterns', () => {
    it('accepts a fixed-time stub', () => {
      const fixed: Clock = { now: () => new Date('2026-05-15T12:00:00Z') };
      expect(fixed.now().toISOString()).toBe('2026-05-15T12:00:00.000Z');
    });

    it('accepts a manually-advanced clock for sequence tests', () => {
      // Pattern used by QueueService tests: call N times, each returns a
      // later Date so we can assert that a downstream Date is captured
      // from the clock and not from new Date() directly.
      const timestamps = [
        new Date('2026-05-15T12:00:00Z'),
        new Date('2026-05-15T12:00:01Z'),
        new Date('2026-05-15T12:00:02Z'),
      ];
      const now = vi
        .fn()
        .mockReturnValueOnce(timestamps[0])
        .mockReturnValueOnce(timestamps[1])
        .mockReturnValueOnce(timestamps[2]);
      const clock: Clock = { now: now as () => Date };

      expect(clock.now()).toBe(timestamps[0]);
      expect(clock.now()).toBe(timestamps[1]);
      expect(clock.now()).toBe(timestamps[2]);
      expect(now).toHaveBeenCalledTimes(3);
    });
  });
});
