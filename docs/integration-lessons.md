# Integration lessons

Each entry is a bug we shipped that surfaced only against real upstreams,
not against unit-test mocks. Source of truth for "why we have gated
live tests" and what categories of mistake to look for during code
review.

Pattern: documentation describes the contract; reality is occasionally
different — sometimes because docs lag (fal storage), sometimes because
docs are correct but easy to misread (Firebase JWKS), sometimes because
the contract has multiple URL shapes that look similar (Google).

---

## L1 — Firebase JWKS URL: x509 PEM ≠ JWK JSON

**Stage**: Found Stage 6 C6 review (2026-05-18). Introduced Stage 2.

**Symptom**: every real Firebase JWT returned `AUTH_FAILED 401`. Logs
showed `JWKSInvalid: JSON Web Key Set malformed` from `jose`.

**Root cause**: `JwtService` pointed at Google's x509 cert endpoint
```
https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com
```
which returns `{ "<kid>": "-----BEGIN CERTIFICATE-----..." }`. `jose.createRemoteJWKSet`
expects JWK shape `{ "keys": [{ "kid", "kty", "n", "e" }] }` from
the sibling endpoint:
```
https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com
```

**Why mocks didn't catch**: `jwt-service.test.ts` uses
`createLocalJWKSet` from a locally-generated RS256 keypair. Never
hits Google. URL was never exercised against the real endpoint.

**Lesson**: For any external service that exposes JSON at a URL,
the URL is a hidden contract — don't trust naming. Two URLs that
look "obviously similar" (`/robot/v1/metadata/x509/` vs
`/service_accounts/v1/jwk/`) can return structurally different
responses, and your library will fail in a confusing way.

**Cost-of-fix at discovery**: 10 minutes. Cost would have been
the same at Stage 2 closure had we had a gated live test then.
Lifetime-of-bug-in-codebase: ~4 months.

**Fix**: `1921a3f fix(core): JwtService — switch from Google x509
cert endpoint to JWK endpoint`. JSDoc on the URL constant now
explains the two-endpoint trap so future maintainers see it
without reading commit history.

---

## L2 — fal storage upload: raw bytes, not multipart

**Stage**: Found Stage 6 C10 live test (2026-05-18). Introduced
Stage 6 C3.

**Symptom**: upload succeeded (HTTP 200 from fal), stored blob came
back with `Content-Type: multipart/form-data` and `.bin` extension.
A 67-byte PNG upload returned a 264-byte blob containing the
entire multipart envelope (boundary lines + `Content-Disposition`
headers + file bytes).

**Root cause**: `FalStorageProvider.upload` constructed a `FormData`
with one `file` part and POSTed to `/files/upload`. fal stored
the entire request body as a single opaque blob rather than
extracting the `file` field.

**Why mocks didn't catch**: the unit tests asserted "fetch was
called with a FormData body, header is Bearer". Test had no way to
know whether fal's expected format was multipart or raw bytes — the
mock returned a happy-shaped response either way.

**What worked**: byte-identity assertion in the live test —
"upload 67 bytes, fetch the returned URL, expect 67 identical
bytes back". The mismatch (67 → 264) was the discovery surface.

**Lesson**: for any "store this file" external endpoint, the test
must include a CDN/serve-back round-trip. Just asserting "200 +
URL" isn't enough — the URL might serve garbage and you wouldn't
know until a downstream consumer fails opaquely.

**Cost-of-fix at discovery**: 30 minutes (provider code + tests +
docs). Without C10's live test, this would have shipped to pilot
and surfaced as "fal model rejects all images we send via
image_url" — model would error out, user pays for the run.

**Fix**: `b94f59b fix(core)+test(gateway): fal storage expects RAW
BYTES, not multipart — live test caught it`. Comparison table now
documented in `docs/fal-api-notes.md` so future provider work
can't re-introduce this without reading the warning.

---

## L3 — Fastify v5 `request.signal` fires prematurely (~40ms in)

**Stage**: Found Stage 5 S6 review (2026-05-15). Introduced Stage
5 S6.

**Symptom**: every POST /v1/queue/submit returned 504 TIMEOUT in
~60ms with `AbortError` from undici.

**Root cause**: S6 wired `signal: request.signal` from the Fastify
handler into `QueueService.submit` → `FalQueueProvider.submit` →
`fetch(..., { signal })`. Fastify v5's `request.signal` is tied
to the request body lifecycle, not to client disconnect — it
aborts ~40ms after the handler starts, on Node 20 AND Node 22.

**Why mocks didn't catch**: `app.inject()` (vitest's in-process
HTTP transport) produces a different `request.signal` than real
HTTP. The signal never fired during tests.

**Lesson**: when forwarding any Fastify-provided primitive to
downstream callers, the semantics may differ between `inject()`
and real network requests. Run a real curl through the route
before assuming the integration works.

**Cost-of-fix at discovery**: 1 hour (including diagnosis via
minimal repro to rule out `AbortSignal.any` on Node 20). Code
fix was 3 lines (remove the forward).

**Fix**: `791b338 fix(gateway): stop forwarding Fastify v5
request.signal — fires prematurely, kills outbound fetch`.
Removed the forward from all three queue routes; documented in
TODO #20 with re-enable triggers.

---

## Distillation

1. **Library mocks lie by construction**: they return the shape
   you wrote down, not the shape the real upstream returns.
2. **Mocks can't catch URL mistakes**: the URL is a runtime
   contract; only real traffic exercises it.
3. **Round-trip > status code**: "200 OK" is a weak signal. "200
   OK + the bytes I sent come back identical" is strong.
4. **Inject() ≠ real HTTP**: Fastify's in-process transport is
   useful for routing assertions but lies about network-tied
   primitives (request.signal, raw socket events).
5. **Live tests are gated, not omitted**: `FAL_LIVE_TEST=1` env
   guard keeps default `pnpm test` runs fast and free, while
   making the live verification reproducible in CI / pre-deploy.

For policy on adding gated live tests for new providers,
see TODO #24.
