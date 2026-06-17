# fal.ai API — observed shapes

Notes from manual `curl` exploration on 2026-05-15. These shapes
inform `FalQueueProvider` and `FalStorageProvider` in Stages 4 and 6.

When fal.ai changes their API, update this file. Anything in here
that contradicts the live API is **the observation, not the truth** —
re-verify with curl before trusting blindly.

## Authentication

Header: `Authorization: Key <KEY_ID>:<SECRET>`

`FAL_API_KEY` is stored in the format `<KEY_ID>:<SECRET>` exactly as fal
provides it. We pass it verbatim after the literal `Key ` prefix. Our
`projects.fal_api_key` override column uses the same format.

Auth-failure response (HTTP 401):
```json
{ "detail": "Cannot access application \"fal-ai/flux\". Authentication is required to access this application." }
```

## Queue API

Host: `https://queue.fal.run`

### Submit — POST `/{app_id}`

```
POST https://queue.fal.run/fal-ai/flux/dev
Authorization: Key <KEY>
Content-Type: application/json

{ "prompt": "...", "image_url": "...", ... }   // model-specific input
```

`{app_id}` for submit may include a variant suffix (`fal-ai/flux/dev`,
`fal-ai/flux/schnell`, etc). fal returns the **canonical** app id
(`fal-ai/flux` for the flux family) in `status_url`/`response_url`/
`cancel_url` — those are the URLs we must use for follow-ups. Don't
construct status URLs ourselves; use the ones fal hands back.

Successful submit (HTTP 200):
```json
{
  "status": "IN_QUEUE",
  "request_id": "019e2be1-70c1-7160-a15b-c01922d6e9d3",
  "response_url": "https://queue.fal.run/fal-ai/flux/requests/019e2be1.../",
  "status_url":   "https://queue.fal.run/fal-ai/flux/requests/019e2be1.../status",
  "cancel_url":   "https://queue.fal.run/fal-ai/flux/requests/019e2be1.../cancel",
  "logs": null,
  "metrics": {},
  "queue_position": 0
}
```

- `request_id` is a UUID (UUIDv7 — timestamp-prefixed).
- An **empty body submit** does NOT cost real money (observed
  `x-fal-billable-units: 0`) — the job runs ~25ms and the response_url
  returns a 422 validation error. Useful for smoke tests in dev.
  Don't rely on this for production safety.

Validation failure on input (HTTP 422 — fal uses FastAPI / Pydantic):
```json
{
  "detail": [
    { "type": "missing", "loc": ["body", "prompt"], "msg": "Field required", "input": {} }
  ]
}
```

### Status — GET `{status_url}`

```
GET https://queue.fal.run/fal-ai/flux/requests/{request_id}/status
Authorization: Key <KEY>
```

Response (HTTP 200):
```json
{
  "status": "COMPLETED",                  // or IN_QUEUE, IN_PROGRESS, FAILED
  "request_id": "019e2be1-...",
  "response_url": "...",
  "status_url": "...",
  "cancel_url": "...",
  "logs": null,                            // or string array
  "metrics": { "inference_time": 0.025 }   // seconds, fractional
}
```

`metrics.inference_time` is per-execution wall-time — useful for the
`unit: 'second'` cost branch in `PricingService.calculateCost`.

Unknown request_id (HTTP 404):
```json
{ "status": "NOT_FOUND" }
```

(NB: queue-side 404s use `{status}`, not `{error}` — the api.fal.ai
endpoints below use `{error: {type, message}}`. Two different stacks.)

### Result — GET `{response_url}`

```
GET https://queue.fal.run/fal-ai/flux/requests/{request_id}
Authorization: Key <KEY>
```

For a completed job: returns the actual generation output (model-
specific JSON — image URLs, embedded base64, etc).

For an input-validation failure (the empty-body case in our smoke
test) — HTTP 422 with the same `{detail: [{type, loc, msg, input}]}`
shape.

If polled too early (before `COMPLETED`) — per ARCHITECTURE.md §6.4
we treat this as 425 Too Early in our gateway, but fal's actual
behavior here wasn't directly observed. To verify in Stage 4.

### Cancel — PUT `{cancel_url}`

```
PUT https://queue.fal.run/fal-ai/flux/requests/{request_id}/cancel
Authorization: Key <KEY>
```

Cancel of an already-completed job (HTTP 400):
```json
{ "status": "ALREADY_COMPLETED" }
```

Successful cancel: presumably `{ status: "CANCELLED" }` (not directly
observed). Verify in Stage 4 if cancel is implemented as a route.

## Storage API

Two-step flow: get a short-lived bearer token from `rest.alpha.fal.ai`,
then POST the multipart upload to the `base_url` the token response
returns. Verified by curl on 2026-05-18.

