import { Writable } from 'node:stream';
import { ValidationError } from '@ai-gateway/shared';
import * as Sentry from '@sentry/node';
import type { Logger } from './logger.js';

// ===========================================================================
// Event-tag routing — see ARCHITECTURE.md §11.3 for the full table.
// ===========================================================================

/**
 * Bounded set of `event_tag` values emitted by application code. New
 * categories must be added here AND in the §11.3 routing table.
 *
 * Anything not in this set lands as `'unexpected'` — a code smell to
 * fix, not a runtime feature.
 */
export const KNOWN_EVENT_TAGS = [
  'provider_error',
  'provider_timeout',
  'auth_unexpected',
  'migration_failure',
  'shutdown_flush_failed',
  'validation_error',
  'rate_limit_block',
  'cache_corruption',
  'pricing_drift_lookup_miss',
  'reconcile_drift_significant',
  'job_failed',
  'unexpected',
] as const;
export type EventTag = (typeof KNOWN_EVENT_TAGS)[number];
const KNOWN_EVENT_TAG_SET = new Set<string>(KNOWN_EVENT_TAGS);

const FALLBACK_EVENT_TAG: EventTag = 'unexpected';

// ===========================================================================
// PII guards — strip sensitive headers + request bodies before send.
// ===========================================================================

/**
 * Headers stripped from every captured event. Case-insensitive — Sentry's
 * default integrations may already do this for some, but we never rely on
 * upstream defaults for security guarantees.
 */
const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'cookie',
  'set-cookie',
  'api-key',
  'x-api-key',
  'x-auth-token',
]);

const REDACTED = '[Redacted]';

/**
 * Sentry `beforeSend` — strips sensitive headers + request body from every
 * captured event. Runs INSIDE Sentry's pipeline so it covers events captured
 * via `Sentry.captureException` AND any captured via Sentry's auto-
 * instrumentation (HTTP integrations, etc).
 *
 * Idempotent and pure — receives the event, returns a (possibly-modified)
 * event. Returning `null` drops the event entirely; we never do that here.
 */
export function gatewayBeforeSend(event: Sentry.ErrorEvent): Sentry.ErrorEvent | null {
  if (event.request !== undefined) {
    const req = event.request;
    if (req.headers !== undefined) {
      // Header values may be `string | string[]` in some Sentry SDK
      // versions (Set-Cookie famously arrives as an array under
      // Node's http types). Preserve the original value shape on
      // redaction so future Sentry type tightening doesn't reject
      // a redacted-but-mis-typed header.
      const headers: Record<string, string | string[]> = {};
      for (const [key, value] of Object.entries(req.headers)) {
        const redactNeeded = SENSITIVE_HEADER_NAMES.has(key.toLowerCase());
        if (redactNeeded) {
          headers[key] = Array.isArray(value) ? value.map(() => REDACTED) : REDACTED;
        } else {
          headers[key] = value as string | string[];
        }
      }
      req.headers = headers as Record<string, string>;
    }
    // Request body is NEVER attached — prompts/uploads may carry PII per
    // CLAUDE.md §6.3. Explicit purge guards against future Sentry HTTP
    // integration starting to capture it by default.
    if ('data' in req) req.data = undefined;
    // QueryString may carry sensitive tokens in legacy clients — redact.
    if (req.query_string !== undefined) req.query_string = REDACTED;
  }
  return event;
}

// ===========================================================================
// DSN validation — fail-fast on malformed env, silent noop on empty.
// ===========================================================================

/**
 * Validates a Sentry DSN URL. Returns the parsed URL on success, throws
 * `ValidationError` on shape mismatch. Empty string / undefined → null
 * (treated as "Sentry disabled" — no init, no transport).
 *
 * Format per Sentry docs: `{scheme}://{public_key}@{host}/{project_id}`.
 * We don't try to dereference the host (no network at init); shape check
 * is enough to catch the most common typo class.
 */
