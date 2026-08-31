import { ProviderError, ValidationError } from '@ai-gateway/shared';
import { describe, expect, it } from 'vitest';
import {
  type ProviderBinding,
  type ProviderKeyContext,
  ProviderRegistry,
  QUEUE_PROVIDER_LABELS,
  createFalOnlyRegistry,
  isQueueProviderLabel,
} from './registry.js';
import type { QueueProvider } from './types.js';

/**
 * Unit tests for the provider registry. Pure — no HTTP, no DB. The
 * registry only ever hands a `QueueProvider` back by identity, so the
 * stubs below throw if anything actually calls them.
 */

function notCalled(): never {
  throw new ValidationError('stub provider must not be invoked by the registry');
}

/** Distinguishable provider instances — these tests compare by identity. */
function stubProvider(): QueueProvider {
  return { submit: notCalled, pollStatus: notCalled, fetchResult: notCalled };
}

const FAL_PROVIDER = stubProvider();
const PIKA_PROVIDER = stubProvider();

function falBinding(overrides: Partial<ProviderBinding> = {}): ProviderBinding {
  return {
    provider: FAL_PROVIDER,
    defaultApiKey: 'env-fal-key',
    resolveProjectKey: (project: ProviderKeyContext) => project.falApiKey,
    ...overrides,
  };
}

/** Pika is env-only on purpose — no `resolveProjectKey` hook wired. */
function pikaBinding(overrides: Partial<ProviderBinding> = {}): ProviderBinding {
  return { provider: PIKA_PROVIDER, defaultApiKey: 'env-pika-key', ...overrides };
}

function falOnly(): ProviderRegistry {
  return new ProviderRegistry(new Map([['fal', falBinding()]]));
}

function bothProviders(): ProviderRegistry {
  return new ProviderRegistry(
    new Map([
      ['fal', falBinding()],
      ['pika', pikaBinding()],
    ]),
  );
}

const PROJECT_WITH_OVERRIDE: ProviderKeyContext = { falApiKey: 'project-fal-key' };
const PROJECT_WITHOUT_OVERRIDE: ProviderKeyContext = { falApiKey: null };

describe('QUEUE_PROVIDER_LABELS', () => {
  it('is the closed set of labels — widening it widens Prometheus/ClickHouse cardinality', () => {
    expect([...QUEUE_PROVIDER_LABELS]).toEqual(['fal', 'pika']);
  });
});

describe('isQueueProviderLabel', () => {
  it.each(['fal', 'pika'])('accepts %s', (label) => {
    expect(isQueueProviderLabel(label)).toBe(true);
  });

  it.each(['', ' ', 'fal ', ' fal', 'FAL', 'Pika', 'replicate', 'gemini', 'jobs', 'uploads'])(
    'rejects %s',
    (label) => {
      expect(isQueueProviderLabel(label)).toBe(false);
    },
  );

  it('rejects prototype keys that a Map would otherwise answer for', () => {
    expect(isQueueProviderLabel('constructor')).toBe(false);
    expect(isQueueProviderLabel('__proto__')).toBe(false);
    expect(isQueueProviderLabel('toString')).toBe(false);
  });
});

