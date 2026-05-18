import { type StorageProvider, validateImageMime } from '@ai-gateway/core';
import { ValidationError } from '@ai-gateway/shared';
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

export interface QueueImagesUploadRouteOptions {
  readonly storageProvider: StorageProvider;
  /**
   * Default fal API key from `config.FAL_API_KEY`. Storage uploads
   * always use the env default — per-project storage tokens are
   * out of Stage 6 scope (§9.4). DI wires this from `Config`.
   */
  readonly defaultFalApiKey: string;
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

  app.post('/images/upload', async (request, reply) => {
    const bytes = await readFileBytesOrThrow(request);

    // MIME validation. Throws ValidationError with structured cause —
    // the error plugin logs cause + emits the standard envelope.
    const mimeType = await validateImageMime(bytes);

    const result = await opts.storageProvider.upload({
      apiKey: opts.defaultFalApiKey,
      file: bytes,
      mimeType,
    });
    reply.code(200).send({
      url: result.url,
      provider: result.provider,
    });
  });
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
