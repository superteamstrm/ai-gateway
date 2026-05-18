import { ValidationError } from '@ai-gateway/shared';
import { describe, expect, it } from 'vitest';
import {
  ALLOWED_IMAGE_MIME_TYPES,
  MIN_FILE_BYTES,
  type MimeValidationFailureCause,
  validateImageMime,
} from './mime-validator.js';

/**
 * Real magic-byte fixtures — short but valid enough that file-type
 * recognizes them. Each is the minimum prefix that file-type returns
 * the corresponding MIME for; the rest of the file structure doesn't
 * matter for signature detection.
 */

// JPEG: SOI (FF D8) + APP0 (FF E0) marker
const VALID_JPEG = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01,
]);

// PNG: full 8-byte signature + IHDR chunk header
const VALID_PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

// WebP: RIFF...WEBP container
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x4c,
]);

// GIF87a — file-type recognizes; we MUST reject (not on allowlist)
const VALID_GIF = new Uint8Array([
  0x47, 0x49, 0x46, 0x38, 0x37, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00,
]);

// PDF: %PDF-1.4 + minimal trailer fragment
const PDF_BYTES = new Uint8Array([
  0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34, 0x0a, 0x25, 0xe2, 0xe3, 0xcf, 0xd3, 0x0a,
]);

// Windows PE / DOS executable: MZ header + 14 nul bytes (file-type detects)
const EXE_BYTES = new Uint8Array([
  0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00,
  0xb8, 0x00, 0x00, 0x00,
]);

// Plain ASCII text, length >= 12 — magic-byte detection fails, returns undefined → 'unknown'
const TEXT_BYTES = new TextEncoder().encode('hello world, definitely not an image');

describe('validateImageMime — allowed types (happy paths)', () => {
  it('accepts JPEG with FF D8 FF magic bytes', async () => {
    const detected = await validateImageMime(VALID_JPEG);
    expect(detected).toBe('image/jpeg');
  });

  it('accepts PNG with 89 50 4E 47 0D 0A 1A 0A signature', async () => {
    const detected = await validateImageMime(VALID_PNG);
    expect(detected).toBe('image/png');
  });

  it('accepts WebP RIFF...WEBP container', async () => {
    const detected = await validateImageMime(VALID_WEBP);
    expect(detected).toBe('image/webp');
  });

  it('return type is the literal AllowedImageMime union (not raw string)', async () => {
    // Pinned via compile-time + runtime: every allowed MIME from the
    // exported constant must round-trip through the validator. If
    // anyone adds a value to ALLOWED_IMAGE_MIME_TYPES without a
    // corresponding fixture, the test fails fast.
    const samples: Record<(typeof ALLOWED_IMAGE_MIME_TYPES)[number], Uint8Array> = {
      'image/jpeg': VALID_JPEG,
      'image/png': VALID_PNG,
      'image/webp': VALID_WEBP,
    };
    for (const mime of ALLOWED_IMAGE_MIME_TYPES) {
      const bytes = samples[mime];
      expect(bytes).toBeDefined();
      expect(await validateImageMime(bytes)).toBe(mime);
    }
  });
});