describe('ProviderRegistry constructor', () => {
  it('rejects an empty binding map', () => {
    expect(() => new ProviderRegistry(new Map())).toThrow(ValidationError);
    expect(() => new ProviderRegistry(new Map())).toThrow(/at least one provider binding/);
  });

  it('rejects an unknown provider label', () => {
    expect(() => new ProviderRegistry(new Map([['replicate', falBinding()]]))).toThrow(
      ValidationError,
    );
    expect(() => new ProviderRegistry(new Map([['replicate', falBinding()]]))).toThrow(
      /unknown provider label "replicate"/,
    );
  });

  it('rejects an unknown label even when a valid one is also bound', () => {
    expect(
      () =>
        new ProviderRegistry(
          new Map([
            ['fal', falBinding()],
            ['gemini', pikaBinding()],
          ]),
        ),
    ).toThrow(/unknown provider label "gemini"/);
  });

  it('rejects an empty defaultApiKey — a blank env var must not boot silently', () => {
    expect(
      () => new ProviderRegistry(new Map([['fal', falBinding({ defaultApiKey: '' })]])),
    ).toThrow(ValidationError);
    expect(
      () => new ProviderRegistry(new Map([['pika', pikaBinding({ defaultApiKey: '' })]])),
    ).toThrow(/pika defaultApiKey must be non-empty/);
  });

  it('accepts a binding with no resolveProjectKey hook', () => {
    expect(() => new ProviderRegistry(new Map([['pika', pikaBinding()]]))).not.toThrow();
  });

  it('surfaces construction problems as 400s, not 5xx', () => {
    let caught: unknown;
    try {
      new ProviderRegistry(new Map());
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ValidationError);
    expect((caught as ValidationError).statusCode).toBe(400);
  });
});

describe('ProviderRegistry.has', () => {
  it('is true only for bound labels', () => {
    const registry = falOnly();

    expect(registry.has('fal')).toBe(true);
    expect(registry.has('pika')).toBe(false);
  });

  it('is true for every bound label on a multi-provider deployment', () => {
    const registry = bothProviders();

    expect(registry.has('fal')).toBe(true);
    expect(registry.has('pika')).toBe(true);
  });

  it.each(['replicate', 'FAL', '', 'toString', '__proto__'])(
    'is false for junk label %s',
    (label) => {
      expect(bothProviders().has(label)).toBe(false);
    },
  );
});

describe('ProviderRegistry.enabled', () => {
  it('lists the single provider of a fal-only deployment', () => {
    expect(falOnly().enabled()).toEqual(['fal']);
  });

  it('lists every bound provider in binding order', () => {
    expect(bothProviders().enabled()).toEqual(['fal', 'pika']);
    expect(
      new ProviderRegistry(
        new Map([
          ['pika', pikaBinding()],
          ['fal', falBinding()],
        ]),
      ).enabled(),
    ).toEqual(['pika', 'fal']);
  });
});

