import { ValidationError } from '@ai-gateway/shared';
import type { QueueProvider } from './types.js';

/**
 * Bounded set of queue providers the gateway can forward to. Widening
 * this is a deliberate act: every value here becomes a Prometheus label
 * value, a ClickHouse `provider` column value, and a Grafana series.
 */
export const QUEUE_PROVIDER_LABELS = ['fal', 'pika'] as const;
export type QueueProviderLabel = (typeof QUEUE_PROVIDER_LABELS)[number];

export function isQueueProviderLabel(value: string): value is QueueProviderLabel {
  return (QUEUE_PROVIDER_LABELS as readonly string[]).includes(value);
}

/**
 * Minimal shape of the per-request project context the registry needs.
 * Deliberately NOT `ProjectSummary` — the registry lives under
 * `providers/` and must not depend on the auth layer's DTO.
 */
export interface ProviderKeyContext {
  readonly falApiKey: string | null;
}

export interface ProviderBinding {
  readonly provider: QueueProvider;
  /** Env-configured key used when the project carries no override. */
  readonly defaultApiKey: string;
  /**
   * Per-project key override, when this provider supports one. fal does
   * (`projects.fal_api_key`); Pika deliberately does NOT for now — see
   * the class JSDoc on `ProviderRegistry`.
   */
  readonly resolveProjectKey?: (project: ProviderKeyContext) => string | null;
}

/**
 * Resolves `provider` → (client, API key) for the queue path.
 *
 * ## Why Pika has no per-project key
 *
 * fal's per-project override predates this and is load-bearing (projects
 * bill to their own fal accounts). Adding `projects.pika_api_key` would
 * mean widening `ProjectSummary`, which is cached in Redis under a
 * `.strict()` Zod schema in BOTH the api-key and JWT auth services.
 * During a rolling deploy an old replica reading a new replica's cache
 * entry would fail validation on the unknown key, delete the entry and
 * re-authenticate — a self-inflicted cache-miss storm on the hot path,
 * for a capability nobody has asked for. Env-only until a project
 * actually needs its own Pika account; the `resolveProjectKey` hook is
 * where it would slot in without touching call sites.
 */
export class ProviderRegistry {
  private readonly bindings: ReadonlyMap<string, ProviderBinding>;

  constructor(bindings: ReadonlyMap<string, ProviderBinding>) {
    // Copy before storing: the parameter is typed ReadonlyMap, but a caller
    // still holding the original Map could mutate it AFTER validation and
    // slip past the label / key checks below.
    const copied: ReadonlyMap<string, ProviderBinding> = new Map(bindings);
    if (copied.size === 0) {
      throw new ValidationError('ProviderRegistry: at least one provider binding is required');
    }
    for (const [label, binding] of copied) {
      if (!isQueueProviderLabel(label)) {
        throw new ValidationError(
          `ProviderRegistry: unknown provider label ${JSON.stringify(label)}`,
        );
      }
      if (binding.defaultApiKey.length === 0) {
        throw new ValidationError(`ProviderRegistry: ${label} defaultApiKey must be non-empty`);
      }
    }
    this.bindings = copied;
  }

  /** True when this deployment can serve `label`. */
  has(label: string): boolean {
    return this.bindings.has(label);
  }

  /** Provider labels this deployment serves, for logs and readiness output. */
  enabled(): QueueProviderLabel[] {
    return [...this.bindings.keys()].filter(isQueueProviderLabel);
  }

  /**
   * Looks up the client for `label`.
   *
   * Throws `ValidationError` (400) — NOT a provider error — when the
   * label is unknown or simply not enabled here. The client asked this
   * deployment for something it does not serve; retrying will not help,
   * and it is not an upstream failure. Keeping it a 4xx also keeps it
   * out of `gateway_submit_failed_total`, so a client typo cannot page
   * the on-call about a provider that is perfectly healthy.
   */
  get(label: string): ProviderBinding {
    const binding = this.bindings.get(label);
    if (!binding) {
      throw new ValidationError(
        `provider ${JSON.stringify(label)} is not enabled on this gateway (enabled: ${this.enabled().join(', ')})`,
      );
    }
    return binding;
  }

  /**
   * Resolves the API key to use for `label` on behalf of `project`.
   *
   * An EMPTY per-project override falls back to the default, not just a
   * null one: `projects.fal_api_key` is nullable `text` with no non-empty
   * constraint and `ProjectSummary.falApiKey` is a plain nullable string,
   * so `''` is representable end to end. Forwarding it would send an empty
   * credential upstream and surface as a confusing `ProviderAuthError`,
   * when the operator's intent ("no override") is unambiguous. Matches the
   * constructor, which already rejects an empty `defaultApiKey`.
   */
  resolveApiKey(label: string, project: ProviderKeyContext): string {
    const binding = this.get(label);
    const override = binding.resolveProjectKey?.(project);
    return override !== undefined && override !== null && override.length > 0
      ? override
      : binding.defaultApiKey;
  }
}

/**
 * Builds a single-`fal` registry from the pre-registry constructor
 * arguments. Exists so `QueueService` and `PollStaleJobsJob` keep their
 * old `{ provider, defaultFalApiKey }` options working unchanged — the
 * dispatch refactor stays additive and the existing unit tests keep
 * constructing exactly as they did.
 */
export function createFalOnlyRegistry(
  provider: QueueProvider,
  defaultFalApiKey: string,
): ProviderRegistry {
  return new ProviderRegistry(
    new Map([
      [
        'fal',
        {
          provider,
          defaultApiKey: defaultFalApiKey,
          resolveProjectKey: (project: ProviderKeyContext) => project.falApiKey,
        },
      ],
    ]),
  );
}
