# Pika API — observed shapes

Notes from reading Pika's OpenAPI 3.1 document and querying its public
catalog on **2026-08-31**. These shapes inform `PikaQueueProvider`
(`packages/core/src/providers/pika/`) and `PikaBillingSettleJob`.

Anything here that contradicts the live API is **the observation, not the
truth** — re-verify before trusting blindly. Sections marked
**⚠ UNVERIFIED** were derived from the spec document only and have NOT
been exercised against the live API with a real key.

Source of truth for the document: `https://dev.pika.art/openapi.json`
(448 KB, 130 paths, 154 schemas). Public catalog:
`https://api.dev.pika.art/catalog/apis`.

---

## What Pika is

A **media-generation aggregator** — a direct competitor to fal.ai, not a
single-model vendor. One key and one billing relationship fronts 13
vendors. Of the 117 invocable media routes, only the 11 `pika/*` ones are
Pika-native; the other 106 are resold third-party models (google 22,
bytedance 20, alibaba 13, kling 10, elevenlabs 9, minimax 9, x-ai 9,
sonilo 5, openai 3, black-forest-labs 3, topaz 2, recraft 1).

Because Pika resells, `billing.charge_micro_usd` is explicitly documented
as *"the retail amount collected, **not** a provider cost"*. For any model
fal also resells, we are paying an aggregator margin on each side — which
one is cheaper is a per-model question, answerable from public data (see
[Pricing](#pricing-and-cost)).

## Authentication

Header: `X-API-Key: <key>` (Pika also accepts `Authorization: Bearer <key>`;
we use `X-API-Key`).

Note this differs from fal's `Authorization: Key <KEY_ID>:<SECRET>`.

Route groups and their auth, read off each path's `security` field:

| Routes | Auth |
|---|---|
| `/v1/media/**` | API key |
| `/catalog/**` | **none** (`security: []`) |
| `/billing/**` | root security — described as *"a console session JWT"* |
| `/v1/webhooks/**` | same as `/billing` |

**✅ VERIFIED 2026-09-01 — the spec's prose about `/billing` is WRONG, in
our favour.** `BearerApiKey`'s description claims `/billing` and
`/v1/webhooks` reads take a console session JWT, and the document exposes
no login/session/token endpoint at all — which would have made automated
reconciliation impossible. Tested against the live API with a real key:

```
GET /billing/balance      -H "X-API-Key: <key>"          -> 200
GET /billing/balance      -H "Authorization: Bearer <key>" -> 401 Unauthorized
GET /billing/spend/daily  -H "X-API-Key: <key>"          -> 200
```

So the plain API key IS sufficient for both billing reads, and
**automated aggregate reconciliation is feasible**. Note the asymmetry:
`Bearer` works on `/v1/media` but NOT on `/billing` — the two schemes are
not interchangeable, so always send `X-API-Key`.

`GET /billing/spend/daily` returns exactly what a reconcile job needs:

```json
{"unit":"micro_usd","currency":"usd","results":[
  {"date":"2026-09-01","api_key_id":"…","model":"pika/pika-audio/pika-sfx",
   "amount_micro_usd":200,"request_count":1}]}
```

## Media API

Host: `https://api.dev.pika.art` — **the only server in the document.**

**⚠ The host is named `dev`.** `info.version` is `"1.0.0"` with no
changelog, no versioning policy and zero occurrences of "deprecat" or
"sunset" anywhere in 448 KB. `/catalog/competitors` describes itself as
listing models *"this environment"* sells, so the document knows it is an
environment. Whether a production host exists, whether prices and model
availability differ there, and what SLA applies are all **open questions
for Pika**. `PIKA_BASE_URL` is configurable precisely so the answer can be
applied without a code change.

### Submit — POST `/v1/media/{vendor}/{model}/{function}`

There is **no opaque model id**. 117 distinct endpoints encode
vendor + model + function in the path:

```
POST https://api.dev.pika.art/v1/media/pika/pika-2.5/image-to-video
X-API-Key: <key>
Content-Type: application/json

{ "image": "https://...", "prompt": "...", "duration_s": 5, "resolution": "1080p" }
```

Function suffixes seen: `image-to-video` (22), `text-to-video` (19),
`text-to-image` (11), `reference-to-video` (10), `image-to-image` (9),
`video-to-video` (8), `text-to-audio` (5), `text-to-speech` (5),
`sound-effects` (4), `omni-video` (3), plus singletons
(`transcription`, `dubbing`, `avatar`, `motion-control`, `image-upscale`,
`video-upscale`, `speech-to-speech`, `voice-isolation`,
`video-extension`, `pika-music`, `pika-sfx`, `pika-speech`,
`pika-soundtrack`, `text-to-music`, `video-to-music`,
`video-to-scored-video`, `video-to-sound-effects`, `video-to-audio`).

#### Why we keep an allowlist

`packages/core/src/providers/pika/pika-routes.ts` is **generated** from the
public catalog by `pnpm sync:pika-routes`, and `PikaQueueProvider.submit`
refuses any model not in it.

This is a security control, not ergonomics. A client-supplied `model`
becomes path segments of our outbound URL, and the job-read route
`/v1/media/jobs/{job_id}/content` is **itself a three-segment path under
`/v1/media`** — so a format-only `^seg/seg/seg$` regex would happily admit
`model: "jobs/<uuid>/content"`. The allowlist is checked before any URL is
built.

It is generated TypeScript under `packages/core/src`, not a data file under
`ops/`, because `.dockerignore` excludes `ops/` and `**/*.md` from the
runtime image — an allowlist there would not reach production. Regenerate
when Pika's catalog changes; `pnpm sync:pika-routes --check` exits non-zero
when the checked-in file is stale and is suitable as a CI gate.

#### Strict per-endpoint schemas vs. our transparent-proxy stance

All 103 request schemas are `additionalProperties: false`, with 831
properties and 1140 enum values across them. CLAUDE.md §1 says we forward
`input` without inspecting it, and that stance is **preserved**: we do not
validate the body, we let Pika 422 a bad one. The single exception is
`webhook_url`, which appears on every request schema and is **rejected**
with a 400 rather than stripped — it would let a caller redirect Pika's
signed callback, signed with our org secret, at a host of their choosing.
A silent strip would return 200 while the client believed a callback was
registered, which is the silent fallback CLAUDE.md §5.2 forbids.

### The job envelope

Submit responses, status responses and webhook callbacks all use one
shape (`MediaJobStatusResponse`). Only `id` and `status` are required.

```json
{
  "id": "…",
  "status": "queued | running | completed | failed",
  "model_id": "…",
  "runtime_s": 12.5,
  "output": { "media_type": "video", "…": "…" },
  "error": { "code": "content_moderation", "message": "…" },
  "usage": { "output_seconds": 5, "…": "…" },
  "billing": { "state": "settled", "charge_micro_usd": 1234567 }
}
```

Note **`running`**, where fal says `IN_PROGRESS`. `PIKA_STATUS_MAP`
normalises it to our `in_progress`. Pika documents `queued` as rarely
observed because dispatch is usually inline.

`runtime_s`, `usage` and `billing` are populated **only on the terminal
job-status route** — always null on submit responses, list entries and
webhook payloads.

### Poll and result

Pika's submit response carries **only `id`**. There is no `status_url`,
`response_url` or `cancel_url` anywhere in the schema, so we construct:

```
GET /v1/media/jobs/{id}           -> the envelope
GET /v1/media/jobs/{id}/content   -> the raw output
```

This is the one place we deviate from ARCHITECTURE.md §6.2's *"never
reconstruct URLs ourselves"*. That rule is **fal-specific**: fal
canonicalises `app_id`, so reconstruction there genuinely breaks. For Pika
construction is the only option. The `assertSameOrigin` check on the stored
URL is kept anyway — it no longer guards against a hostile provider
response, but it still guards against a corrupted or tampered `requests`
row.

### Errors — dispatch on BODY SHAPE, not HTTP status

The single most important difference from fal. A **durable failed job**
arrives as a normal job envelope under HTTP **200, 403, 429 or 503**; a
**pre-creation error** arrives as `{"message": …}` under 400/409/422/500.
The same 403 means two different things depending on the body.

`FalQueueProvider.mapHttpError` branches on `response.status` first and is
therefore unusable here. `PikaQueueProvider` parses the body as an envelope
first and only falls back to status-based mapping for plain errors.

Across all 130 paths the only documented statuses are 200, 400, 403, 409,
422, 429, 500, 503 — there is **no 401 and no 404**. We still map 404 to
`NotFoundError` defensively, so a mistyped route reads the same to a client
as it does on fal.

`error.code` is a stable 12-value enum. Our mapping:

| Pika `error.code` | Our error | HTTP |
|---|---|---|
| `invalid_input` | `ValidationError` | 400 |
| `content_moderation` | `ProviderContentError` | 422 |
| `rate_limited` | `ProviderRateLimitError` | 429 |
| `insufficient_balance`, `membership_required`, `cycle_limit_exceeded`, `admission_suspended` | `ProviderAccountError` | 500 |
| `provider_timeout`, `timed_out` | `TimeoutError` | 504 |
| `provider_unavailable` | `ProviderUnavailableError` | 502 |
| `provider_error`, `internal`, anything new | `ProviderError` | 502 |

`error.message` is documented as *"diagnostic and provider-influenced"* —
it can echo the prompt. It is therefore **never** interpolated into our
thrown error message and **never** persisted to
`request_events.error_message`, which stays empty by design (CLAUDE.md
§6.3). Only `error.code` is kept, in `request_events.error_code`.

### Idempotency — works, deliberately unused

Pika's descriptions mention an `Idempotency-Key` on submit (409 on reuse
with a different body), but the header is **never declared**: across all
130 paths there are zero declared header parameters, and "Idempotency"
appears only inside `description` text.

**✅ VERIFIED 2026-09-01 — the header works under exactly that name.** Two
identical submits with the same `Idempotency-Key` returned the SAME job id
(`media_2da5f29a-…`) and the balance moved by 200 micro-USD total, i.e.
ONE charge, not two.

We still do not send it. Submit is un-retried per CLAUDE.md §10.4, so
there is nothing for it to protect yet — and exposing it as a client-facing
field would be misleading: `QueueService.submit` calls the provider BEFORE
its INSERT and `requests.external_id` has no UNIQUE index, so a client
retry would still create a second row pointing at the same replayed job.
Doing it properly means reordering the write path first. Real capability,
not yet usable — this is the one thing pika offers that fal cannot.

### No cancel, no list

Verified: zero `DELETE` operations and zero cancel paths in the whole
document. Only `GET /v1/media/jobs/{id}` and `/content` exist. Two
consequences:

1. **A running paid job cannot be stopped** — not by the client, not by an
   operator, not by a deploy.
2. **TODO #15 (submit-orphan detection) is structurally unclosable for
   Pika**: with no way to enumerate jobs, there is nothing to reconcile our
   `requests` table against. `/billing/spend/daily` would be the only
   backstop, and its auth is in dispute (above).

## Pricing and cost

**Pika needs no pricing CSV.** It reports its own authoritative charge
inline, which is the same paradigm the gateway already uses for fal — just
simpler.

| | fal | Pika |
|---|---|---|
| Source of exact cost | `api.fal.ai` billing-events, a separate API | `billing.charge_micro_usd` on the terminal job GET |
| Credential | separate **admin** key (`projects.fal_admin_key` / `FAL_ADMIN_API_KEY`) | the same `X-API-Key` |
| Machinery | `BillingSyncJob`: 5-min cron, 5-min settle lag, 1-h query window, 50-id batches, per-account grouping, pending-retry loop | captured on the poll we already make |
| Worker job | `billing-sync` | `pika-billing-settle` — only for charges not durable on first read |

`billing.state` has three values and only one is final:

- `settled` — durable. `charge_micro_usd` of **0 is a real value** (a failed
  job collects nothing; a completed job reads 0 when billing was disabled or
  the quote was $0) and must never be treated as missing.
- `pending` — terminal job, charge not durable yet. Pika says retry
  ~1s/2s/5s and escalate if it persists past ~10 minutes.
- `unavailable` — Pika's own billing read failed. Says nothing about the
  charge. Retry no sooner than 30s.

`usage` (9 sparse unit types) is diagnostic only — Pika warns it does not
always reproduce the charge, because pricing can include per-request
components no unit reports.

### Where the numbers land

`QueueService.getStatus` (and the stale-jobs sweeper) capture the charge on
the terminal poll into Postgres `requests.provider_charge_micro_usd` +
`provider_billing_state`. The **worker's** `pika-billing-settle` job writes
the authoritative row into ClickHouse `request_billing` with
`provider='pika'`, `charge_source='pika_inline'`.

The ClickHouse write is in the worker on purpose: the gateway has no
ClickHouse writer (its CH client is a readiness probe), and the natural
gateway call site sits inside `emitTerminalMetricsIfFirst`, whose analytics
block is best-effort and swallows its own failures — a swallowed error
there would lose the charge permanently with no retry path.

`request_billing`'s `fal_request_id` / `fal_cost_usd` columns are now
misnomers holding the *provider's* id and charge. They are not renamed:
`fal_request_id` is part of the ORDER BY key, and both are referenced by
Grafana panels and the reconcile CLI. See
`migrations/clickhouse/0004_request_billing_provider.sql`.

### Pre-creation validation errors are safe to forward

Pika's `{"message": …}` bodies behind 400/409/422 come from its own request
validation and are **structural — a field name plus a constraint, never the
submitted value.** Verified live across every failure mode we could produce:

```
{"message":"duration: Input should be less than or equal to 20"}
{"message":"prompt: Field required"}
{"message":"nope: Extra inputs are not permitted"}
{"message":"duration: Input should be a valid number, unable to parse string as a number"}
{"message":"prompt: String should have at most 4000 characters"}   <- a 5000-char prompt, reported by LENGTH
```

`PikaQueueProvider` therefore forwards this detail to the caller (capped at
200 chars and whitespace-collapsed, since it also reaches our logs). Without
it a client of a 117-endpoint strict-schema API cannot tell a missing field
from a bad enum from a typo'd key.

This is the OPPOSITE decision from `error.message` on a durable FAILED job,
which is model-generated, can echo the prompt, and is never forwarded.

### End-to-end verification (2026-09-01)

One real job was run through the local gateway — `pika/pika-audio/pika-sfx`,
`duration: 1`, the cheapest call in the catalog at **200 micro-USD**. Four
independent numbers agreed exactly:

| Source | Value |
|---|---|
| `POST /catalog/apis/{id}/quote` (before spending) | `micro_usd: 200` |
| `requests.provider_charge_micro_usd` (captured on the terminal poll) | `200` |
| `GET /billing/balance` delta | 10 000 000 → 9 999 800 |
| `GET /billing/spend/daily` | `amount_micro_usd: 200` |

A second run went the other way round to exercise the path nothing else
covers: a 3-second video (`alibaba/wan3.0-video/text-to-video`, 97 500
micro-USD) was submitted and then **never polled by the client at all**.
The worker sweeper alone drove it `queued` → `in_progress` → `completed`,
captured the charge, and `pika-billing-settle` moved it to ClickHouse —
the whole worker-only lifecycle, on live data.

Reconciliation over the whole session then closed exactly:

| | micro-USD |
|---|---|
| Pika's `/billing/spend/daily` | 121 000 |
| our ClickHouse `request_billing` | 120 800 |
| difference | **200** |

The 200 is the `Idempotency-Key` probe, submitted straight to Pika with
curl and therefore never given a `requests` row. So the reconciliation not
only agreed, it correctly surfaced out-of-band spend — which is precisely
what an aggregate cross-check is for.

The first job's stored row was exactly the shape that used to be dropped —
`provider_billing_state = 'settled'` with `billing_next_attempt_at = NULL`
— and `pika-billing-settle` moved it into ClickHouse `request_billing` on
its next tick with `provider='pika'`, `charge_source='pika_inline'`,
`fal_cost_usd = 0.0002`, `endpoint = 'pika/pika-audio/pika-sfx'`.

Other observations from the same run:

- **Latency**: the 1-second sfx reached `completed` on the FIRST poll (~8s
  wall). A `grok-imagine-image/image-to-image` job took 4 polls (~16s) and
  DID surface `in_progress` — so Pika's `running` → our `in_progress`
  mapping is exercised in the real world, not just in tests. A submit
  response was also observed carrying `status: "running"` directly, so
  `queued` really is rare.
- **Job id shape**: `media_<uuid>`, not a bare UUID.
- **Watermarking**: `alibaba/wan3.0-video/text-to-video` declares
  `watermark: false` as its DEFAULT. One data point, not a general answer —
  the flag is per-model and the other four watermark fields are unchecked.
- **Output is ALWAYS a flat `{"url": …}`** — confirmed across three media
  types (audio `.wav`, image `.jpg`, video `.mp4`). It is NOT the
  `MediaAsset` / `VideoOutput` shape with a `media_type` discriminator that
  `MediaJobStatusResponse` implies. Do not write clients against
  `output.media_type`; the gateway passes the body through byte-for-byte
  and does not normalise it.
- The constructed `status_url` worked, confirming the URL-construction
  approach.

### Public pricing data (no key required)

- `GET /catalog/apis` — 137 rows with full `display_pricing` per billed
  dimension, incl. per-resolution `price_tiers`.
- `POST /catalog/apis/{api_id}/quote` — list-price quote for a concrete
  request body, priced by the same engine that bills.
- `GET /catalog/competitors` — Pika's own price comparison. **`fal` is in
  it, `kind: "aggregator"`.**

Snapshot taken 2026-08-31 (catalog `recorded_at: 2026-08-23`), comparing
Pika's tier price against fal's quote for the same model+spec: **87 rows
cheaper on Pika, 14 equal, 45 more expensive** (of 146 comparable). Pika
wins clearly on `minimax/h3/*` (−50%), `alibaba/happyhorse-1.0/*`
(−40…−70%) and `elevenlabs/eleven-voice-dubbing` (−42%).

**⚠ The `bytedance/seedance-*/reference-to-video` rows show Pika ~50×
more expensive on the `video_output_token` unit.** That is almost certainly
a unit-normalisation artifact in the comparison (per-token vs per-1M-token),
not a real markup — but it is **unverified**, and those endpoints should not
be wired without checking a real quote first.

## Uploads — not implemented

`POST /v1/media/uploads` exists in two flavours (JSON
`{content_type, size_bytes}` → presigned PUT, or a legacy raw-binary body →
CDN URL) and accepts `image/*` and `audio/*`.

We have **not** implemented a Pika storage provider, and **✅ VERIFIED
2026-09-01 that we do not need one for images.**

An image was uploaded through our own `POST /v1/images/upload` (which puts
it in fal storage, returning `https://v3b.fal.media/files/…​.png`) and that
URL was passed straight to
`x-ai/grok-imagine-image/image-to-image`. Pika fetched it and generated
from it successfully — charge 23 100 micro-USD, matching its quote exactly.
So Pika's fetcher accepts foreign hosts, and the existing fal-backed upload
route serves pika image inputs unchanged.

Still open: our upload route is **image-only**, so the ~60 endpoints needing
audio or video inputs remain unreachable until either that route grows those
types or a `PikaStorageProvider` lands (`POST /v1/media/uploads`).

**Asset URL lifetime** — an output `.wav` URL on `cdn.pika.art` still
returned HTTP 200 with full content ~1 hour after generation (2026-09-01).
Longer horizons remain untested, and there is still no documented expiry.
Original note follows: **asset URL lifetime.** `MediaAsset` is
`{url, content_type, width, height}` with every field nullable and no
expiry; `expires_in` appears only on the upload presign response. We store
nothing and hand the URL to the client — safe for a fal image, unproven for
a video an app fetches an hour later.

## Watermarking — unexamined

Five distinct watermark fields exist across the request schemas ("Whether to
add a watermark to the output video", "Aigc Watermark", "Also return a
watermarked result"). Under a transparent-proxy contract the default is
whatever Pika chose, **per model**, and no default has been checked. This is
product-visible; check before shipping any endpoint to an app.

---

## Operating notes

### Enabling

Set `PIKA_API_KEY` on **both** the gateway and the worker (they share
`.env` via Compose, so one line does it). Gateway-only leaves pika rows
unpollable by the sweeper and their charges unsettled.

`PIKA_BASE_URL` must match between the two.

### Kill switch — and its absence

Unsetting `PIKA_API_KEY` and restarting is the **only** way to stop Pika
traffic. There is no per-project enable, no percentage rollout, and no
spend cap: `projects` carries only `rate_limit_rpm` (default 60) and
`api_keys` has no scopes. Sixty requests per minute of video generation is
a materially different amount of money from sixty fal image requests, and
with no cancel endpoint an in-flight burst cannot be stopped. **This
exposure was raised and accepted by the repo owner during implementation.**

### When the catalog changes

`pnpm sync:pika-routes` regenerates the allowlist; `--check` fails when it
is stale. A model Pika removes keeps working for existing rows (the job-read
routes do not care) but stops accepting new submits after regeneration.

### Alert-worthy signals

- `worker_pika_settle_outcomes_total{outcome="abandoned"}` — a charge that
  never settled. This is **real spend we failed to record**; it should page,
  not sit on a dashboard.
- `gateway_submit_failed_total{provider="pika", reason="insufficient_balance"}`
  — the account is empty; every submit is failing.
