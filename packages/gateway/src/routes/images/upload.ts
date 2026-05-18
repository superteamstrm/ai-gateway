import {
  type AuthSource,
  type MetricsRecorder,
  type StorageProvider,
  noopMetricsRecorder,
  validateImageMime,
} from '@ai-gateway/core';
import { AppError, ValidationError } from '@ai-gateway/shared';
import fastifyMultipart from '@fastify/multipart';
import type { FastifyInstance, FastifyRequest } from 'fastify';

/**
 * Strict multipart limits per ARCHITECTURE.md §6.5. Any violation
 * surfaces as 400 VALIDATION via the existing error plugin (with
 * the rejection reason in cause / log payload — NEVER in response
 * body per §10.5 contract).
 *
 * Primary semantic limits:
 * - `fileSize: 20 MB` — caps individual file part.
 * - `files: 1`        — exactly one file part allowed.
 * - `fields: 0`       — no extra text fields. A client adding
 *                       `?debug=1` next to the file gets a 400,
 *                       not silently ignored.
 * - `parts: 1`        — overall part count. Belt + suspenders
 *                       with `files: 1` + `fields: 0`.
 *
 * Defense-in-depth pre-DoS limits — bound parser memory before
 * the iteration in `readFileBytesOrThrow` even runs:
 * - `headerPairs: 10`   — per-part header count (Content-Disposition
 *                         + Content-Type is 2; 10 leaves slack for
 *                         encoding / charset headers but rejects
 *                         "header bomb" attacks that send hundreds
 *                         of headers to exhaust busboy's parser).
 * - `fieldNameSize: 100`— max bytes in a field's `name=` value.
 *                         Real field names are short identifiers
 *                         ("file", "filename"); long names indicate
 *                         malicious crafting.
 * - `fieldSize: 1024`   — max bytes per text field. We reject ALL
 *                         text fields via `fields: 0` anyway; this
 *                         caps the buffer busboy allocates BEFORE
 *                         our reject fires.
 */
const MULTIPART_LIMITS = {
  fileSize: 20 * 1024 * 1024,
  files: 1,
  fields: 0,
  parts: 1,
  headerPairs: 10,
  fieldNameSize: 100,
  fieldSize: 1024,
} as const;

/**
 * `status` label for `gateway_upload_total`. Bounded enum per
 * MetricsRecorder cardinality discipline.
 *
 * - `success`  → fal accepted the upload (200 + access_url).
 * - `rejected` → we refused before forwarding to fal (multipart
 *                limit, MIME validation, no file part). Operator
 *                reason lives in the structured log payload, not
 *                in the metric label.
 * - `fail`     → forwarded to fal, but the call failed (provider
 *                auth, 5xx, timeout, network). Distinct from
 *                rejected because the cost shape is different —
 *                fal observability needs to know our side rejected
 *                vs their side failed.
 */
type UploadStatus = 'success' | 'fail' | 'rejected';

export interface QueueImagesUploadRouteOptions {
  readonly storageProvider: StorageProvider;
  /**
   * Default fal API key from `config.FAL_API_KEY`. Storage uploads
   * always use the env default — per-project storage tokens are
   * out of Stage 6 scope (§9.4). DI wires this from `Config`.
   */
  readonly defaultFalApiKey: string;
  /**
   * Metrics recorder. Defaults to noop. Stage 11 wires Prometheus.
   * Emits `gateway_upload_total{provider, status, auth_source}`,
   * `gateway_upload_bytes{provider}`, and
   * `gateway_upload_duration_seconds{provider}` per ARCHITECTURE.md
   * §11.2.
   */
  readonly metrics?: MetricsRecorder;
}

/**
 * Registers `POST /v1/images/upload`. Body limit is enforced by
 * `@fastify/multipart` (scoped to this scope only — global stays
 * at the 1MB default for other routes).
 *
 * Two-phase rejection:
 *   1. Multipart structure violations (size, files count, fields,
 *      parts) → fastify-multipart throws → mapped to 400 here.
 *   2. MIME validation on the assembled bytes → throws
 *      ValidationError from `validateImageMime` → standard envelope.
 *
 * No DB write — fal storage manages the blob lifecycle (§9.4).
 */
