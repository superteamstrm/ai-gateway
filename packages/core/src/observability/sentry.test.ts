import { ValidationError } from '@ai-gateway/shared';
import type * as Sentry from '@sentry/node';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from './logger.js';
import {
  KNOWN_EVENT_TAGS,
  createSentryPinoStream,
  gatewayBeforeSend,
  initSentry,
  validateSentryDsn,
} from './sentry.js';

/**
 * Tests for the Sentry init helper, the pino → Sentry forwarding
 * stream, and the `beforeSend` PII redactor. All Sentry surface is
 * injected via the `sentry` option so we never touch the real
 * `@sentry/node` SDK at test time.
 */

interface FakeSentryNs {
  init: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  setTag: ReturnType<typeof vi.fn>;
  captureException: ReturnType<typeof vi.fn>;
  captureMessage: ReturnType<typeof vi.fn>;
  withScope: ReturnType<typeof vi.fn>;
}

function makeFakeSentry(): FakeSentryNs & {
  capturedScopes: Array<Map<string, string>>;
  capturedContexts: Array<{ name: string; data: unknown }>;
} {
  const capturedScopes: Array<Map<string, string>> = [];
  const capturedContexts: Array<{ name: string; data: unknown }> = [];
  const withScope = vi.fn(
    (
      cb: (scope: {
        setTag: (k: string, v: string) => void;
        setContext: (n: string, d: unknown) => void;
      }) => void,
    ) => {
      const scopeTags = new Map<string, string>();
      capturedScopes.push(scopeTags);
      cb({
        setTag: (k, v) => scopeTags.set(k, v),
        setContext: (n, d) => capturedContexts.push({ name: n, data: d }),
      });
    },
  );
  return {
    init: vi.fn(),
    close: vi.fn(async () => true),
    setTag: vi.fn(),
    captureException: vi.fn(),
    captureMessage: vi.fn(),
    withScope,
    capturedScopes,
    capturedContexts,
  };
}

function makeLogger(): Logger & {
  warn: ReturnType<typeof vi.fn>;
} {
  const logger = {
    trace: vi.fn(),
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    child: vi.fn(),
  };
  logger.child.mockReturnValue(logger);
  return logger;
}

// --------------------------------------------------------------------------
// validateSentryDsn
// --------------------------------------------------------------------------

describe('validateSentryDsn', () => {
  it('returns null for empty / undefined DSN — Sentry disabled path', () => {
    expect(validateSentryDsn(undefined)).toBeNull();
    expect(validateSentryDsn('')).toBeNull();
  });

  it('accepts a well-formed https DSN', () => {
    const result = validateSentryDsn('https://abc123@o12345.ingest.sentry.io/789');
    expect(result).not.toBeNull();
    expect(result?.protocol).toBe('https:');
    expect(result?.username).toBe('abc123');
  });

  it('rejects malformed URL', () => {
    expect(() => validateSentryDsn('not-a-url')).toThrow(ValidationError);
  });

  it('rejects non-http(s) scheme', () => {
    expect(() => validateSentryDsn('ftp://abc@host/1')).toThrow(ValidationError);
  });

  it('rejects missing public key (username)', () => {
    expect(() => validateSentryDsn('https://o12345.ingest.sentry.io/789')).toThrow(ValidationError);
  });

  it('rejects missing or multi-segment project id path', () => {
    expect(() => validateSentryDsn('https://key@host/')).toThrow(ValidationError);
    expect(() => validateSentryDsn('https://key@host/a/b')).toThrow(ValidationError);
  });

  it('accepts DSN with trailing slash (common operator copy-paste)', () => {
    // Both forms occur in the wild — UI export sometimes adds `/`,
    // hand-typed versions don't. Both must resolve to the same valid
    // DSN without raising a false positive.
    const withSlash = validateSentryDsn('https://abc123@o12345.ingest.sentry.io/789/');
    const withoutSlash = validateSentryDsn('https://abc123@o12345.ingest.sentry.io/789');
    expect(withSlash).not.toBeNull();
    expect(withoutSlash).not.toBeNull();
  });

  it('accepts DSN with multi-slash variants (defensive)', () => {
    const result = validateSentryDsn('https://key@host//789//');
    expect(result).not.toBeNull();
  });
});

// --------------------------------------------------------------------------
// initSentry
// --------------------------------------------------------------------------

