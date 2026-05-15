import { describe, expect, it } from 'vitest';
import { ValidationError } from '../errors/index.js';
import { toApiKeyId, toFalRequestId, toProjectId, toRequestId } from './branded-ids.js';

const validUuid = '550e8400-e29b-41d4-a716-446655440000';
const validUuidUpper = '6BA7B810-9DAD-11D1-80B4-00C04FD430C8';

const uuidConstructors = [
  { name: 'toProjectId', fn: toProjectId },
  { name: 'toRequestId', fn: toRequestId },
  { name: 'toApiKeyId', fn: toApiKeyId },
] as const;

describe('UUID-branded constructors', () => {
  for (const { name, fn } of uuidConstructors) {
    describe(name, () => {
      it('accepts a canonical lowercase UUID', () => {
        expect(fn(validUuid)).toBe(validUuid);
      });

      it('accepts an uppercase UUID (UUIDs are case-insensitive)', () => {
        expect(fn(validUuidUpper)).toBe(validUuidUpper);
      });

      it('rejects an empty string with ValidationError', () => {
        expect(() => fn('')).toThrow(ValidationError);
      });

      it('rejects an arbitrary non-UUID string with ValidationError', () => {
        expect(() => fn('not-a-uuid')).toThrow(ValidationError);
      });

      it('rejects a truncated UUID-like string', () => {
        expect(() => fn('550e8400-e29b-41d4-a716')).toThrow(ValidationError);
      });

      it('rejects a UUID with extra characters', () => {
        expect(() => fn(`${validUuid}-extra`)).toThrow(ValidationError);
      });

      it('embeds the invalid value in the error message for debugging', () => {
        try {
          fn('garbage');
        } catch (err) {
          expect(err).toBeInstanceOf(ValidationError);
          if (err instanceof ValidationError) {
            expect(err.message).toContain('garbage');
          }
        }
      });
    });
  }
});

describe('toFalRequestId', () => {
  it('accepts a typical fal request id (UUID-shaped)', () => {
    expect(toFalRequestId(validUuid)).toBe(validUuid);
  });

  it('accepts an arbitrary non-empty token (fal IDs are opaque)', () => {
    expect(toFalRequestId('abc123-def456')).toBe('abc123-def456');
  });

  it('accepts a single-character id', () => {
    expect(toFalRequestId('x')).toBe('x');
  });

  it('rejects an empty string with ValidationError', () => {
    expect(() => toFalRequestId('')).toThrow(ValidationError);
  });
});
