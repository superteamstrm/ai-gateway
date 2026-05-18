import { ValidationError } from '@ai-gateway/shared';
import { describe, expect, it } from 'vitest';
import { loadConfig } from './config.js';

const VALID = {
  FAL_API_KEY: 'key-id:secret',
  POSTGRES_URL: 'postgres://gateway:gateway@localhost:5432/gateway',
  REDIS_URL: 'redis://localhost:6379/0',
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
        loadConfig({ POSTGRES_URL: VALID.POSTGRES_URL, REDIS_URL: VALID.REDIS_URL });
        expect.fail('expected throw');
      } catch (err) {
        expect(err).toBeInstanceOf(ValidationError);
        expect((err as Error).message).toContain('FAL_API_KEY');
      }
    });
  });

  describe('POSTGRES_URL / REDIS_URL (mandatory)', () => {
    it('rejects missing POSTGRES_URL', () => {
      const { POSTGRES_URL: _, ...rest } = VALID;
      expect(() => loadConfig(rest)).toThrow(ValidationError);
    });

    it('rejects missing REDIS_URL', () => {
      const { REDIS_URL: _, ...rest } = VALID;
      expect(() => loadConfig(rest)).toThrow(ValidationError);
    });

    it('rejects POSTGRES_URL that is not a valid URL', () => {
      expect(() => loadConfig({ ...VALID, POSTGRES_URL: 'not-a-url' })).toThrow(ValidationError);
    });

    it('rejects REDIS_URL that is not a valid URL', () => {
      expect(() => loadConfig({ ...VALID, REDIS_URL: 'not-a-url' })).toThrow(ValidationError);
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
});
