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

---

# Lesson 4 — Schema migrations: pre-flight check actual DB state, not assumed state (Stage 9 C3)

## What happened

D1 §14 sketched the C3 migration (pricing side-channel PK) as a
4-step sequence assuming the existing PK was on `(provider, model,
unit)`. The actual schema had:

- PK on `id` (uuid surrogate)
- `source` column already existed with default `'auto'`
- The constraint that needed replacing was `UNIQUE(provider,
  model, effective_from)` — historical-versioning, not a PK

If the migration had been written from the D1 sketch directly:

- The `DROP CONSTRAINT pricing_pk` step would have failed
  (the PK name didn't match because the PK was on `id`).
- The `ADD COLUMN source` step would have failed (column
  already exists with a default).
- The intended UNIQUE replacement (the actual goal) would
  have been missed entirely because the sketch didn't
  mention it.

## What we did instead

Before writing the migration, ran:

  docker exec ai-gateway-postgres psql -U gateway -d gateway \
    -c "\d pricing"

  docker exec ai-gateway-postgres psql -U gateway -d gateway \
    -c "SELECT provider, model, unit, source, COUNT(*)
        FROM pricing GROUP BY provider, model, unit, source
        HAVING COUNT(*) > 1;"

  docker exec ai-gateway-postgres psql -U gateway -d gateway \
    -c "SELECT COUNT(*) FROM pricing;"

Three pieces of info:

1. `\d` shows the ACTUAL columns, PK, indexes, constraints —
   single source of truth, not the schema file (which may be
   ahead of an unmigrated DB or behind a hand-rolled SQL fix).
2. Duplicate-check on the NEW key shape (`(provider, model,
   unit, source)`) proves whether adding the new UNIQUE will
   require a dedup step. In C3 the answer was "no rows at all"
   so trivially safe.
3. Total row count tells you what kind of migration is
   acceptable. 0 rows = anything goes. 100k rows = `ALTER
   TABLE` with `AccessExclusiveLock` is a brief stall; consider
   `CREATE INDEX CONCURRENTLY` etc. 10M rows = think hard
   about online schema-change tooling.

Flagged the D1↔reality delta in the chat BEFORE writing the
migration, locked in the smaller actual diff, then proceeded.

## The pattern

**Before every schema-changing commit, run a pre-flight check
against the live DB.** Three commands minimum:

  1. `\d <table>` for actual schema state.
  2. Duplicate-or-violation check for the NEW invariant
     against existing rows.
  3. `SELECT COUNT(*)` for migration sizing.

If any of those reveal a mismatch from the plan:

  STOP. Surface the delta in the next message. Adjust the
  plan. THEN write the migration.

The cost is 30 seconds. The savings are:

- Avoid a destructive migration that drops a constraint that
  doesn't exist (silent no-op + the actual problem stays).
- Avoid a constraint-add that fails on existing duplicate rows
  with no dedup step planned.
- Avoid a 4-step migration where 2 steps would do (smaller diff
  = smaller review surface).

## Distillation

1. **`\d <table>` beats the schema file**: the DB is the source
   of truth; the schema file is intent.
2. **Check the NEW invariant against EXISTING data**: if the
   new UNIQUE would be violated by current rows, the migration
   needs a dedup step before the constraint add.
3. **Migration size scales with row count**: empty table is
   trivial, large table needs concurrent index builds and
   careful lock-time analysis.
4. **Surface plan↔reality deltas BEFORE writing migration SQL**:
   a 30-second pre-flight saves a destructive migration or a
   constraint-add that fails on the first row.
5. **Apply this to every C-prefixed schema commit**, not just
   the first migration. Subsequent migrations stack on prior
   migrations + any hand-rolled SQL operators have applied;
   only `\d` tells you the current truth.

---

# Lesson 5 — Stage 9 fal Pricing/Usage API doesn't exist (2026-05-19)

## What happened

ARCHITECTURE.md D1 (Stage 9) designed `SyncFalPricingJob` and
`ReconcileFalUsageJob` against the assumption that fal exposes
two structured REST endpoints:

  - `GET https://api.fal.ai/v1/models/pricing`
  - `GET https://api.fal.ai/v1/models/usage?start_date=...&end_date=...`

The D1 docs explicitly noted these were "intent, not ground truth"
and that C4 (real-curl discovery) had to verify. C4 did the
verification. **Result: neither endpoint exists. fal does not
publicly expose a structured pricing or usage API at any URL or
auth scheme we tested.**

## The discovery probe — exact commands + outputs

Hosts probed:

  api.fal.ai            (candidate REST host — production)
  rest.alpha.fal.ai     (used for storage, Stage 6)
  api.alpha.fal.ai      (resolves; turned out to be gRPC)
  queue.fal.run         (queue API; no billing surface)
  fal.ai/api            (public-website API)

Auth schemes: `Key <FAL_API_KEY>` (queue-API convention) and
`Bearer <FAL_API_KEY>` (Stripe convention).

Path × host probe loop:

```bash
FAL_KEY=$(grep "^FAL_API_KEY=" .env | cut -d= -f2)
for path in /v1/billing /v1/pricing /v1/account /v1/account/pricing \
           /v1/account/usage /v1/usage /pricing /billing \
           /v1/billing/customer /v1/billing/subscription \
           /v1/billing/usage_records /v1/billing/invoices \
           /v1/billing/usage /v1/me /v2/billing /v1/api_keys; do
  for host in api.fal.ai rest.alpha.fal.ai api.alpha.fal.ai; do
    code=$(/usr/bin/curl -s -o /dev/null -w "%{http_code}" \
      -H "Authorization: Key $FAL_KEY" \
      "https://$host$path" --max-time 5)
    [ "$code" != "000" ] && echo "$code  https://$host$path"
  done
done
```

Result:

  api.fal.ai             → 404 on all probed paths
  rest.alpha.fal.ai      → 404 on all probed paths
  api.alpha.fal.ai       → 200 on all probed paths (red herring,
                            see below)
  queue.fal.run          → mostly 405 / 404 (queue API, expected)

## The api.alpha.fal.ai gotcha

`api.alpha.fal.ai` returned 200 for EVERY path. Initial reaction:
"every endpoint exists." Wrong. Verbose curl revealed:

```
< HTTP/2 200
< content-type: application/grpc
< content-length: 0
< grpc-status: 2
< grpc-message: Bad method header
```

It's a gRPC backend. The 200 is gRPC's framing-OK status; the
`grpc-status: 2` means UNKNOWN. Every plain-HTTP REST request
hits the gRPC error path with the same shape. Lesson: when EVERY
path returns 200 with empty body, don't celebrate — check the
content-type header.

## What DOES exist (and why it doesn't help)

Two real REST endpoints surfaced during probing:

**1. `GET https://api.fal.ai/v1/models`** (200)

Returns model metadata. Excerpt:

```json
{"models":[
  {"endpoint_id":"fal-ai/nano-banana-2/edit",
   "metadata":{
     "display_name":"Nano Banana 2",
     "category":"image-to-image",
     "description":"...",
     "status":"active",
     "tags":[],
     "thumbnail_url":"...",
     "model_url":"...",
     "license_type":"commercial",
     "date":"2026-02-26T16:20:09.685Z",
     "group":{"key":"nano-banana-2","label":"Image Editing"},
     "kind":"inference",
     "pinned":false
   }
  },
  ...
]}
```

**No price field at any level.** Greppung the full response for
`price`-like keys returned zero matches.

**2. `GET https://fal.ai/api/models`** (200)

The public-website API. Returns:

```json
{"items":[
  {"id":"fal-ai/nano-banana-2/edit",
   "title":"Nano Banana 2",
   "pricingInfoOverride":"Your request will cost **$0.08** per image. For **$1.00**, you can run this model **12** times. 2K and 4K outputs will be charged at **1.5** times and **2** times the standard rate, respectively. 0.5K (512px) resolution outputs will be charged at **0.75** times the standard rate. ...",
   "hidePricing":false,
   ...
  },
  ...
]}
```

Pricing is exposed as **free-text markdown** in `pricingInfoOverride`.
Per-model strings vary wildly in format ("$0.08 per image", "$1.00
per request", "1.5x for 2K"). Parsing this would require:

  - Regex-fragile string extraction per model.
  - Manual handling of every operator's variant ("1.5x" multiplier
    semantics, surcharges for resolution, web-search add-ons,
    "high thinking" add-ons).
  - Silent breakage when fal changes the markdown layout.

This violates CLAUDE.md §10 ("никаких тихих фолбэков" — drift
would be silent and operator-invisible). We don't ship this.

## The scope pivot

Stage 9 ships **operator-curated manual workflow** instead:

  - Operator downloads invoice / pricing schedule from the fal
    dashboard (manual, no API).
  - Operator converts to CSV.
  - `pnpm sync:pricing-from-csv <path>` imports rows.
  - `pnpm reconcile:enter-manual <period> <fal-billed-usd>` for
    billing reconciliation against ClickHouse-aggregated
    gateway-side cost.

See ARCHITECTURE.md §8.1, §8.4 (post-pivot rewrites) for the
shipped design.

The cron primitive (`Scheduler.scheduleCron`, Stage 9 C1) stays
in core but has no consumer — JSDoc marks it "reserved for
future daily jobs once an automation source appears."

TODO #40 tracks "fal Pricing/Usage API когда появится" — when
fal ships, revisit Stage 9 with the original D1 auto-sync design.
The schema and repos from C2/C3 are still correct; only the
job implementations need rewriting.

## Distillation

1. **"Intent, not ground truth" in docs is a yellow flag, not
   a green light.** D1's §8.1 said `/v1/models/pricing` was
   the intent and required C4 verification. C4 verified it
   doesn't exist. The yellow flag → red flag transition cost
   us C1/C2/C3 worth of work that DID survive the pivot, but
   could have been cheaper if we'd discovered the missing API
   FIRST (before designing the jobs that consumed it).
2. **gRPC catch-all returns 200 for everything — never
   trust 200 without checking `content-type`.** Specifically:
   `application/grpc` with `content-length: 0` and `grpc-status:
   2` means "your request was garbage and gRPC didn't even
   try" — NOT "the endpoint exists."
3. **Free-text markdown pricing fields are not an API.** Parsing
   `pricingInfoOverride: "Your request will cost **$0.08** per
   image..."` is a regex-fragile drift-prone trap. If a vendor
   only exposes pricing as human-readable copy, the right answer
   is "wait for the API" or "manual workflow" — not "build a
   scraper."
4. **Pivot to manual workflow when automation has no source.**
   For low-volume operator-curated data (pricing schedules
   change quarterly, billing is monthly), a CSV import + CLI
   trigger is the right shape. Don't manufacture an automation
   loop with no upstream signal.
5. **C4 should be the FIRST commit in a stage that depends on
   an external API**, not the fourth. Lessons 1-4 already
   established this pattern (Stage 6 multipart-vs-raw-bytes,
   Stage 2 JWKS endpoint). Stage 9 violated it — D1 designed
   the consumer before C4 verified the producer. Next time:
   real-curl discovery commit BEFORE D1 schema design.