export async function registerQueueImagesUploadRoute(
  app: FastifyInstance,
  opts: QueueImagesUploadRouteOptions,
): Promise<void> {
  await app.register(fastifyMultipart, {
    limits: MULTIPART_LIMITS,
    // throwFileSizeLimit triggers a typed error on fileSize breach
    // that we map to ValidationError. Default is true; spelled out
    // here so a future plugin update that flips the default doesn't
    // silently change behavior.
    throwFileSizeLimit: true,
  });
  const metrics = opts.metrics ?? noopMetricsRecorder;
  const PROVIDER_LABEL = 'fal';

  app.post('/images/upload', async (request, reply) => {
    const start = Date.now();
    const authSource: AuthSource = request.authContext.source;

    let bytes: Uint8Array;
    let mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
    try {
      bytes = await readFileBytesOrThrow(request);
      mimeType = await validateImageMime(bytes);
    } catch (err) {
      // ANY pre-provider rejection (multipart limit, MIME, missing
      // file) counts as `status: 'rejected'` — distinguishes "our
      // side refused" from "fal failed". Rejection reason is in
      // the structured cause, NOT in the metric label (cardinality
      // — would grow with every new reason we ever add).
      metrics.inc('gateway_upload_total', {
        provider: PROVIDER_LABEL,
        status: 'rejected',
        auth_source: authSource,
      });
      throw err;
    }

    // Bytes accepted on our side. Anything that throws past this
    // point is `status: 'fail'` (provider error). On success,
    // counter ticks 'success' + histograms observe bytes/duration.
    try {
      const result = await opts.storageProvider.upload({
        apiKey: opts.defaultFalApiKey,
        file: bytes,
        mimeType,
      });
      const durationSec = Math.max(0, (Date.now() - start) / 1000);
      metrics.inc('gateway_upload_total', {
        provider: PROVIDER_LABEL,
        status: 'success',
        auth_source: authSource,
      });
      // Histograms are provider-only — same discipline as
      // gateway_request_duration_seconds (Stage 5 S9): rate
      // breakdowns by auth_source live on the counter; the
      // distribution doesn't need to multiply buckets per auth
      // path.
      metrics.observe('gateway_upload_bytes', bytes.byteLength, {
        provider: PROVIDER_LABEL,
      });
      metrics.observe('gateway_upload_duration_seconds', durationSec, {
        provider: PROVIDER_LABEL,
      });
      reply.code(200).send({
        url: result.url,
        provider: result.provider,
      });
    } catch (err) {
      // Provider failure → status='fail'. AppError subclasses
      // (ProviderAuthError, ProviderUnavailableError, TimeoutError)
      // surface via the error plugin with the right code. Anything
      // else gets 500 INTERNAL_ERROR and we still tick the counter
      // so the rate metric reflects the real failure surface.
      metrics.inc('gateway_upload_total', {
        provider: PROVIDER_LABEL,
        status: classifyFailure(err),
        auth_source: authSource,
      });
      throw err;
    }
  });
}

/**
 * Most post-provider errors are honest failures (`fail`), but a
 * provider that returned a ValidationError (e.g. fal 422 on a
 * tiny detail we didn't catch on our side) is still a rejection
 * from the user's perspective — counter should reflect "we
 * couldn't store this", not "the server is broken". This is a
 * narrow path; the common case is `fail`.
 */
function classifyFailure(err: unknown): UploadStatus {
  if (err instanceof ValidationError) return 'rejected';
  if (err instanceof AppError) return 'fail';
  return 'fail';
}

/**
 * Drains every multipart part with explicit enforcement: exactly
 * one file part, zero non-file fields. Iterating the full part
 * stream is what guarantees error capture — `request.file()`
 * alone returns the first file and lets busboy throw limit errors
 * asynchronously after the handler returns (which becomes a 500
 * via Fastify's unhandled-error path, not our intended 400).
 *
 * Any multipart parse error or limit violation here maps to
 * ValidationError → 400 → standard envelope. Cause carries the
 * underlying busboy/multipart code for operator triage.
 *
 * ### INVARIANT
 *
 * MUST be called inside a Fastify HANDLER, not a preHandler or any
 * onRequest hook. Multipart parsing consumes the request body
 * stream — once drained, the bytes are gone. preHandler hooks run
 * before the handler can re-read them; routing decisions or
 * additional auth checks that need the body must be expressible
 * inside the handler itself.
 *
 * The auth plugin (Stage 2) only reads `request.headers.authorization`,
 * so it composes correctly with this handler. Any future middleware
 * that wants to inspect the body MUST be aware of this invariant.
 */
async function readFileBytesOrThrow(request: FastifyRequest): Promise<Uint8Array> {
  let firstFileBytes: Uint8Array | null = null;

  try {
    for await (const part of request.parts()) {
      if (part.type === 'file') {
        if (firstFileBytes !== null) {
          throw new ValidationError('Upload accepts only one file part', {
            cause: { reason: 'too_many_files' },
          });
        }
        const buf = await part.toBuffer();
        firstFileBytes = new Uint8Array(buf);
      } else {
        // Any non-file part (text field) is a violation of the
        // strict `fields: 0` policy. Reject explicitly — don't
        // wait for busboy to fire its async limit error.
        throw new ValidationError('Upload does not accept extra form fields', {
          cause: { reason: 'extra_fields', name: part.fieldname },
        });
      }
    }
  } catch (err) {
    throw asMultipartValidationError(err);
  }

  if (firstFileBytes === null) {
    throw new ValidationError('Upload requires a `file` part', {
      cause: { reason: 'no_file_part' },
    });
  }
  return firstFileBytes;
}

function asMultipartValidationError(err: unknown): ValidationError {
  if (err instanceof ValidationError) return err;
  // @fastify/multipart's typed errors expose a `code` like
  // FST_REQ_FILE_TOO_LARGE / FST_FILES_LIMIT / FST_PARTS_LIMIT /
  // FST_FIELDS_LIMIT. Preserve it in cause so operators can
  // distinguish which limit fired in logs without exposing the
  // code to clients (envelope stays generic VALIDATION per
  // §10.5).
  const code = (err as { code?: string } | null)?.code ?? null;
  return new ValidationError('Invalid multipart upload', {
    cause: { reason: 'multipart_invalid', code, err },
  });
}
