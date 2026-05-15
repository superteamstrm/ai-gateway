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

ARCHITECTURE.md §8.1 / §8.3 reference:
- `GET /v1/models/pricing`
- `GET /v1/models/usage?start_date=...&end_date=...`

**Observed**: `/v1/models/pricing` without params returns 400
validation error. `/v1/users/me` returns 404 ("Route not found").
The exact paths and required params need to be verified against
fal's public docs in Stage 9 (sync-fal-pricing + reconcile-fal-usage).

Until verified, treat the §8.1/§8.3 URLs as the **intent**, not
ground truth. Stage 9 implementation must re-curl and adjust.

Error format for api.fal.ai (different from queue.fal.run):
```json
{ "error": { "type": "validation_error", "message": "Invalid request parameters" } }
```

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