describe('ProviderRegistry.get', () => {
  it('returns the binding for a bound label', () => {
    const registry = bothProviders();

    expect(registry.get('fal').provider).toBe(FAL_PROVIDER);
    expect(registry.get('pika').provider).toBe(PIKA_PROVIDER);
  });

  it('throws ValidationError for a provider this deployment does not serve', () => {
    expect(() => falOnly().get('pika')).toThrow(ValidationError);
  });

  it('is a 4xx, not a 5xx — a client typo must not page the on-call', () => {
    // Load-bearing: a fal-only deployment asked for pika is a client
    // mistake, not an upstream failure. A ProviderError here would land
    // in gateway_submit_failed_total and wake somebody up for nothing.
    let caught: unknown;
    try {
      falOnly().get('pika');
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(ValidationError);
    expect(caught).not.toBeInstanceOf(ProviderError);
    expect((caught as ValidationError).statusCode).toBe(400);
    expect((caught as ValidationError).code).toBe('VALIDATION');
  });

  it('names the requested provider and the enabled ones in the message', () => {
    expect(() => falOnly().get('pika')).toThrow(/provider "pika" is not enabled on this gateway/);
    expect(() => falOnly().get('pika')).toThrow(/\(enabled: fal\)/);
  });

  it('lists every enabled provider when more than one is bound', () => {
    expect(() => bothProviders().get('replicate')).toThrow(/\(enabled: fal, pika\)/);
  });

  it('throws for a label that is not a queue provider at all', () => {
    expect(() => bothProviders().get('gemini')).toThrow(ValidationError);
    expect(() => bothProviders().get('')).toThrow(ValidationError);
  });

  it('does not resolve inherited Object.prototype keys', () => {
    expect(() => bothProviders().get('toString')).toThrow(ValidationError);
    expect(() => bothProviders().get('constructor')).toThrow(ValidationError);
  });
});

describe('ProviderRegistry.resolveApiKey', () => {
  it('returns the per-project override when the resolver yields one', () => {
    expect(falOnly().resolveApiKey('fal', PROJECT_WITH_OVERRIDE)).toBe('project-fal-key');
  });

  it('falls back to defaultApiKey when the resolver yields null', () => {
    expect(falOnly().resolveApiKey('fal', PROJECT_WITHOUT_OVERRIDE)).toBe('env-fal-key');
  });

  it('falls back to defaultApiKey when the binding has no resolver at all (pika, env-only)', () => {
    const registry = bothProviders();

    expect(registry.resolveApiKey('pika', PROJECT_WITH_OVERRIDE)).toBe('env-pika-key');
    expect(registry.resolveApiKey('pika', PROJECT_WITHOUT_OVERRIDE)).toBe('env-pika-key');
  });

  it('never leaks one provider key into another provider', () => {
    const registry = bothProviders();

    expect(registry.resolveApiKey('fal', PROJECT_WITH_OVERRIDE)).toBe('project-fal-key');
    expect(registry.resolveApiKey('pika', PROJECT_WITH_OVERRIDE)).toBe('env-pika-key');
  });

  it('passes the project context through to the resolver verbatim', () => {
    const seen: ProviderKeyContext[] = [];
    const registry = new ProviderRegistry(
      new Map([
        [
          'fal',
          falBinding({
            resolveProjectKey: (project) => {
              seen.push(project);
              return project.falApiKey;
            },
          }),
        ],
      ]),
    );

    registry.resolveApiKey('fal', PROJECT_WITH_OVERRIDE);

    expect(seen).toEqual([PROJECT_WITH_OVERRIDE]);
  });

  it('throws ValidationError for an unbound label, same as get()', () => {
    expect(() => falOnly().resolveApiKey('pika', PROJECT_WITHOUT_OVERRIDE)).toThrow(
      ValidationError,
    );
    expect(() => falOnly().resolveApiKey('pika', PROJECT_WITHOUT_OVERRIDE)).toThrow(
      /\(enabled: fal\)/,
    );
  });
});

describe('createFalOnlyRegistry', () => {
  it('binds exactly one provider, under the fal label', () => {
    const registry = createFalOnlyRegistry(FAL_PROVIDER, 'env-fal-key');

    expect(registry.enabled()).toEqual(['fal']);
    expect(registry.has('fal')).toBe(true);
    expect(registry.has('pika')).toBe(false);
  });

  it('returns the provider instance it was given', () => {
    expect(createFalOnlyRegistry(FAL_PROVIDER, 'env-fal-key').get('fal').provider).toBe(
      FAL_PROVIDER,
    );
  });

  it('resolves project.falApiKey when the project carries an override', () => {
    // Back-compat path: this is the `project.falApiKey ?? env` rule
    // QueueService and PollStaleJobsJob relied on before the registry.
    expect(
      createFalOnlyRegistry(FAL_PROVIDER, 'env-fal-key').resolveApiKey(
        'fal',
        PROJECT_WITH_OVERRIDE,
      ),
    ).toBe('project-fal-key');
  });

  it('falls back to the default key when the project has none', () => {
    expect(
      createFalOnlyRegistry(FAL_PROVIDER, 'env-fal-key').resolveApiKey(
        'fal',
        PROJECT_WITHOUT_OVERRIDE,
      ),
    ).toBe('env-fal-key');
  });

  it('answers a pika request with a 400 on a fal-only deployment', () => {
    expect(() => createFalOnlyRegistry(FAL_PROVIDER, 'env-fal-key').get('pika')).toThrow(
      ValidationError,
    );
  });

  it('rejects an empty default key', () => {
    expect(() => createFalOnlyRegistry(FAL_PROVIDER, '')).toThrow(ValidationError);
  });
});