### Step 1 — issue token: POST `/storage/auth/token`

```
POST https://rest.alpha.fal.ai/storage/auth/token?storage_type=fal-cdn-v3
Authorization: Key <FAL_API_KEY>
Content-Type: application/json

{}
```

`storage_type=fal-cdn-v3` is required — that's what selects the
fal-managed CDN backend. Empty JSON body.

Successful response (HTTP 200):
```json
{
  "token": "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9...",
  "created_at": "2026-05-18T11:51:49.271327+00:00",
  "expires_at": "2026-06-17T11:51:49.271327+00:00",
  "token_type": "Bearer",
  "base_url": "https://v3b.fal.media"
}
```

Notes:
- TTL is ~30 days (observed: 2026-05-18 → 2026-06-17). Our Redis
  cache key `fal:storage:token` uses `min(expires_at - 5min, 24h)`
  to cap the cache window (see ARCHITECTURE.md §9.4 rationale on
  the 24h cap).
- `token_type` is **Bearer**, NOT `Key`. Different from the queue
  API which uses `Authorization: Key <...>`. Don't reuse the same
  prefix; cross-stack confusion is the kind of bug that takes 2h
  to find.
- `base_url` may differ across regions / accounts — store and use
  the returned value, never hardcode. Today returns
  `https://v3b.fal.media`; future runs may vary.

### Step 2 — upload: POST `{base_url}/files/upload` (RAW BYTES)

```
POST https://v3b.fal.media/files/upload
Authorization: Bearer <token-from-step-1>
Content-Type: image/png

<raw file bytes>
```

**Raw bytes in the body, NOT multipart/form-data.** Verified live on
2026-05-18 — this is the most surprising part of fal storage's API
and easy to get wrong from documentation alone.

Comparison verified live:

| Upload method | CDN Content-Type | URL extension | Bytes preserved |
|---|---|---|---|
| Raw bytes + `Content-Type: image/png` | `image/png` | `.png` | ✅ identical |
| `multipart/form-data` with `file` field | `multipart/form-data` | `.bin` | ❌ stored as envelope |

Successful response (HTTP 200):
```json
{
  "access_url": "https://v3b.fal.media/files/b/0a9ab2ef/aFoqCol2udSgfDJm-AKeM.png",
  "uploaded": true
}
```

The returned `access_url` is publicly fetchable (no Authorization
required) — confirmed via `curl -I`. Downstream queue submits use
it as `image_url` in the model input.

#### Why this matters

If we upload as multipart, the CDN serves back the entire multipart
envelope (boundary lines + Content-Disposition + Content-Type
headers + file bytes) as a single opaque blob. Model workers
consuming that URL get back text starting with `--boundary--` and
fail to decode the image. The model's queue submit succeeds, the
model fails with an opaque error, money paid. Specifically:

- 67-byte PNG uploaded as `-F file=@tiny.png` → CDN returns 264
  bytes with `Content-Type: multipart/form-data` and `.bin`
  extension.
- 67-byte PNG uploaded as `--data-binary @tiny.png -H "Content-Type:
  image/png"` → CDN returns 67 bytes with `Content-Type: image/png`
  and `.png` extension.

