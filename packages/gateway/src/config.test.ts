import { ValidationError } from '@ai-gateway/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const VALID = {
  FAL_API_KEY: 'key-id:secret',
  POSTGRES_URL: 'postgres://gateway:gateway@localhost:5432/gateway',
  REDIS_URL: 'redis://localhost:6379/0',
  // Stage 12 C3 — required for the readiness probe + future stats wiring.
  CLICKHOUSE_URL: 'http://gateway:gateway@localhost:8123/gateway',
};

describe('loadConfig', () => {
  describe('FAL_API_KEY (mandatory)', () => {
    it('accepts a non-empty FAL_API_KEY and returns it verbatim', () => {
      const config = loadConfig({ ...VALID, FAL_API_KEY: 'abc-123:xyz-456' });
      expect(config.FAL_API_KEY).toBe('abc-123:xyz-456');
    });

    it('throws ValidationError when FAL_API_KEY is missing entirely', () => {
      // Cast through `Record<string, string>` is the cleanest way to express
      // "the env var is unset" without smuggling `undefined` into the type.
      const env: Record<string, string> = {};
      expect(() => loadConfig(env)).toThrow(ValidationError);
    });

    it('throws ValidationError when FAL_API_KEY is empty string', () => {
      // A common deployment-config mistake: `FAL_API_KEY=` (declared but
      // empty). Without `.min(1)` Zod would accept this silently and we'd
      // hit fal with `Authorization: Key ` → 401 at runtime. Catch it at
      // startup instead.
      expect(() => loadConfig({ FAL_API_KEY: '' })).toThrow(ValidationError);
    });

    it('error message identifies FAL_API_KEY as the failing field', () => {
      try {
        loadConfig({
          POSTGRES_URL: VALID.POSTGRES_URL,
          REDIS_URL: VALID.REDIS_URL,
          CLICKHOUSE_URL: VALID.CLICKHOUSE_URL,
        });
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
        expect((err as Error).message).toContain('FAL_API_KEY');
      }
    });
  });

  describe('POSTGRES_URL / REDIS_URL / CLICKHOUSE_URL (mandatory)', () => {
    it('rejects missing POSTGRES_URL', () => {
      const { POSTGRES_URL: _, ...rest } = VALID;
      expect(() => loadConfig(rest)).toThrow(ValidationError);
    });

    it('rejects missing REDIS_URL', () => {
      const { REDIS_URL: _, ...rest } = VALID;
      expect(() => loadConfig(rest)).toThrow(ValidationError);
    });

    it('rejects missing CLICKHOUSE_URL', () => {
      const { CLICKHOUSE_URL: _, ...rest } = VALID;
      expect(() => loadConfig(rest)).toThrow(ValidationError);
    });

    it('rejects POSTGRES_URL that is not a valid URL', () => {
      expect(() => loadConfig({ ...VALID, POSTGRES_URL: 'not-a-url' })).toThrow(ValidationError);
    });

    it('rejects REDIS_URL that is not a valid URL', () => {
      expect(() => loadConfig({ ...VALID, REDIS_URL: 'not-a-url' })).toThrow(ValidationError);
    });

    it('rejects CLICKHOUSE_URL that is not a valid URL', () => {
      expect(() => loadConfig({ ...VALID, CLICKHOUSE_URL: 'not-a-url' })).toThrow(ValidationError);
    });
  });

  describe('defaults for optional fields', () => {
    it('defaults NODE_ENV=development, LOG_LEVEL=info, PORT=3000, HOST=0.0.0.0', () => {
      const config = loadConfig(VALID);
      expect(config.NODE_ENV).toBe('development');
      expect(config.LOG_LEVEL).toBe('info');
      expect(config.PORT).toBe(3000);
      expect(config.HOST).toBe('0.0.0.0');
    });

    it('honors explicit overrides', () => {
      const config = loadConfig({
        ...VALID,
        NODE_ENV: 'production',
        LOG_LEVEL: 'warn',
        PORT: '8080',
        HOST: '127.0.0.1',
      });
      expect(config.NODE_ENV).toBe('production');
      expect(config.LOG_LEVEL).toBe('warn');
      expect(config.PORT).toBe(8080);
      expect(config.HOST).toBe('127.0.0.1');
    });
  });

  describe('field validation', () => {
    it.each(['staging', 'prod', 'PRODUCTION', '', 'test ', ' test'])(
      'rejects NODE_ENV=%s',
      (bad) => {
        expect(() => loadConfig({ ...VALID, NODE_ENV: bad })).toThrow(ValidationError);
      },
    );

    it.each(['silent', 'verbose', 'INFO', '', 'debug '])('rejects LOG_LEVEL=%s', (bad) => {
      expect(() => loadConfig({ ...VALID, LOG_LEVEL: bad })).toThrow(ValidationError);
    });

    it.each(['0', '-1', 'not-a-number', '3.14'])('rejects PORT=%s', (bad) => {
      expect(() => loadConfig({ ...VALID, PORT: bad })).toThrow(ValidationError);
    });
  });

  describe('Stage 11 observability env (PROMETHEUS_METRICS / SENTRY_DSN)', () => {
    it('PROMETHEUS_METRICS defaults to false (off)', () => {
      const config = loadConfig(VALID);
      expect(config.PROMETHEUS_METRICS).toBe(false);
    });

    it.each([
      ['1', true],
      ['true', true],
      ['0', false],
      ['false', false],
    ] as const)('PROMETHEUS_METRICS=%s → %s', (raw, expected) => {
      const config = loadConfig({ ...VALID, PROMETHEUS_METRICS: raw });
      expect(config.PROMETHEUS_METRICS).toBe(expected);
    });

    it('rejects PROMETHEUS_METRICS outside enum', () => {
      expect(() => loadConfig({ ...VALID, PROMETHEUS_METRICS: 'yes' })).toThrow(ValidationError);
      expect(() => loadConfig({ ...VALID, PROMETHEUS_METRICS: '2' })).toThrow(ValidationError);
    });

    it('SENTRY_DSN omitted is allowed (sentry disabled path)', () => {
      const config = loadConfig(VALID);
      expect(config.SENTRY_DSN).toBeUndefined();
    });

    it('SENTRY_DSN accepts any non-empty string (URL shape checked at init, not config)', () => {
      // We intentionally do NOT validate the DSN URL shape at the
      // config layer — the Sentry init helper performs the structural
      // check + raises ValidationError there. Keeps config schema
      // free of Sentry-specific URL semantics.
      const config = loadConfig({ ...VALID, SENTRY_DSN: 'https://key@host/123' });
      expect(config.SENTRY_DSN).toBe('https://key@host/123');
    });

    it.each(['development', 'staging', 'production', 'test'] as const)(
      'SENTRY_ENVIRONMENT=%s accepted',
      (env) => {
        const config = loadConfig({ ...VALID, SENTRY_ENVIRONMENT: env });
        expect(config.SENTRY_ENVIRONMENT).toBe(env);
      },
    );

    it('rejects unknown SENTRY_ENVIRONMENT value', () => {
      expect(() => loadConfig({ ...VALID, SENTRY_ENVIRONMENT: 'prod' })).toThrow(ValidationError);
    });

    it('GIT_SHA optional, accepted when non-empty', () => {
      const config = loadConfig({ ...VALID, GIT_SHA: 'abc1234' });
      expect(config.GIT_SHA).toBe('abc1234');
    });

    // Empty string must coerce to undefined (preprocess), NOT trigger
    // .min(1) rejection. The compose-prod overlay's GIT_SHA env-var
    // substitutes empty string when the operator's shell doesn't set
    // GIT_SHA (manual deploys). Without preprocess, the container
    // crash-loops at boot. C2.2 regression test (review pass 6 B.B-1).
    it('GIT_SHA empty string coerces to undefined, does not throw', () => {
      const config = loadConfig({ ...VALID, GIT_SHA: '' });
      expect(config.GIT_SHA).toBeUndefined();
    });
  });

  describe('PIKA_API_KEY (opt-in second queue provider)', () => {
    it('is undefined when unset, and its absence does NOT fail parsing', () => {
      // Pika is opt-in exactly like chat's GEMINI_API_KEY: a fal-only
      // deployment must boot with no pika env at all. If this ever
      // becomes required, every existing deployment crash-loops.
      const config = loadConfig(VALID);
      expect(config.PIKA_API_KEY).toBeUndefined();
      expect(() => loadConfig(VALID)).not.toThrow();
    });

    // Same class of bug as GIT_SHA's regression test above: a Compose
    // `${PIKA_API_KEY:-}` substitution yields '' when the operator's
    // shell doesn't set it. `.min(1).optional()` alone rejects '' —
    // optional() only catches undefined — so without the preprocess the
    // container crash-loops at boot on a var nobody meant to set.
    it('empty string coerces to undefined, does not throw', () => {
      const config = loadConfig({ ...VALID, PIKA_API_KEY: '' });
      expect(config.PIKA_API_KEY).toBeUndefined();
    });

    it('a real value is preserved verbatim (sent as-is in the X-API-Key header)', () => {
      const config = loadConfig({ ...VALID, PIKA_API_KEY: 'pk-live-AbC123_x/y+z=' });
      expect(config.PIKA_API_KEY).toBe('pk-live-AbC123_x/y+z=');
    });

    it('does not disturb the mandatory fields when present', () => {
      const config = loadConfig({ ...VALID, PIKA_API_KEY: 'pk-live-abc' });
      expect(config.FAL_API_KEY).toBe(VALID.FAL_API_KEY);
      expect(config.PIKA_BASE_URL).toBe('https://api.dev.pika.art');
    });
  });

  describe('PIKA_BASE_URL', () => {
    it("defaults to 'https://api.dev.pika.art' when unset", () => {
      // The only host Pika's OpenAPI document declares. Pinned because
      // a silent default change would point live traffic elsewhere.
      const config = loadConfig(VALID);
      expect(config.PIKA_BASE_URL).toBe('https://api.dev.pika.art');
    });

    it('default applies even when PIKA_API_KEY is set (no coupling between the two)', () => {
      const config = loadConfig({ ...VALID, PIKA_API_KEY: 'pk-live-abc' });
      expect(config.PIKA_BASE_URL).toBe('https://api.dev.pika.art');
    });

    it.each(['not-a-url', 'api.dev.pika.art', '/v1/generate', 'https://', 'http://?'])(
      'rejects malformed PIKA_BASE_URL=%j at boot — no on-the-fly fallback',
      (bad) => {
        // CLAUDE.md §11.1: an invalid env value must kill the process at
        // startup, never silently fall back to the default.
        expect(() => loadConfig({ ...VALID, PIKA_BASE_URL: bad })).toThrow(ValidationError);
      },
    );

    it("treats an explicitly-empty PIKA_BASE_URL='' as unset and applies the default", () => {
      // Empty-string → undefined preprocess, matching PIKA_API_KEY /
      // GEMINI_API_KEY / GIT_SHA. Without it `.default()` (which fires only
      // on undefined) would never run and a blank `PIKA_BASE_URL=` line in
      // .env would be a MALFORMED URL — turning a harmless empty assignment
      // into a boot crash-loop. This is NOT the on-the-fly fallback §11.1
      // forbids: '' carries no operator intent to express, whereas
      // 'not-a-url' does and still fails loudly above.
      expect(loadConfig({ ...VALID, PIKA_BASE_URL: '' }).PIKA_BASE_URL).toBe(
        'https://api.dev.pika.art',
      );
    });

    it('surrounding whitespace is accepted and kept verbatim (WHATWG URL trims it)', () => {
      // Documenting, not endorsing: z.string().url() delegates to
      // `new URL()`, which strips leading/trailing spaces before parsing —
      // so ` https://host ` passes validation, and Zod then hands back the
      // ORIGINAL string, spaces included. Harmless downstream (the
      // provider's own `new URL()` trims again), but it means the config
      // layer is not a whitespace normalizer. Pinned so a future `.trim()`
      // is a deliberate change rather than a silent one.
      const padded = ' https://api.dev.pika.art ';
      expect(loadConfig({ ...VALID, PIKA_BASE_URL: padded }).PIKA_BASE_URL).toBe(padded);
    });

    it('names PIKA_BASE_URL in the failure message', () => {
      try {
        loadConfig({ ...VALID, PIKA_BASE_URL: 'not-a-url' });
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
        expect((err as Error).message).toContain('PIKA_BASE_URL');
      }
    });

    it.each([
      'https://api.pika.art',
      'https://api.dev.pika.art/',
      'http://localhost:8080',
      'https://pika.internal.example:8443/api',
    ])('preserves a valid custom PIKA_BASE_URL=%j verbatim', (url) => {
      const config = loadConfig({ ...VALID, PIKA_BASE_URL: url });
      expect(config.PIKA_BASE_URL).toBe(url);
    });
  });
});
