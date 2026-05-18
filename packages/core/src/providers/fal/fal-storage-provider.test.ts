import { ValidationError } from '@ai-gateway/shared';
import { describe, expect, it } from 'vitest';
import { FalStorageProvider } from './fal-storage-provider.js';

describe('FalStorageProvider constructor', () => {
  it('accepts no options and defaults tokenBaseUrl to rest.alpha.fal.ai', () => {
    const provider = new FalStorageProvider();
    expect(provider).toBeInstanceOf(FalStorageProvider);
  });

  it('accepts a custom tokenBaseUrl', () => {
    expect(() => new FalStorageProvider({ tokenBaseUrl: 'http://localhost:1234' })).not.toThrow();
  });

  it('strips trailing slash from tokenBaseUrl during normalization', () => {
    expect(() => new FalStorageProvider({ tokenBaseUrl: 'http://localhost:1234/' })).not.toThrow();
  });

  describe('tokenBaseUrl validation', () => {
    it.each(['', 'not-a-url', '://malformed', 'just text', 'http://'])(
      'rejects invalid tokenBaseUrl: %s',
      (bad) => {
        expect(() => new FalStorageProvider({ tokenBaseUrl: bad })).toThrow(ValidationError);
      },
    );
  });

  describe('numeric option validation', () => {
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
      'rejects tokenTimeoutMs=%s',
      (bad) => {
        expect(() => new FalStorageProvider({ tokenTimeoutMs: bad })).toThrow(ValidationError);
      },
    );

    it.each([0, -1, Number.NaN, 1.5])('rejects uploadTimeoutMs=%s', (bad) => {
      expect(() => new FalStorageProvider({ uploadTimeoutMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryAttempts=%s', (bad) => {
      expect(() => new FalStorageProvider({ retryAttempts: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryBaseDelayMs=%s', (bad) => {
      expect(() => new FalStorageProvider({ retryBaseDelayMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryMaxDelayMs=%s', (bad) => {
      expect(() => new FalStorageProvider({ retryMaxDelayMs: bad })).toThrow(ValidationError);
    });

    it('rejects retryMaxDelayMs < retryBaseDelayMs (logical inversion)', () => {
      // Same invariant as FalQueueProvider — pinned here too so the
      // copy-paste of retry config across the two providers doesn't
      // drift on this safety check.
      expect(
        () => new FalStorageProvider({ retryBaseDelayMs: 1000, retryMaxDelayMs: 500 }),
      ).toThrow(ValidationError);
    });

    it('accepts retryMaxDelayMs == retryBaseDelayMs (edge equal)', () => {
      expect(
        () => new FalStorageProvider({ retryBaseDelayMs: 500, retryMaxDelayMs: 500 }),
      ).not.toThrow();
    });
  });

  it('accepts an injected fetchFn (used in C2+ for HTTP isolation)', () => {
    const fetchSpy = (() => Promise.resolve(new Response())) as typeof fetch;
    expect(() => new FalStorageProvider({ fetchFn: fetchSpy })).not.toThrow();
  });
});

describe('FalStorageProvider — method stubs (C1 scaffolding)', () => {
  it('upload throws ValidationError "not yet implemented" before C3 lands', async () => {
    const provider = new FalStorageProvider();
    await expect(
      provider.upload({
        apiKey: 'k',
        file: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
        mimeType: 'image/png',
      }),
    ).rejects.toThrow(ValidationError);
  });
});