The `access_url` is what we return to clients as `{ url, provider:
"fal" }`. Public, no auth required to fetch (verified by tail of
the URL — it's content-addressable / random-id, not user-scoped).

### TTL of stored files

Not directly observed. ARCHITECTURE.md §9.3 should specify; if not,
treat as opaque ("fal manages it"). For now we don't track upload
references in our DB — the client-supplied `image_url` in the next
queue submission either works or returns a fal-side 404 we surface
as upstream error.

### Stage 6 implementation notes

- MIME validation MUST happen on our side from magic bytes (file
  signature). Never trust client-supplied `Content-Type` —
  attackers send `Content-Type: image/png` over `.exe` payloads
  and our gateway shouldn't be the middleman.
- Token cache key: `fal:storage:token`. TTL from `expires_at`,
  minus 5_000ms safety margin. One token per gateway process —
  not per-project, because the token is minted from `FAL_API_KEY`
  env (the default), not from `projects.fal_api_key` overrides.
  Stage 6 design assumes upload happens through the default key.
- Upload itself is NOT idempotent (each upload creates a new
  blob), so the same rule as `POST /submit` applies: no retries on
  the upload itself; retries OK on the token-issue call.

## Response headers (useful for observability)

Every fal response carries:

- `x-fal-request-id` — same value as `request_id` in body. Useful for
  cross-checking and for sending in our own logs.
- `x-fal-served-from` — UUID of the worker that handled the request.
- `x-fal-billable-units` — number of billable units used (0 for
  validation failures). Worth recording in `request_events.cost_unit` /
  reconciliation in Stage 9.

## Pricing / Usage API (api.fal.ai)

Host: `https://api.fal.ai` (different stack from `queue.fal.run`).

### UPDATE 2026-06 — billing-events API now exists (reverses C4)

fal has since shipped a structured **billing-events** endpoint that
gives us fal's **exact per-request cost**. This reverses the Stage 9 C4
"no usage API" conclusion below (kept for the historical record). The
`billing-sync` worker job consumes this (see `FalAccountProvider`,
TODO #40). Verified live by the operator on 2026-06-01.

```
GET https://api.fal.ai/v1/models/billing-events
  ?request_id=<id>&request_id=<id>...   # repeatable, ≤50 per call
  &start=<ISO>&end=<ISO>                 # BOTH required (see caveat)
  &endpoint_id=<app_id>                  # optional filter
  &cursor=<opaque>                       # cursor pagination
Authorization: Key <ADMIN_API_KEY>       # ADMIN scope, not FAL_API_KEY
```

- **Auth is a separate ADMIN key** (`FAL_ADMIN_API_KEY`), not the
  queue `FAL_API_KEY`. Same `Key ` header prefix.
- **`start`+`end` are mandatory.** An id-only query returns nothing —
  the window must contain the request timestamps (verified empirically).
  Our job widens the window by 1h below the oldest pending completion.
- Window ≤ 90 days, ≤ 10k events/page; follow `next_cursor` while
  `has_more` is true.

Response (HTTP 200):
```json
{
  "billing_events": [
    {
      "request_id": "019e2be1-...",
      "endpoint_id": "fal-ai/flux/dev",
      "timestamp": "2026-06-01T10:00:00.000Z",
      "output_units": 1,
      "unit_price": 0.025,
      "percent_discount": 0,
      "cost_estimate_nano_usd": 1500000000
    }
  ],
  "next_cursor": null,
  "has_more": false
}
```

- **`cost_estimate_nano_usd` is nano-USD: divide by `1e9` for USD**
  (1_500_000_000 → $1.50). We convert via `Decimal` (no float rounding)
  and store the exact value in ClickHouse `request_billing`.
- A single `request_id` may carry **multiple line items**; sum
  `cost_estimate_nano_usd` across them per request.
- `output_units` / `unit_price` / `percent_discount` are nullable.
- This is fal's own number — the ground truth for per-project spend,
  distinct from the `request_events.cost_usd` estimate we stamp from
  our `pricing` table.

### Stage 9 C4 discovery (2026-05-19) — blocker found

Comprehensive REST probing across the candidate hosts and paths
turned up NO public structured pricing or usage API. Methodology +
results below for the next time this is revisited.

**Hosts probed:**
- `https://api.fal.ai` (the candidate REST host)
- `https://rest.alpha.fal.ai` (used for storage)
- `https://api.alpha.fal.ai` (resolves but is a gRPC backend — see
  below)
- `https://queue.fal.run` (queue API, no billing surface)
- `https://fal.ai/api` (public-website API)

**Auth schemes tried:** `Key <key>` and `Bearer <key>`.

**Paths probed (all returned 404 on api.fal.ai):**
```
/v1/pricing                  /v1/usage
/v1/billing                  /v1/billing/customer
/v1/billing/subscription     /v1/billing/usage_records
/v1/billing/invoices         /v1/billing/usage
/v1/account                  /v1/account/pricing
/v1/account/usage            /v1/usage_records
/v1/me                       /v2/billing
/v1/api_keys
/v1/models/{provider}/{model}             ← 404
/v1/models/{provider}/{model}/pricing     ← 404
/v1/applications/{provider}/{model}       ← 404
```

**`api.alpha.fal.ai` is gRPC, not REST.** Every path returns 200
with `content-type: application/grpc, grpc-status: 2, grpc-message:
"Bad method header"`. This is the gRPC catch-all for malformed
requests, not real endpoint coverage.

**What DOES exist as public REST:**

| Endpoint                            | Pricing data?  | Notes |
|-------------------------------------|----------------|-------|
| `GET https://api.fal.ai/v1/models`  | ❌ NONE        | Returns `{ models: [{ endpoint_id, metadata: { display_name, category, status, tags, thumbnail_url, model_url, license_type, date, group, kind, ... } }] }`. **No price field at any level.** |
| `GET https://fal.ai/api/models`     | ⚠ FREE TEXT    | Public-website API. Returns `{ items: [{ id, modelId, title, ..., pricingInfoOverride: "Your request will cost **$0.08** per image..." }] }`. `pricingInfoOverride` is a human-readable markdown string — NOT machine-parseable. Also has `hidePricing: boolean`. |

**Conclusion:** fal does NOT publicly expose a structured pricing
API (with `{ unit, unit_price_usd }` per model) or a usage-
aggregation API at any host or auth scheme I tested. The whole
Stage 9 design — `SyncFalPricingJob` consuming pricing, 
`ReconcileFalUsageJob` consuming usage — has no upstream data
source as designed.

**Re-test conditions** — re-run this discovery (the curl probes
above) when:
1. fal publishes a developer-portal-only API token (the current
   key is a queue-API token; an Account API might require a
   different token type).
2. fal announces an Account / Billing API publicly (watch
   docs.fal.ai changelog).
3. A pilot operator obtains direct dev contact at fal who can
   point to internal endpoints.

For the post-discovery design pivot, see TODO #40 (Stage 9 scope
revision — manual-pricing-only MVP path).

### Earlier reference (kept for context)

ARCHITECTURE.md §8.1 / §8.3 originally referenced:
- `GET /v1/models/pricing`
- `GET /v1/models/usage?start_date=...&end_date=...`

These were the INTENT at D1 time, written before C4 verified
the upstream surface. They do not exist as public REST endpoints
as of 2026-05-19.

Error format for api.fal.ai (different from queue.fal.run, observed
when probing non-existent paths):
```json
{ "error": { "type": "validation_error", "message": "Invalid request parameters" } }
```

## Error taxonomy (docs: model-apis/request-errors + model-apis/errors)

fal returns **two** error shapes, plus a machine-readable `error_type`:

**1. Request-level (infrastructure).** `{ "detail": "<text>", "error_type": "<code>" }`,
and `error_type` is ALSO in the `X-Fal-Error-Type` response header.
Statuses: 400 `bad_request`/`downstream_service_error`, 499
`client_disconnected`/`client_cancelled`, 500 `internal_error`/
`internal_server_error`/`downstream_service_unavailable`/`runner_server_error`,
502 `runner_incomplete_response`, 503 `runner_scheduling_failure`/
`runner_connection_*`/`runner_disconnected`, 504 `request_timeout`/
`startup_timeout`/`generation_timeout`. Runner/timeout errors are **transient
→ retryable**; client errors are not.

**2. Model-level (Pydantic validation / content).** `{ "detail": [{ "loc",
"msg", "type", "url", "ctx", "input" }] }`, status 422 (also 400/500). The
per-item `type` is the machine code: input validation (`missing`,
`greater_than`, `one_of`, `sequence_too_long`, image/audio/video/archive
checks…) AND **output/content** failures: `content_policy_violation`,
`no_media_generated`. ALL 422 are **non-retryable**.

⚠️ `detail[].input` echoes part of the user input (incl. the prompt).

### How we map it (`FalQueueProvider.mapHttpError`, packages/core)

| fal | our AppError | client status |
|---|---|---|
| 401/403 | `ProviderAuthError` | 500 |
| 404 | `NotFoundError` | 404 |
| **429** | `ProviderRateLimitError` (distinct from our per-project `RateLimitError`) | 429 |
| 422 `content_policy_violation`/`no_media_generated` | `ProviderContentError` | 422 |
| 422 (other = input validation) | `ValidationError` | 400 |
| 5xx | `ProviderUnavailableError` (retried on idempotent GET) | 502 |
| 499 / other 4xx | `ProviderError` | 502 |

We extract `error_type` (header → body `error_type` → `detail[].type` →
`error.type`) onto `AppError.providerErrorType`, surfaced in
`gateway_submit_failed_total{reason}` and (for completed-but-empty results)
`gateway_result_empty_total{reason}`. NOTE: `request_events.error_code` is
still not populated for `failed`/`timeout` rows — fal's status poll would need
to carry the error (open follow-up). 499 stays in the catch-all bucket (rare
as a received response); a narrow submit-retry on 503 `runner_scheduling_failure`
is deliberately NOT done (double-charge risk on unverified upstream behavior).

## URL idempotency caveat

`POST queue.fal.run/{app_id}` is **NOT idempotent** — retries spawn
duplicate jobs and double-bill. ARCHITECTURE.md §10.4 already pins
this: "Неидемпотентные (POST /submit) — без ретраев". Reinforced
here.

## Status enum (observed values)

- `IN_QUEUE` — submitted, not started
- `IN_PROGRESS` — actively running (not directly observed; documented)
- `COMPLETED` — finished, result available at `response_url`
- `FAILED` — fal-side error (not directly observed)
- `NOT_FOUND` — used in 404 status responses
- `ALREADY_COMPLETED` — used in 400 cancel responses
- `CANCELLED` — presumably; not observed

Our `requests.status` column in Postgres normalizes these. Mapping
TBD in Stage 4 implementation.
