import { ValidationError } from '@ai-gateway/shared';
import { fileTypeFromBuffer } from 'file-type';

/**
 * MIME allowlist for image uploads. Stage 6 — see ARCHITECTURE.md §9.2.
 *
 * Why these three:
 * - `image/jpeg` — universal, most common camera output.
 * - `image/png` — lossless + transparency, screenshots, generated art.
 * - `image/webp` — increasingly common from modern mobile cameras and
 *   server-side conversions. Smaller than jpeg/png at equivalent
 *   quality.
 *
 * NOT on the list:
 * - `image/gif` — animated. fal models don't accept animation as
 *   an input image, and shipping the first frame silently would
 *   surprise users.
 * - `image/svg+xml` — XML, parseable, executable in browsers. Out
 *   of scope for image-to-image models and a real security
 *   surface (XSS via svg refs, XXE).
 * - `image/heic` / `image/heif` — Apple-native; fal would need
 *   to convert. Forces clients to decode → re-encode as jpeg/png
 *   on their side, which is what they should do anyway.
 * - `image/avif`, `image/jxl` — niche; revisit when fal supports.
 */
export const ALLOWED_IMAGE_MIME_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;

export type AllowedImageMime = (typeof ALLOWED_IMAGE_MIME_TYPES)[number];

/**
 * Smallest plausibly-valid magic-bytes window. file-type's detection
 * for our allowed formats needs:
 *   - jpeg: 3 bytes (`FF D8 FF`)
 *   - png:  8 bytes (`89 50 4E 47 0D 0A 1A 0A`)
 *   - webp: 12 bytes (RIFF header `52 49 46 46 ?? ?? ?? ?? 57 45 42 50`)
 *
 * The 12 also acts as a cheap pre-DoS guard — a 0-byte or 4-byte
 * "file" is clearly not an image and we can reject without invoking
 * file-type at all.
 */
export const MIN_FILE_BYTES = 12;

/**
 * Cause payload shape attached to the thrown ValidationError. The
 * route's error plugin logs this via the structured cause serializer
 * (Stage 5 S2) so operators see exactly why a request was rejected.
 *
 * Security stance (per D1 §9.2 + the C4-skip docs commit): this
 * cause structure NEVER ends up in the response body — only in
 * logs. The client sees a generic VALIDATION error code; the
 * specific reason is operator-only.
 */
export type MimeValidationFailureCause =
  | {
      readonly reason: 'mime_not_allowed';
      /** What file-type detected; `'unknown'` if detection itself failed. */
      readonly detected: string;
      readonly allowed: readonly AllowedImageMime[];
    }
  | {
      readonly reason: 'too_small';
      readonly size: number;
      readonly minBytes: number;
    };

/**
 * Validates that `file` is one of the allowed image MIME types by
 * inspecting magic bytes (file-type library). NEVER trusts caller-
 * supplied Content-Type — that's the whole point of this validator;
 * the route layer must call this before forwarding bytes to fal.
 *
 * Returns the detected MIME as a literal-narrowed union on success.
 * Throws `ValidationError` with a structured `cause` on rejection.
 */
export async function validateImageMime(file: Uint8Array): Promise<AllowedImageMime> {
  if (file.byteLength < MIN_FILE_BYTES) {
    throw new ValidationError('Upload too small to be a valid image', {
      cause: {
        reason: 'too_small',
        size: file.byteLength,
        minBytes: MIN_FILE_BYTES,
      } satisfies MimeValidationFailureCause,
    });
  }

  // file-type can throw on malformed input (rare but observed on
  // truncated brotli-compressed payloads etc). Wrap defensively —
  // any throw is treated as "unknown mime", consistent with the
  // "no signature matched" outcome below.
  let detected: { mime: string } | undefined;
  try {
    detected = await fileTypeFromBuffer(file);
  } catch {
    detected = undefined;
  }

  const detectedMime = detected?.mime ?? 'unknown';
  if (!isAllowed(detectedMime)) {
    // Generic message — the error plugin returns `message` in the
    // response body, and the §9.2 stance is the client learns only
    // THAT the upload was rejected, not the detected type (don't
    // confirm to an attacker that their disguised .exe was sniffed
    // as e.g. application/x-msdownload). The detected MIME stays in
    // `cause`, which is operator-/log-only.
    throw new ValidationError('Upload is not an allowed image type', {
      cause: {
        reason: 'mime_not_allowed',
        detected: detectedMime,
        allowed: ALLOWED_IMAGE_MIME_TYPES,
      } satisfies MimeValidationFailureCause,
    });
  }
  return detectedMime;
}

function isAllowed(mime: string): mime is AllowedImageMime {
  return (ALLOWED_IMAGE_MIME_TYPES as readonly string[]).includes(mime);
}