export function validateSentryDsn(dsn: string | undefined): URL | null {
  if (dsn === undefined || dsn === '') return null;
  let parsed: URL;
  try {
    parsed = new URL(dsn);
  } catch (err) {
    throw new ValidationError(`SENTRY_DSN is not a valid URL: ${(err as Error).message}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new ValidationError(`SENTRY_DSN must use http(s) scheme, got: ${parsed.protocol}`);
  }
  if (parsed.username === '') {
    throw new ValidationError(
      'SENTRY_DSN must include a public key (user component): https://<KEY>@host/<project_id>',
    );
  }
  // Path must be /<projectId> — single non-empty segment. We strip
  // BOTH leading and trailing slashes so common operator-friendly
  // variants are accepted without raising a false positive:
  //   /123       → '123'  ✓
  //   /123/      → '123'  ✓  (trailing slash from copy-paste)
  //   //123//    → '123'  ✓  (defensive against multi-slash typos)
  //   /123/extra → '123/extra' ✗ (still rejected — multi-segment)
  const path = parsed.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  if (path === '' || path.includes('/')) {
    throw new ValidationError(`SENTRY_DSN must end in /<project_id>, got path: ${parsed.pathname}`);
  }
  return parsed;
}

// ===========================================================================
// init — boot the Sentry client; opt-out silently when DSN is empty.
// ===========================================================================

export interface InitSentryOptions {
  /**
   * Sentry DSN. Empty / undefined → no Sentry init, no event capture.
   * This is the explicit dev / staging-without-Sentry path (decision 2).
   */
  readonly dsn: string | undefined;
  /**
   * Required environment tag — gates dev events from prod queues in the
   * Sentry UI. Mirrors NODE_ENV at process boot; never a free-form string
   * (would explode tag cardinality there).
   */
  readonly environment: 'development' | 'staging' | 'production' | 'test';
  /**
   * Service tag attached to every event. One of `'gateway' | 'worker'`.
   * Operator filters the triage queue by this.
   */
  readonly service: 'gateway' | 'worker';
  /**
   * Optional release identifier (Stage 12 CI passes the git SHA). When
   * present, Sentry groups events by release for deploy-correlation.
   */
  readonly release?: string;
  /**
   * Allow tests to inject the Sentry namespace. Production code uses the
   * default (the real `@sentry/node` import). Type-checked enough to keep
   * mocks honest.
   */
  readonly sentry?: Pick<typeof Sentry, 'init' | 'close' | 'setTag'>;
}

export interface SentryHandle {
  /** `true` when DSN was provided and Sentry is actively capturing. */
  readonly enabled: boolean;
  /**
   * Flush pending events + tear down the transport. Called from the
   * shutdown chain (gateway onClose / worker gracefulShutdown). 2s
   * timeout matches Sentry's default — pending HTTP requests get a
   * fair chance to drain without blocking the deploy.
   */
  close(timeoutMs?: number): Promise<void>;
}

const NOOP_SENTRY_HANDLE: SentryHandle = {
  enabled: false,
  close: () => Promise.resolve(),
};

/**
 * Initializes Sentry once at process boot.
 *
 * Two control paths:
 *
 * - **DSN empty / undefined** → returns a noop handle. No `Sentry.init`
 *   call, no events captured. This is the documented dev / staging-without-
 *   sentry default (decision 2). Callers can wire the transport
 *   unconditionally and the no-DSN path silently does nothing.
 *
 * - **DSN non-empty** → validates shape (fail-fast `ValidationError` on
 *   typo), then calls `Sentry.init` with the mandatory `service` +
 *   `environment` tags + the gateway `beforeSend` hook. Returns a handle
 *   whose `close()` awaits `Sentry.close()` to flush pending events.
 *
 * Per §11.3 — every Sentry init MUST set the `service` and `environment`
 * tags so the routing rules in Alertmanager / Sentry projects can branch
 * correctly. Service-default tags ride on every event.
 */
export function initSentry(opts: InitSentryOptions): SentryHandle {
  const dsn = opts.dsn;
  if (dsn === undefined || dsn === '') {
    return NOOP_SENTRY_HANDLE;
  }
  // Throws ValidationError on malformed shape — surfaces as a Zod-style
  // config failure at boot, exactly like every other env-required check.
  validateSentryDsn(dsn);

  const sentry = opts.sentry ?? Sentry;
  sentry.init({
    dsn,
    environment: opts.environment,
    release: opts.release,
    beforeSend: gatewayBeforeSend,
    // PII guards (decision 2 from D1 § C5 reminders + §11.3 PII guards).
    sendDefaultPii: false,
  });
  sentry.setTag('service', opts.service);

  return {
    enabled: true,
    close: (timeoutMs = 2000) => sentry.close(timeoutMs).then(() => undefined),
  };
}

// ===========================================================================
// Pino destination stream — capture error+/fatal logs into Sentry.
// ===========================================================================

/**
 * Pino → Sentry mapping (minimal — we only capture error + fatal).
 *
 * Pino numeric levels:
 *   - 10 trace
 *   - 20 debug
 *   - 30 info
 *   - 40 warn
 *   - 50 error
 *   - 60 fatal
 */
const PINO_LEVEL_ERROR = 50;

const PINO_LEVEL_TO_SENTRY_LEVEL: Record<number, Sentry.SeverityLevel> = {
  50: 'error',
  60: 'fatal',
};

export interface SentryPinoStreamOptions {
  /**
   * Sentry namespace — test injection point. Production code passes
   * undefined and the module uses the real `@sentry/node`.
   */
  readonly sentry?: Pick<typeof Sentry, 'captureException' | 'captureMessage' | 'withScope'>;
  /**
   * Optional pre-emptive disable flag (e.g. when DSN was empty). When
   * true, the stream is a pure /dev/null sink — pino still writes to it
   * but nothing reaches Sentry. Saves the JSON.parse overhead on the
   * hot log path.
   */
  readonly disabled?: boolean;
  /**
   * Optional logger for stream-internal failures (malformed log line,
   * Sentry capture threw). Used at warn level only — failures here
   * must NOT crash the host process.
   */
  readonly logger?: Logger;
}

/**
 * Creates a Writable stream that pino's `multistream` can write to.
 *
 * Each pino log record arrives as one NDJSON line. We parse it, drop
 * everything below `error` level, then:
 *   - Pull the `eventTag` field. Map unknown values to `'unexpected'`.
 *   - Pull the `err` field (pino auto-serializes Error instances onto it).
 *   - Open a Sentry scope, set `event_tag` + any additional context tags,
 *     then call `captureException(err)` or `captureMessage(msg, level)`.
 *
 * Stream errors are NEVER allowed to crash the host — Sentry capture
 * failures are themselves caught and logged at warn (no infinite loop).
 *
 * This is the pino "destination" pattern, not the worker-thread
 * "transport" pattern — same-process, lowest latency, simplest tests.
 */
export function createSentryPinoStream(opts: SentryPinoStreamOptions = {}): Writable {
  const sentry = opts.sentry ?? Sentry;
  const disabled = opts.disabled ?? false;
  const logger = opts.logger;

  return new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      if (disabled) {
        callback();
        return;
      }
      const line = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      // Pino may write multiple records concatenated by '\n' under load.
      for (const raw of line.split('\n')) {
        if (raw.trim() === '') continue;
        try {
          forwardOne(raw, sentry, logger);
        } catch (err) {
          // Capture failures must NOT propagate — they'd crash the host
          // logger. Log at warn so operators can spot a misconfigured
          // Sentry setup.
          logger?.warn(
            { err, source: 'sentry-pino-stream' },
            'sentry: failed to forward log record',
          );
        }
      }
      callback();
    },
  });
}

function forwardOne(
  raw: string,
  sentry: Pick<typeof Sentry, 'captureException' | 'captureMessage' | 'withScope'>,
  logger: Logger | undefined,
): void {
  let record: PinoLogRecord;
  try {
    record = JSON.parse(raw) as PinoLogRecord;
  } catch {
    logger?.warn({ source: 'sentry-pino-stream' }, 'sentry: malformed log record (skipped)');
    return;
  }

  const level = typeof record.level === 'number' ? record.level : 0;
  if (level < PINO_LEVEL_ERROR) return;

  const severityLevel = PINO_LEVEL_TO_SENTRY_LEVEL[level] ?? 'error';

  // event_tag → mapped to a Sentry tag. Unknown values fall back to
  // `'unexpected'` so triage routing always has a defined bucket.
  const rawTag = typeof record.eventTag === 'string' ? record.eventTag : undefined;
  const eventTag: EventTag =
    rawTag !== undefined && KNOWN_EVENT_TAG_SET.has(rawTag)
      ? (rawTag as EventTag)
      : FALLBACK_EVENT_TAG;

  sentry.withScope((scope) => {
    scope.setTag('event_tag', eventTag);
    // Pino conventional `err` field is the structured error. Forward
    // bounded context fields to Sentry's `extra` block — these are
    // NOT searchable as tags (cardinality discipline) but ARE visible
    // on the event detail page for forensics.
    const extras = extractExtras(record);
    if (extras !== null) {
      scope.setContext('pino', extras);
    }

    if (record.err !== undefined) {
      const err = inflateError(record.err);
      sentry.captureException(err);
      return;
    }
    // No structured Error — synthesize a message capture instead.
    const msg = typeof record.msg === 'string' ? record.msg : 'log event';
    sentry.captureMessage(msg, severityLevel);
  });
}

/** Minimal pino log record shape we care about. */
interface PinoLogRecord {
  level?: number;
  msg?: string;
  err?: { type?: string; message?: string; stack?: string; cause?: unknown };
  cause?: unknown;
  eventTag?: string;
  [key: string]: unknown;
}

/** Inflate pino's serialized error back into a real Error for Sentry. */
function inflateError(serialized: PinoLogRecord['err']): Error {
  if (serialized === undefined) return new Error('unknown');
  const message = serialized.message ?? 'unknown';
  const err = new Error(message);
  if (serialized.type !== undefined) err.name = serialized.type;
  if (serialized.stack !== undefined) err.stack = serialized.stack;
  // Preserve cause chain — pino's std serializer puts the inner error
  // recursively under `cause`. The Sentry SDK walks the chain at
  // capture time when ES2022 `Error.cause` is set.
  if (serialized.cause !== undefined) {
    // ES2022 `Error.cause` is typed `unknown` — a precise intersection
    // assignment avoids `any` (CLAUDE.md §4.1) without a TODO.
    (err as Error & { cause?: unknown }).cause = serialized.cause;
  }
  return err;
}

/**
 * Extract bounded context fields from a pino record for Sentry's
 * non-tag `extra`/`context` block. Skips known noise (`level`, `time`,
 * pid/hostname). The result is `null` when nothing useful remains.
 */
function extractExtras(record: PinoLogRecord): Record<string, unknown> | null {
  const SKIP = new Set(['level', 'time', 'pid', 'hostname', 'msg', 'err', 'eventTag']);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (SKIP.has(k)) continue;
    out[k] = v;
  }
  return Object.keys(out).length === 0 ? null : out;
}