describe('initSentry', () => {
  it('empty DSN → returns noop handle without calling Sentry.init', () => {
    const sentry = makeFakeSentry();
    const handle = initSentry({
      dsn: '',
      environment: 'production',
      service: 'gateway',
      sentry: sentry as unknown as Parameters<typeof initSentry>[0]['sentry'],
    });

    expect(handle.enabled).toBe(false);
    expect(sentry.init).not.toHaveBeenCalled();
  });

  it('undefined DSN → returns noop handle silently', () => {
    const sentry = makeFakeSentry();
    const handle = initSentry({
      dsn: undefined,
      environment: 'development',
      service: 'worker',
      sentry: sentry as unknown as Parameters<typeof initSentry>[0]['sentry'],
    });

    expect(handle.enabled).toBe(false);
    expect(sentry.init).not.toHaveBeenCalled();
  });

  it('valid DSN → calls Sentry.init with environment + service tag + beforeSend hook', () => {
    const sentry = makeFakeSentry();
    const handle = initSentry({
      dsn: 'https://key@host/123',
      environment: 'production',
      service: 'gateway',
      release: 'abc1234',
      sentry: sentry as unknown as Parameters<typeof initSentry>[0]['sentry'],
    });

    expect(handle.enabled).toBe(true);
    expect(sentry.init).toHaveBeenCalledWith(
      expect.objectContaining({
        dsn: 'https://key@host/123',
        environment: 'production',
        release: 'abc1234',
        sendDefaultPii: false,
        beforeSend: expect.any(Function),
      }),
    );
    expect(sentry.setTag).toHaveBeenCalledWith('service', 'gateway');
  });

  it('malformed DSN → throws ValidationError before Sentry.init', () => {
    const sentry = makeFakeSentry();
    expect(() =>
      initSentry({
        dsn: 'not-a-real-dsn',
        environment: 'production',
        service: 'gateway',
        sentry: sentry as unknown as Parameters<typeof initSentry>[0]['sentry'],
      }),
    ).toThrow(ValidationError);
    expect(sentry.init).not.toHaveBeenCalled();
  });

  it('close() awaits Sentry.close() and resolves', async () => {
    const sentry = makeFakeSentry();
    const handle = initSentry({
      dsn: 'https://key@host/123',
      environment: 'production',
      service: 'gateway',
      sentry: sentry as unknown as Parameters<typeof initSentry>[0]['sentry'],
    });

    await handle.close(1000);
    expect(sentry.close).toHaveBeenCalledWith(1000);
  });
});

// --------------------------------------------------------------------------
// gatewayBeforeSend
// --------------------------------------------------------------------------

describe('gatewayBeforeSend', () => {
  it('strips Authorization, Cookie, api-key headers (case-insensitive)', () => {
    const event = {
      request: {
        headers: {
          authorization: 'Bearer secret-jwt',
          Cookie: 'session=abc',
          'API-Key': 'agw_live_xxxxxxxx',
          'x-api-key': 'another-key',
          'content-type': 'application/json',
        },
      },
    } as unknown as Sentry.ErrorEvent;

    const result = gatewayBeforeSend(event);
    expect(result?.request?.headers).toEqual({
      authorization: '[Redacted]',
      Cookie: '[Redacted]',
      'API-Key': '[Redacted]',
      'x-api-key': '[Redacted]',
      'content-type': 'application/json',
    });
  });

  it('purges request body (data field) regardless of content', () => {
    const event = {
      request: {
        data: { prompt: 'reveal my secrets' },
        headers: {},
      },
    } as unknown as Sentry.ErrorEvent;

    const result = gatewayBeforeSend(event);
    expect(result?.request?.data).toBeUndefined();
  });

  it('redacts query_string', () => {
    const event = {
      request: {
        query_string: 'token=abc&other=fine',
      },
    } as unknown as Sentry.ErrorEvent;

    const result = gatewayBeforeSend(event);
    expect(result?.request?.query_string).toBe('[Redacted]');
  });

  it('passes through events without a request block', () => {
    const event = { tags: { event_tag: 'job_failed' } } as unknown as Sentry.ErrorEvent;
    const result = gatewayBeforeSend(event);
    expect(result).toEqual(event);
  });

  it('redacts array-valued sensitive headers element-by-element (Set-Cookie shape)', () => {
    const event = {
      request: {
        headers: {
          'Set-Cookie': ['session=abc; Path=/', 'csrf=def; Secure'],
          'X-API-Key': 'agw_live_xxx',
          host: 'api.example.com',
        },
      },
    } as unknown as Sentry.ErrorEvent;

    const result = gatewayBeforeSend(event);
    const headers = result?.request?.headers as unknown as Record<string, string | string[]>;
    // Array preserved as array, every element redacted — protects
    // future Sentry type linting that may enforce array shape on
    // multi-value headers.
    expect(headers['Set-Cookie']).toEqual(['[Redacted]', '[Redacted]']);
    expect(headers['X-API-Key']).toBe('[Redacted]');
    expect(headers.host).toBe('api.example.com');
  });
});

// --------------------------------------------------------------------------
// createSentryPinoStream — level filter
// --------------------------------------------------------------------------

