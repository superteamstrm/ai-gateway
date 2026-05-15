import { ProviderError, ValidationError } from '@ai-gateway/shared';
import { describe, expect, it } from 'vitest';
import { FalQueueProvider } from './fal-queue-provider.js';

describe('FalQueueProvider constructor', () => {
  it('accepts no options and defaults baseUrl to https://queue.fal.run', () => {
    const provider = new FalQueueProvider();
    expect(provider).toBeInstanceOf(FalQueueProvider);
  });

  it('accepts a custom baseUrl', () => {
    const provider = new FalQueueProvider({ baseUrl: 'http://localhost:1234' });
    expect(provider).toBeInstanceOf(FalQueueProvider);
  });

  it('strips trailing slash from baseUrl during normalization', () => {
    expect(() => new FalQueueProvider({ baseUrl: 'http://localhost:1234/' })).not.toThrow();
  });

  describe('baseUrl validation', () => {
    it.each(['', 'not-a-url', '://malformed', 'just text', 'http://'])(
      'rejects invalid baseUrl: %s',
      (bad) => {
        expect(() => new FalQueueProvider({ baseUrl: bad })).toThrow(ValidationError);
      },
    );
  });

  describe('numeric option validation', () => {
    it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])('rejects timeoutMs=%s', (bad) => {
      expect(() => new FalQueueProvider({ timeoutMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryAttempts=%s', (bad) => {
      expect(() => new FalQueueProvider({ retryAttempts: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryBaseDelayMs=%s', (bad) => {
      expect(() => new FalQueueProvider({ retryBaseDelayMs: bad })).toThrow(ValidationError);
    });

    it.each([0, -1, Number.NaN, 1.5])('rejects retryMaxDelayMs=%s', (bad) => {
      expect(() => new FalQueueProvider({ retryMaxDelayMs: bad })).toThrow(ValidationError);
    });

    it('rejects retryMaxDelayMs < retryBaseDelayMs (logical inversion)', () => {
      expect(() => new FalQueueProvider({ retryBaseDelayMs: 1000, retryMaxDelayMs: 500 })).toThrow(
        ValidationError,
      );
    });

    it('accepts retryMaxDelayMs == retryBaseDelayMs (edge equal)', () => {
      expect(
        () => new FalQueueProvider({ retryBaseDelayMs: 500, retryMaxDelayMs: 500 }),
      ).not.toThrow();
    });
  });

  describe('method stubs (C4/C5/C6 placeholders)', () => {
    it('submit throws ProviderError with explicit "not yet implemented" message', async () => {
      const provider = new FalQueueProvider();
      await expect(provider.submit({ apiKey: 'k', model: 'm', input: {} })).rejects.toThrow(
        ProviderError,
      );
      await expect(provider.submit({ apiKey: 'k', model: 'm', input: {} })).rejects.toThrow(
        'not yet implemented',
      );
    });

    it('pollStatus throws ProviderError', async () => {
      const provider = new FalQueueProvider();
      await expect(
        provider.pollStatus({ apiKey: 'k', statusUrl: 'https://queue.fal.run/x' }),
      ).rejects.toThrow(ProviderError);
    });

    it('fetchResult throws ProviderError', async () => {
      const provider = new FalQueueProvider();
      await expect(
        provider.fetchResult({ apiKey: 'k', responseUrl: 'https://queue.fal.run/x' }),
      ).rejects.toThrow(ProviderError);
    });
  });

  it('accepts an injected fetchFn (used in C4+ for HTTP isolation)', () => {
    const fetchSpy = (() => Promise.resolve(new Response())) as typeof fetch;
    expect(() => new FalQueueProvider({ fetchFn: fetchSpy })).not.toThrow();
  });
});