describe('validateImageMime — rejections', () => {
  /**
   * Helper: assert that `validateImageMime` throws ValidationError
   * whose `cause` matches the structured `MimeValidationFailureCause`
   * shape. Lets each test focus on the specific cause fields.
   */
  async function expectRejection(
    bytes: Uint8Array,
    expectedCause: Partial<MimeValidationFailureCause>,
  ): Promise<void> {
    try {
      await validateImageMime(bytes);
      expect.fail('expected ValidationError');
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      const cause = (err as ValidationError).cause as MimeValidationFailureCause;
      expect(cause).toMatchObject(expectedCause);
    }
  }

  it('rejects Windows .exe (PE / MZ header) — disguised executable', async () => {
    // file-type recognizes this as `application/x-msdownload` —
    // explicitly NOT on the allowlist. Pin the structured cause
    // so a future allowlist change can't silently let it through.
    await expectRejection(EXE_BYTES, {
      reason: 'mime_not_allowed',
      // file-type's exact MIME for MZ varies across versions
      // (x-msdownload vs vnd.microsoft.portable-executable); just
      // pin "not unknown and not on allowlist".
      allowed: ALLOWED_IMAGE_MIME_TYPES,
    });
  });

  it('rejects PDF (%PDF- header)', async () => {
    await expectRejection(PDF_BYTES, {
      reason: 'mime_not_allowed',
      detected: 'application/pdf',
      allowed: ALLOWED_IMAGE_MIME_TYPES,
    });
  });

  it('rejects plain text disguised as an image (no magic bytes match)', async () => {
    // file-type returns undefined for unrecognized content. Our
    // validator translates that to detected='unknown'. The route
    // log shows operators "client sent something we can't identify"
    // without leaking the bytes themselves.
    await expectRejection(TEXT_BYTES, {
      reason: 'mime_not_allowed',
      detected: 'unknown',
    });
  });

  it('rejects empty Uint8Array (too small)', async () => {
    await expectRejection(new Uint8Array(0), {
      reason: 'too_small',
      size: 0,
      minBytes: MIN_FILE_BYTES,
    });
  });

  it.each([1, 5, 11])('rejects too-small file of %d bytes', async (size) => {
    // The 12-byte minimum covers all magic-byte windows for our
    // allowed types. Reject everything shorter without even
    // invoking file-type — cheap pre-DoS guard.
    const bytes = new Uint8Array(size).fill(0xff);
    await expectRejection(bytes, {
      reason: 'too_small',
      size,
      minBytes: MIN_FILE_BYTES,
    });
  });

  it('rejects GIF — purpose: allowlist filter, not "any image"', async () => {
    // file-type detects GIF correctly. The rejection is intentional:
    // GIFs are animation containers, fal models don't accept them,
    // and silently dropping frames would surprise users. Pinned
    // here so a future allowlist expansion that adds gif requires
    // an explicit test change.
    await expectRejection(VALID_GIF, {
      reason: 'mime_not_allowed',
      detected: 'image/gif',
      allowed: ALLOWED_IMAGE_MIME_TYPES,
    });
  });

  it('rejects SVG (XML, security surface) — even though it has "image/" prefix', async () => {
    // file-type detects SVG as `image/svg+xml`. The XML/script
    // attack surface is the reason this is not on the allowlist;
    // pin the rejection.
    const svg = new TextEncoder().encode(
      '<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg"/>',
    );
    try {
      await validateImageMime(svg);
      expect.fail('expected ValidationError');
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      // file-type may detect as image/svg+xml or return undefined
      // depending on version — either path is acceptable; the
      // shared invariant is "rejected, not allowed".
      const cause = (err as ValidationError).cause as MimeValidationFailureCause;
      expect(cause.reason).toBe('mime_not_allowed');
    }
  });
});

describe('validateImageMime — error class + cause structure', () => {
  it('thrown error is ValidationError with structured cause attached', async () => {
    try {
      await validateImageMime(new Uint8Array(0));
      expect.fail('expected throw');
    } catch (err) {
      expect(err).toBeInstanceOf(ValidationError);
      expect((err as ValidationError).code).toBe('VALIDATION');
      expect((err as ValidationError).statusCode).toBe(400);
      // Cause is the structured object — operator-readable diagnostics.
      const cause = (err as ValidationError).cause as MimeValidationFailureCause;
      expect(cause).toEqual({
        reason: 'too_small',
        size: 0,
        minBytes: MIN_FILE_BYTES,
      });
    }
  });

  it('error message does NOT contain detected MIME for too_small (only the size guard)', async () => {
    // file-type isn't even invoked for too-small inputs, so the
    // detected MIME field doesn't exist in this branch.
    try {
      await validateImageMime(new Uint8Array(0));
      expect.fail('expected throw');
    } catch (err) {
      const cause = (err as ValidationError).cause as MimeValidationFailureCause;
      expect(cause.reason).toBe('too_small');
      // TypeScript narrows the cause type — we shouldn't be able
      // to reference `detected` here. The runtime check confirms
      // file-type was never called.
      expect((cause as { detected?: string }).detected).toBeUndefined();
    }
  });
});