describe('createSentryPinoStream — level filter', () => {
  function writeLine(stream: ReturnType<typeof createSentryPinoStream>, record: unknown): void {
    stream.write(`${JSON.stringify(record)}\n`);
  }

  it('captures pino error level (50) as Sentry exception', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    writeLine(stream, {
      level: 50,
      msg: 'something blew up',
      err: { type: 'Error', message: 'boom', stack: 'Error: boom\n    at fn (x:1)' },
    });

    expect(sentry.captureException).toHaveBeenCalledTimes(1);
    const captured = sentry.captureException.mock.calls[0][0];
    expect(captured.message).toBe('boom');
    expect(captured.name).toBe('Error');
  });

  it('captures pino fatal level (60)', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    writeLine(stream, {
      level: 60,
      msg: 'unrecoverable',
      err: { type: 'Error', message: 'doom' },
    });

    expect(sentry.captureException).toHaveBeenCalledTimes(1);
  });

  it('does NOT capture warn level (40)', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    writeLine(stream, { level: 40, msg: 'something off' });

    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).not.toHaveBeenCalled();
  });

  it('does NOT capture info level (30)', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    writeLine(stream, { level: 30, msg: 'request handled' });

    expect(sentry.captureException).not.toHaveBeenCalled();
  });
});

// --------------------------------------------------------------------------
// createSentryPinoStream — event_tag routing
// --------------------------------------------------------------------------

describe('createSentryPinoStream — event_tag mapping', () => {
  function writeLine(stream: ReturnType<typeof createSentryPinoStream>, record: unknown): void {
    stream.write(`${JSON.stringify(record)}\n`);
  }

  it.each([...KNOWN_EVENT_TAGS])(
    'known eventTag %s passes through unchanged to scope.setTag',
    (tag) => {
      const sentry = makeFakeSentry();
      const stream = createSentryPinoStream({
        sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
      });

      writeLine(stream, {
        level: 50,
        msg: 'tagged event',
        eventTag: tag,
        err: { type: 'Error', message: 'x' },
      });

      expect(sentry.capturedScopes[0].get('event_tag')).toBe(tag);
    },
  );

  it('unknown eventTag falls back to "unexpected"', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    writeLine(stream, {
      level: 50,
      msg: 'mystery',
      eventTag: 'not_a_real_tag',
      err: { type: 'Error', message: 'x' },
    });

    expect(sentry.capturedScopes[0].get('event_tag')).toBe('unexpected');
  });

  it('missing eventTag falls back to "unexpected"', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    writeLine(stream, {
      level: 50,
      msg: 'mystery without tag',
      err: { type: 'Error', message: 'x' },
    });

    expect(sentry.capturedScopes[0].get('event_tag')).toBe('unexpected');
  });
});

// --------------------------------------------------------------------------
// createSentryPinoStream — cause chain + message fallback
// --------------------------------------------------------------------------

describe('createSentryPinoStream — error reconstruction', () => {
  function writeLine(stream: ReturnType<typeof createSentryPinoStream>, record: unknown): void {
    stream.write(`${JSON.stringify(record)}\n`);
  }

  it('preserves nested cause chain via ES2022 Error.cause', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    writeLine(stream, {
      level: 50,
      msg: 'wrapped',
      err: {
        type: 'ProviderError',
        message: 'fal failed',
        cause: { type: 'Error', message: 'ETIMEDOUT' },
      },
    });

    const captured = sentry.captureException.mock.calls[0][0];
    expect(captured.message).toBe('fal failed');
    // biome-ignore lint/suspicious/noExplicitAny: cause is ES2022 augmented
    expect((captured as any).cause).toEqual({ type: 'Error', message: 'ETIMEDOUT' });
  });

  it('no err field → falls back to captureMessage with the msg + severity', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    writeLine(stream, { level: 50, msg: 'string-only error event' });

    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(sentry.captureMessage).toHaveBeenCalledWith('string-only error event', 'error');
  });
});

// --------------------------------------------------------------------------
// createSentryPinoStream — robustness
// --------------------------------------------------------------------------

describe('createSentryPinoStream — robustness', () => {
  it('disabled=true short-circuits — no parsing, no capture', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
      disabled: true,
    });
    stream.write(
      `${JSON.stringify({ level: 50, msg: 'x', err: { type: 'Error', message: 'y' } })}\n`,
    );

    expect(sentry.captureException).not.toHaveBeenCalled();
  });

  it('malformed JSON line is logged at warn and skipped (no crash)', () => {
    const sentry = makeFakeSentry();
    const logger = makeLogger();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
      logger,
    });

    stream.write('not-valid-json\n');

    expect(sentry.captureException).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ source: 'sentry-pino-stream' }),
      expect.stringContaining('malformed log record'),
    );
  });

  it('multiple records in one write() are each forwarded', () => {
    const sentry = makeFakeSentry();
    const stream = createSentryPinoStream({
      sentry: sentry as unknown as Parameters<typeof createSentryPinoStream>[0]['sentry'],
    });

    const combined = [
      JSON.stringify({ level: 50, msg: 'one', err: { type: 'Error', message: '1' } }),
      JSON.stringify({ level: 50, msg: 'two', err: { type: 'Error', message: '2' } }),
    ].join('\n');
    stream.write(`${combined}\n`);

    expect(sentry.captureException).toHaveBeenCalledTimes(2);
  });
});
