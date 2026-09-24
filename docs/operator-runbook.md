# Operator runbook

Operational procedures for running AI Gateway in production.
Living document — every Stage that adds operator-facing surface
should append to the relevant section.

This is the source-of-truth for **what an operator does** during
the workflows that don't have admin UI yet. Admin UI ships in
Stage 10+; until then everything here is CLI + SQL.

---

## Adding a production project (one-time per project)

Stage 12 C6 documents how to onboard a new app/backend onto the
gateway. Both shapes live in `projects` table (single source of
truth); auth method is determined by whether `firebase_aud` is
set:

  - **Firebase-backed mobile** (e.g. Cleaner Pro pilot): set
    `firebase_aud` to the Firebase project's JWT audience. The
    gateway validates incoming JWTs against this claim; no API
    key needed for the mobile clients.
  - **Backend service** (server-to-server): leave `firebase_aud`
    NULL. The service authenticates with an `agw_live_*` API
    key created in step 2 below.

A project can have BOTH — Firebase JWTs from the mobile clients
+ API key for the project's own backend cron jobs / admin scripts.
Both auth paths land in the same `projects` row.

### Pre-conditions

- Prod stack is up (`docker compose ps` shows all services
  healthy). If not, see `docs/server-setup.md §1-§16`.
- Operator has SSH access to the prod host as the `deploy` user.
- For Firebase-backed projects: the Firebase project ID is known
  (the operator team gets it from the app team — it's the value
  Firebase prints as "Project ID" in the console URL).

### Step 1: Insert the `projects` row

SSH to the prod host, then enter the postgres container:

```bash
ssh deploy@<server-ip>
docker exec -it ai-gateway-postgres psql -U gateway -d gateway
```

For a Firebase-backed mobile project:

```sql
INSERT INTO projects (name, firebase_aud, status, rate_limit_rpm, notes)
VALUES (
  'cleaner-pro-prod',                      -- Project name (operator convention: kebab-case, env-suffixed)
  'cleaner-pro-firebase-id',               -- Firebase project_id (becomes JWT `aud` claim)
  'active',                                -- 'active' | 'disabled' — 'disabled' blocks all auth
  60,                                      -- per-minute rate limit (NULL = system default)
  'Pilot mobile app — onboarded YYYY-MM-DD by <operator>'
)
RETURNING id;
```

For a backend service (API-key-only):

```sql
INSERT INTO projects (name, firebase_aud, status, rate_limit_rpm, notes)
VALUES (
  'cleaner-pro-backend-prod',              -- distinct name from the mobile project even if same product
  NULL,                                    -- NULL → no Firebase JWT path; API key only
  'active',
  300,                                     -- backend services usually need higher RPM than mobile
  'Cron + admin scripts; key rotated quarterly'
)
RETURNING id;
```

The `RETURNING id` prints the UUID of the new row — **copy this
UUID**; step 2 needs it. Then exit psql:

```sql
\q
```

### Step 2: Create the API key

Run inside a one-shot gateway container — this picks up the
docker-network DNS so `postgres:5432` / `redis:6379` resolve to
the live services (the `.env`'s prod URLs use those hostnames):

```bash
cd /opt/ai-gateway
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  run --rm gateway pnpm create-api-key \
    --project-id <UUID-from-step-1> \
    --label 'mobile-app-v1' \
    --env live
```

Running `pnpm create-api-key` directly on the HOST shell would
fail because the host can't resolve `postgres` / `redis` — only
the docker network can. The `run --rm gateway` form spins up a
short-lived gateway container that exits after the CLI finishes.
The prod overlay's env-null pattern (§13.2 ARCHITECTURE.md gotcha)
ensures the operator's `.env` URLs win over the dev compose's
hardcoded credentials.

`--env live` produces an `agw_live_*` key (32 chars base62 after
the prefix). `--env test` produces `agw_test_*` — use ONLY for
non-prod tooling (the prefix isn't a security boundary; it's a
"what is this for" hint).

Output looks like:

```
API key created.

  id:       <uuid>
  prefix:   agw_live_AbCd1234EfGh5678
  label:    mobile-app-v1
  project:  <project-uuid>

Plaintext (shown ONCE — store immediately):

  agw_live_AbCd1234EfGh5678IjKl9012MnOp3456
```

**The plaintext is shown EXACTLY ONCE.** The database stores only
a SHA-256 hash (per `ARCHITECTURE.md §7.2`). If you scroll past
the output OR your terminal flushes the scrollback, you cannot
recover the key — you'd need to create a new one and
re-distribute. Operator workflow:

1. Immediately copy the plaintext line.
2. Paste into 1Password (or your team's password manager) as a
   new item titled `<project-name>-api-key`. Include the
   prefix in the title for searchability.
3. Hand off to the project operator via the password manager's
   **secure share** feature (1Password's "Share via link" with
   24-hour expiry + view-once limit is the standard recipe).
4. Verify the recipient can read it. Once confirmed, the share
   link auto-expires.

### Step 3 (Firebase-backed projects only): wire the mobile app

The mobile app obtains a Firebase ID token via the Firebase
client SDK (existing app code; no gateway-specific step here)
and sends it on every request as `Authorization: Bearer <token>`.

The gateway:
1. Validates RS256 signature against Google's JWKS endpoint.
2. Checks `aud` claim matches the `firebase_aud` we stored in
   step 1.
3. Caches the validation result in Redis until `exp`.

No mobile-side onboarding needed beyond setting the gateway URL
in the app's config.

### Invariants

- **Plaintext shown ONCE.** Don't email, Slack-DM, or paste in
  a shared doc. Lost → create new key.
- **`projects.name` is operator-convention-unique** — there's no
  DB unique constraint (Stage 8 punt; would block "rename a
  project without dropping its history"), but two projects
  sharing a name confuses every operator who looks at logs.
  Convention: kebab-case + environment suffix (`cleaner-pro-prod`,
  `cleaner-pro-staging`).
- **`projects.firebase_aud` IS unique** (DB-enforced — see
  `packages/core/src/db/schema/projects.ts:9`). Two projects
  can't claim the same Firebase audience.
- **Status `disabled` blocks ALL auth** for that project (both
  Firebase JWT and API key paths) on the DB-lookup path. Live
  requests continue to be served from the auth caches until the
  cached entries expire — see "Disabling a project" below for
  the cache-propagation semantics (API-key ≤ 60 s, JWT up to
  the token's `exp`). Use `FLUSHDB` if you need an immediate
  hard cut.
- **`fal_api_key` per-project override** is optional. NULL
  means the project uses the global `FAL_API_KEY` from `.env`.
  Set per-project only when the operator team has a specific
  reason (separate fal-side billing visibility, dedicated rate
  pool, etc.).
- **`rate_limit_rpm`**: NULL falls back to a hardcoded service
  default of **60 RPM** (see `DEFAULT_RPM` in
  `packages/core/src/auth/rate-limit-service.ts`). There is no
  env override on this knob yet — Stage 12 may wire one (see
  the `RateLimitService.defaultRpm` doc-comment). Mobile pilot
  is usually fine on the default; backend services often need
  200-500 — set the per-project value here. Adjust after first
  week of observed traffic via Grafana's "RPS by project" panel.

### Common scenarios

- **Pilot launch (Cleaner Pro mobile)**: one project row with
  `firebase_aud` set, one API key for the backend cron jobs.
  RPM: 60 (mobile only).
- **Multiple keys per project**: same `--project-id`, different
  `--label`. Each key independently revocable. Common pattern:
  one key per deploy environment (`backend-prod`, `backend-canary`).
- **Key rotation**: create new key with new label
  (`mobile-app-v2`), hand off to project team, wait for traffic
  to migrate (~24 hours), then **revoke** the old key row via
  `UPDATE api_keys SET revoked_at = NOW() WHERE id = '<old-uuid>'`
  (matches `ApiKeysRepo.revoke()` + `ARCHITECTURE.md §7.3` — the
  row is kept for audit; the active-key lookup filters
  `revoked_at IS NULL`). DO NOT `DELETE` — you'd lose the
  historical record of which key was used when. The gateway
  caches validity in Redis for 60 s, so revoke propagation is
  bounded by that.

### Disabling a project

To immediately stop all traffic for a project (compromise, pilot
end, contract dispute):

```sql
UPDATE projects SET status = 'disabled' WHERE id = '<project-uuid>';
```

The gateway's auth caches propagate the disable on different
timelines depending on the auth path:

- **API-key path** — `apikey:{hash}` Redis entries have a 60 s
  TTL (`ApiKeyService.cacheTtlSec` default), so revoke takes
  effect within at most ~60 s. Acceptable for most
  disable-an-API-key-only scenarios.
- **Firebase JWT path** — `jwt:{hash}` entries are cached
  until the JWT's own `exp` claim (Firebase ID tokens are 1 h
  by default — see `jwt-service.ts: ttlSec = expSec - now`).
  A disabled project can therefore continue to serve
  JWT-authenticated requests for **up to ~1 hour** unless the
  cache is purged. For pilot-end this is fine; for a
  compromise scenario it is NOT — use the nuclear option
  below.

For a hard, immediate cut on both paths, `redis-cli FLUSHDB`
(nuclear — clears every auth cache + every rate-limit window +
every other Redis-stored bit; causes a thundering-herd against
Postgres + the JWKS endpoint for a few seconds as every active
client re-validates from scratch).

### Cross-references

- `ARCHITECTURE.md §7.2` — API-key format, hashing (SHA-256),
  60 s Redis cache, lookup query.
- `ARCHITECTURE.md §7.3` — Управление API-ключами (CLI + revoke
  via `revoked_at`).
- `ARCHITECTURE.md §13.10` — seeds (why prod projects are
  manual SQL, not seeded via `seed-dev.ts`).
- `scripts/create-api-key.ts` — CLI source.
- `packages/core/src/db/schema/projects.ts` — table schema.

---

## Managing projects & pricing via Adminer (optional web UI)

The MVP has no purpose-built admin (§1 non-goal — "Веб-админка. На MVP —
прямой SQL + Grafana"). For a browser-based table editor — add/edit
projects and prices without hand-writing SQL — the compose stack ships
an optional **Adminer** service behind `--profile admin`. (Read-only
usage/spend monitoring lives in the Grafana "Projects — usage & spend"
board; Adminer is for **management** writes.)

### Bring it up + access (ssh-tunnel only)

```bash
# on the host:
docker compose --profile admin up -d adminer

# from your laptop — Adminer is NEVER exposed publicly (it's full DB
# access, including the plain-text projects.fal_api_key override):
ssh -N -L 8090:localhost:8090 <user>@<host>
# browse http://localhost:8090 and log in:
#   System = PostgreSQL,  Server = postgres,  Username = gateway,
#   Password = <POSTGRES_PASSWORD>,  Database = gateway
#   (dev creds: gateway / gateway / gateway; prod: from /opt/ai-gateway/.env)
```

### Safe workflows

| Table | Adminer | Notes |
|---|---|---|
| `projects` | ✅ add / edit | `status` (`active`/`disabled`), `rate_limit_rpm`, `notes`, optional `fal_api_key` override. `id` auto-generates. |
| `pricing` | ✅ add / edit | One row per `(provider, model, unit, source)`. **`source='manual'` beats `'auto'`** (CSV import writes `auto`); use `manual` for an operator override. `unit` ∈ image/megapixel/second/token; `unit_price_usd` = per-unit price. |
| `api_keys` | ⚠️ VIEW / revoke ONLY | **Never create keys here** — they're stored as `sha256(key)`; the plaintext is generated once by `pnpm create-api-key`. To revoke: set `revoked_at = now()` (auth cache clears within 60 s). |
| `request_events` | — | That's ClickHouse, not Postgres; Adminer here is Postgres-only. Use the Grafana dashboard / `clickhouse-client` for per-project usage. |

Edits take effect within the relevant cache TTL: pricing 5 min positive
/ 1 min negative, auth 60 s.

## Pricing maintenance (monthly cadence)

Stage 9 shipped `pricing` data as **operator-curated manual
workflow** because fal does not publicly expose a structured
pricing API (see `docs/integration-lessons.md` Lesson 5 for
the discovery record). Until that changes (TODO #40 in
`TODO.md` tracks the trigger), pricing rows are populated
through CSV import + direct SQL for manual overrides.

### 1. Monthly cadence steps

Run once per month, OR whenever fal announces a price change
(check the fal Discord / changelog email — there's no
programmatic notification).

**1.1 Download the invoice / pricing schedule from fal.**

- Log in to https://fal.ai → Dashboard → Billing → Invoices.
- Download the most recent invoice (PDF or HTML — fal's UI varies).
- The invoice has a per-model breakdown with prices per unit
  (image, megapixel, second, token).

**1.2 Convert to CSV.**

- Open a spreadsheet (Sheets / Excel / Numbers).
- Create a sheet with the four required columns:
  `provider`, `model`, `unit`, `unit_price_usd`.
- Type each model + unit + price as a separate row.
  Format example:

```csv
provider,model,unit,unit_price_usd
fal,fal-ai/flux/dev,image,0.025
fal,fal-ai/flux/schnell,image,0.003
fal,fal-ai/flux/pro,image,0.05
fal,fal-ai/whisper,second,0.0001
fal,fal-ai/sd-3.5-large,image,0.065
```

- Export as CSV (File → Download → CSV).
- Save to a known location, e.g.
  `~/Documents/fal-pricing-2026-05.csv`.

**1.3 Verify CSV with a dry-run check (optional but recommended).**

```bash
# Inspect first 10 lines + check encoding.
head -10 ~/Documents/fal-pricing-2026-05.csv
file ~/Documents/fal-pricing-2026-05.csv
# Expected: "UTF-8 Unicode text" (BOM-prefix is tolerated by
# the importer if Excel added one)
```

**1.4 Run the CSV import.**

```bash
pnpm sync:pricing-from-csv ~/Documents/fal-pricing-2026-05.csv
```

**Pass an ABSOLUTE path.** `pnpm` runs the script with its cwd in
`scripts/`, so a repo-relative path fails with a confusing
`ENOENT: ... 'ops/pricing/gemini.csv'` — the same error text as the
production case in §1a, but a different cause. For the in-repo CSV:

```bash
pnpm sync:pricing-from-csv "$PWD/ops/pricing/gemini.csv"
```

Per-row outcomes print to stdout as JSON-lines; the final line
is a summary. Example:

```
{"lineNumber":2,"outcome":"inserted"}
{"lineNumber":3,"outcome":"updated"}
{"lineNumber":4,"outcome":"unchanged"}
{"status":"success","csvPath":"...","counts":{"inserted":1,"updated":1,"unchanged":1,"row_rejected":0}}
```

**1.5 Verify in DB.**

```sql
SELECT provider, model, unit, unit_price_usd, source, effective_from
FROM pricing
WHERE source = 'auto'
ORDER BY effective_from DESC
LIMIT 20;
```

`effective_from` should be within the last minute for every
row touched.

### 1a. Running the import ON PRODUCTION

The command in step 1 above assumes a laptop with `POSTGRES_URL` pointing
at a reachable database. **On the production host it does not work as
written**, and the failure is confusing:

```
{"status":"fail","fileError":"read failed: ENOENT: ... 'ops/pricing/gemini.csv'"}
```

`.dockerignore` excludes `ops/`, so the CSV is NOT in the runtime image —
`scripts/` is (it is a workspace package and must be), `ops/` is not:

```
$ docker run --rm ai-gateway:dev ls /app
migrations  node_modules  package.json  packages  pnpm-lock.yaml  pnpm-workspace.yaml  scripts  tsconfig.base.json
```

Mount the directory and pass an absolute in-container path:

```bash
cd /opt/ai-gateway
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  run --rm -v /opt/ai-gateway/ops/pricing:/csv:ro \
  gateway pnpm sync:pricing-from-csv /csv/gemini.csv
```

Expect one JSON line per row plus a summary:

```json
{"status":"success","csvPath":"/csv/gemini.csv","counts":{"inserted":2,"updated":0,"unchanged":26,"row_rejected":0}}
```

### 1b. Scheduling a FUTURE price change (effective_from)

Providers announce price changes ahead of time — Google's
`gemini-3.6-flash` is $0.75/$3.75 per 1M tokens through 2026-12-31 and
doubles to $1.50/$7.50 on 2027-01-01. Remembering to edit a CSV on New
Year's Day is not a plan.

**Enter the future price now.** The lookup already handles it — this needs
no code change, and it was verified end to end on 2026-09-24:

- `PricingRepo.findActive*` filters `effective_from <= now()`, so a
  future-dated row is invisible until its date arrives;
- it orders `source DESC, effective_from DESC`, so once the date passes the
  `manual` row outranks the `auto` one;
- the unique key is `(provider, model, unit, source)`, so one `auto` and one
  `manual` row coexist per model+unit;
- `sync:pricing-from-csv` only ever writes `source='auto'`, so the scheduled
  row **survives every routine re-sync** (verified: re-running the import
  left it untouched).

```sql
-- run on the prod Postgres
INSERT INTO pricing (provider, model, unit, unit_price_usd, source, effective_from, notes)
VALUES ('google','gemini-3.6-flash','token_input',  0.00000150,'manual','2027-01-01T00:00:00Z','Google list price doubles 2027-01-01'),
       ('google','gemini-3.6-flash','token_output', 0.00000750,'manual','2027-01-01T00:00:00Z','Google list price doubles 2027-01-01'),
       -- 3.7 and 3.8 carry the SAME introductory pricing and the same
       -- 2027-01-01 doubling. Entered now, before any app adopts them.
       ('google','gemini-3.7-flash','token_input',  0.00000150,'manual','2027-01-01T00:00:00Z','Google list price doubles 2027-01-01'),
       ('google','gemini-3.7-flash','token_output', 0.00000750,'manual','2027-01-01T00:00:00Z','Google list price doubles 2027-01-01'),
       ('google','gemini-3.8-flash','token_input',  0.00000150,'manual','2027-01-01T00:00:00Z','Google list price doubles 2027-01-01'),
       ('google','gemini-3.8-flash','token_output', 0.00000750,'manual','2027-01-01T00:00:00Z','Google list price doubles 2027-01-01');
```

Verify both the present and the future answer:

```sql
-- today -> the auto row
SELECT unit, unit_price_usd, source FROM pricing
WHERE provider='google' AND model='gemini-3.6-flash' AND unit='token_output'
  AND effective_from <= now()
ORDER BY source DESC, effective_from DESC LIMIT 1;

-- what it will return after the switch (substitute the date for now())
SELECT unit, unit_price_usd, source FROM pricing
WHERE provider='google' AND model='gemini-3.6-flash' AND unit='token_output'
  AND effective_from <= '2027-01-02'::timestamptz
ORDER BY source DESC, effective_from DESC LIMIT 1;
```

**Make this part of adding a price, not a follow-up task.** When a provider
publishes a current AND a future rate on the same page, enter both in the
same sitting: the CSV row for today, the manual row for the change. Nothing
then has to be remembered.

Two limits worth knowing:
- The CSV format has no `effective_from` column, so scheduled rows go in by
  SQL as above. Giving the CSV that column would make the whole thing
  declarative and is worth doing if this becomes routine.
- Only ONE future row per (model, unit) can exist, since `manual` is a
  single slot. A second change needs the first to be superseded by then.

### 1c. Backfilling rows that were written unpriced

Adding a rate prices future requests only — `cost_usd` is stamped onto the
`request_events` row at terminal time. But the rows already written are
**recoverable**, because the row stores `input_tokens` / `output_tokens`
next to the NULL cost. So this is a ClickHouse mutation, not a lost cause.

It matters more than it sounds. On 2026-09-24 `gemini-3.6-flash` had 20787
unpriced requests across ten projects — roughly $122 of real spend absent
from Grafana, from `/v1/admin/usage`, and from every per-project report.

```bash
# 1. What can be fixed, and which models the pricing table can now price
ops/scripts/backfill-unpriced-cost.sh

# 2. Dry run — reports, writes nothing. This is the default.
ops/scripts/backfill-unpriced-cost.sh gemini-3.6-flash

# 3. Write
APPLY=1 ops/scripts/backfill-unpriced-cost.sh gemini-3.6-flash
```

`LOCAL=1` runs the whole thing against the dev docker-compose stack;
`PROVIDER=` and a trailing `[days]` narrow the scope further.

Four properties worth knowing, because they are what make it safe to run:

- **The rate is read from the `pricing` table, never typed on the command
  line.** Same predicate and ordering as `PricingRepo.findActive*`, so a
  backfill cannot disagree with what the live path would have charged. A
  price passed as an argument is a second source of truth, and a wrong cost
  is invisible — it looks exactly like a right one.
- **It refuses when the target rows carry a `request_billing` charge**
  (exit 4). Total spend is `request_events.cost_usd +
  request_billing.fal_cost_usd` and the admin export ADDS them, so writing
  our estimate onto a row the provider already charged for double-counts
  the money everywhere. This is why an unpriced `fal` or `pika` model is
  **not** something to fix here: its real cost is already in
  `request_billing`, and `unpriced` only means we hold no estimate of our
  own.
- **Zero-token rows are left alone.** A chat request that failed before
  Google returned a usage block has 0/0 tokens; pricing it at $0 would
  assert it was free, which is a different claim from "we do not know". So
  `still_unpriced` is normally non-zero after a successful run.
- **It is idempotent.** The predicate includes `is_unpriced = 1`, so a
  second run finds nothing and cannot double-apply.

The rate applied is the one active **today**, applied uniformly across the
window — an estimate, not a replay of history. That is the best available
figure (the rows are unpriced precisely because no rate existed at the
time), but a mid-window provider price change is flattened by it.

Verified end to end on 2026-09-24 against the dev stack: two priceable rows
(1000000/500000 and 700/300 tokens at $0.75/$3.75 per 1M) produced exactly
the hand-computed $2.62665, the zero-token row stayed unpriced, a charged
`fal` row was refused with exit 4, and a second apply changed nothing.

### 1d. When Google publishes more than one rate for a model

The CSV holds exactly one `token_input` and one `token_output` rate per
model, keyed `(provider, model, unit, source)`. Google's page frequently
publishes several. Each collision needs a deliberate choice, recorded here
so the next import does not silently make a different one.

**Two output rates on image models** — e.g. `gemini-3-pro-image` is $12 per
1M for "text and thinking" output and $120 per 1M for image output;
`gemini-3.1-flash-lite-image` is $1.50 vs $30. We receive only Google's
token counters, which do not say which kind the tokens were, so the two
cannot be told apart after the fact.

Entered: **the image rate**. These ids exist to generate images, so the
image rate is right for the overwhelming majority of calls, and the failure
mode of the other choice is worse — a 10× under-count of real spend looks
like a cheap model rather than like a missing number. A text-only call to an
image model is over-charged 10× in our estimate as a result; if that ever
becomes a meaningful share of traffic, splitting the unit is the fix.

**Input tiered by context length** — `gemini-2.5-pro` is $1.25 per 1M up to
200k input tokens and $2.50 above; output $10 → $15. `gemini-3.1-pro-preview`
is $2 → $4 and $12 → $18. `gemini-2.5-computer-use` likewise.

Entered: **the ≤200k rate**, because the schema cannot express the tier —
`(provider, model, unit, source)` admits one row, and `unit` is an enum of
`image | megapixel | second | token | token_input | token_output` with no
notion of a threshold. Long-context requests are therefore **under-priced,
by up to 2×**. Whether that matters is measurable, not a judgement call:

```sql
SELECT model, countIf(input_tokens > 200000) AS long_ctx, count() AS total
FROM request_events
WHERE provider = 'google' AND ts >= now('UTC') - INTERVAL 720 HOUR
GROUP BY model HAVING long_ctx > 0
```

If that returns nothing, the limitation is theoretical. Fixing it properly
means a threshold column on `pricing`, a widened unique key, a tier-aware
`findActiveByUnit` (the token count is already known at pricing time), and a
CSV column — roughly 1.5–2 days with tests and a migration.

**Input tiered by modality** — audio input is dearer than text on several
models. Same limitation, same choice: the text rate is entered. Our chat
path is text and images today, so this is currently inert.

**A `-preview` id that is not on the page** — `gemini-3-pro-image-preview`
is in live traffic but Google lists only `gemini-3-pro-image`. Entered:
**the non-preview rate, unchanged**. Google has not historically discounted
preview aliases of a released model. This one is a guess, and the honest
alternative — leaving it unpriced — reports $0 for real spend, which is a
worse kind of wrong than a rate that may be off.

### 2. CSV format spec

Required columns (in **any order**, but exact set):

| Column | Type | Constraint |
|---|---|---|
| `provider` | string | Non-empty. In practice always `google` — see below |
| `model` | string | Non-empty; the exact `request_events.model` value |
| `unit` | enum | One of `image`, `megapixel`, `second`, `token`, `token_input`, `token_output` |
| `unit_price_usd` | Decimal string | Positive, ≤ 8 decimal places |

The `'fal'`-only note this table used to carry is obsolete, and in a
misleading direction: **`ops/pricing/` ships exactly one CSV,
`gemini.csv`, and every row in it is `google`.** The queue providers do
not need one — fal reports its charge through its billing-events API and
Pika inline on the terminal job read, both landing in `request_billing`.
A CSV rate for a queue model is not just unnecessary, it is harmful:
the admin export ADDS our estimate to the provider's charge (see §1c).

Encoding rules:
- UTF-8 (BOM tolerated; Excel often adds one).
- LF or CRLF line endings (both work).
- NO quoted values — our domain (fal model names, unit enums,
  Decimal strings) never contains commas. A cell with a comma
  triggers a "cell count mismatch" rejection.

Two rows for the same `(provider, model)` with **different
units** are valid (e.g. `fal-ai/flux/dev` priced both per
image AND per megapixel) — they land as two distinct rows.

### 3. Common errors + remediation

**Error: `Header columns do not match required set ...; missing:
unit_price_usd; unexpected: price_usd`**

You typo'd `price_usd` instead of `unit_price_usd` (common
mistake). Fix the header in the CSV; re-run.

**Error: `Header columns do not match required set ...; unexpected:
notes`**

You added an extra column (e.g. operator-note column for your
own reference). The importer is strict — remove the extra
column from the CSV before re-running. If you want to add
operator notes per-row, use the direct SQL `UPDATE pricing SET
notes = '...'` after import (see §4 below).

**Error: `duplicate (provider, model, unit) in CSV — ALL
occurrences rejected; dedupe and re-run`**

You have two rows for the same key — most likely a
copy-paste error in the spreadsheet. The importer rejects
**all** occurrences (not "first wins" or "last wins") to
force you to pick the intended value explicitly.

Action: open the CSV, find duplicate `(provider, model, unit)`
combinations (use a spreadsheet's COUNTIF or a quick `awk`),
delete the wrong one, re-run.

**Error: `unit_price_usd must be a positive Decimal-parseable
string with ≤ 8 decimal places`**

Caused by one of:
- Negative price (operator typed `-0.025`) — fix sign.
- Zero price (`0` or `0.00`) — pricing-of-zero is a sentinel
  guard; if you really want a $0 model, use a manual SQL
  override (§4) instead of the CSV path.
- Value isn't parseable as Decimal (`0.025USD`, `0,025`
  European comma) — write a plain decimal string.
- More than 8 decimal places (`0.123456789`) — round to 8.

**Error: `Cell count mismatch: expected 4, got 3`**

Row has too few cells. Either a missing value (operator
forgot to fill in `unit_price_usd`) or a row with a comma
inside a cell value (we don't support quoted cells — model
names with commas are theoretically rejected but fal doesn't
use them).

**Error: file path → `read failed: ENOENT`**

The CSV file doesn't exist at the path you passed. Check the
path; absolute paths are safest.

**Result: `status: 'fail'`** with `fileError` in summary.
Nothing was written to DB. Fix the CSV and re-run; the import
is idempotent at the file level (a fail leaves DB untouched).

**Result: `status: 'partial'`** with `row_rejected > 0`.
Some rows landed, some were rejected. The successful rows ARE
in the DB. Re-run is safe: re-importing the WHOLE CSV after
fixing the rejected rows will hit "unchanged" for the
already-landed rows and "inserted" / "updated" for the fixed
ones. No double-billing risk.

### 4. Manual SQL override (decision I — manual rows immutable from sync)

Sometimes you need a price that's different from what fal
publishes — pilot project pricing dispute, custom contract,
internal-test discount. Use a **manual row** that side-channels
the auto row:

```sql
-- Add an operator override at $0.99/image for fal-ai/flux/dev.
-- The auto row stays untouched and the sync CLI never touches
-- this manual row (decision I from D1, enforced by upsertAutoRow
-- which hard-codes source='auto').
INSERT INTO pricing (provider, model, unit, unit_price_usd, source, notes, effective_from)
VALUES (
  'fal',
  'fal-ai/flux/dev',
  'image',
  0.99,
  'manual',
  'Pilot Cleaner Pro: contracted higher rate per agreement #1234',
  now()
);
```

**Read preference**: `PricingService.getPrice` prefers the
manual row when both exist (`ORDER BY source DESC, effective_from
DESC LIMIT 1` — `'manual' > 'auto'` alphabetically; see
`pricing.ts` source-enum JSDoc + TODO #39 for the
lexicographic-dependency caveat).

**To remove a manual override** (restore auto-pricing for the
key):

```sql
DELETE FROM pricing
WHERE provider = 'fal'
  AND model = 'fal-ai/flux/dev'
  AND unit = 'image'
  AND source = 'manual';
```

**To update a manual override** (change the price):

```sql
UPDATE pricing
SET unit_price_usd = 1.25,
    notes = 'Renegotiated contract, effective 2026-06-01',
    effective_from = now()
WHERE provider = 'fal'
  AND model = 'fal-ai/flux/dev'
  AND unit = 'image'
  AND source = 'manual';
```

**To list all manual overrides:**

```sql
SELECT provider, model, unit, unit_price_usd, notes, effective_from
FROM pricing
WHERE source = 'manual'
ORDER BY provider, model, unit;
```

---

## Billing reconciliation (monthly or per-incident)

Stage 9 shipped reconciliation as **operator-triggered manual
entry** since fal doesn't expose a Usage API. The CLI aggregates
gateway-side cost from ClickHouse and compares to a fal-billed
total the operator enters by hand.

### 1. Monthly cadence steps

**1.1 Download the fal invoice for the target UTC calendar day.**

- Log in to https://fal.ai → Dashboard → Billing → Invoices.
- For monthly reconciliation, the invoice covers the WHOLE
  month; pick one UTC day at a time when entering values.
  (Why per-day: matches the `billing_reconciliation` table's
  one-row-per-day shape from §8.4; you can re-aggregate across
  rows via SQL `SUM(fal_billed_usd) GROUP BY EXTRACT(MONTH
  FROM period_date)` if you want a monthly summary.)
- Read the invoice's per-day breakdown. Most fal invoices show
  daily totals; if yours doesn't, contact fal support to ask
  for a per-day CSV export.

**1.2 Run the reconcile CLI per day.**

```bash
# Single day, no note:
pnpm reconcile:enter-manual 2026-05-18 1234.56

# With operator annotation (recommended — shows up in
# details.operator_note for audit forensics):
pnpm reconcile:enter-manual 2026-05-18 1234.56 \
  --note "From May invoice, line 18"
```

The CLI:
- Validates the date (YYYY-MM-DD, must not be in future, warn
  if > 365 days ago).
- Validates the amount (positive Decimal, warn if > $10,000).
- Queries ClickHouse for our aggregate over the UTC day.
- Persists the row with drift classification.
- Prints a JSON summary to stdout + human summary to stderr.

Example stderr output:
```
[reconcile:enter-manual] SILENT: period=2026-05-18 fal=$1234.56 gateway=$1230.40 drift=0.336% events=1843
```

**1.3 Inspect the result.**

```sql
SELECT period_date, fal_billed_usd, gateway_recorded_usd, drift_percent, drift_level
FROM billing_reconciliation
ORDER BY period_date DESC
LIMIT 10;
```

For drift > silent, investigate per §3 "Drift troubleshooting"
below.

### 2. Re-running for the same day (corrections)

Re-running with a corrected `fal_billed_usd` is idempotent +
preserves audit history:

```bash
# Initial entry — operator's first attempt.
pnpm reconcile:enter-manual 2026-05-18 1234.56 --note "initial"

# Operator notices a discrepancy with fal support; gets a
# corrected invoice. Re-runs the same period:
pnpm reconcile:enter-manual 2026-05-18 1250.00 \
  --note "after fal support ticket #1234"
```

The CLI:
- Detects the existing row for `2026-05-18`.
- Emits `[reconcile:enter-manual] ... [OVERWROTE]` in the human
  summary.
- Writes a warn-log `event: 'reconcile_overwrite'` with the
  previous fal-billed value + drift level so anyone scanning
  logs sees the change.
- Persists the new values to the parent columns AND pushes
  the previous snapshot to `details.history[]`.

The audit trail is visible in SQL:

```sql
SELECT period_date,
       fal_billed_usd AS current_fal_billed,
       jsonb_array_length(details->'history') AS rerun_count,
       details->'history' AS history
FROM billing_reconciliation
WHERE period_date = '2026-05-18';
```

Each `history[]` entry contains `fal_billed_usd`,
`gateway_recorded_usd`, `drift_percent`, `drift_level`,
`entered_at`, `cli_version`, `operator_note` from that
previous re-run.

### 3. Drift troubleshooting

Drift = `(fal_billed - gateway_recorded) / fal_billed × 100`
(Decimal). Levels:

| % range | Level | Action |
|---|---|---|
| `< 1%` | silent | No action — rounding noise expected from per-request Decimal arithmetic |
| `1–5%` | moderate | Investigate per-model. Common causes: pricing changed mid-period and operator hasn't re-run CSV import yet; some requests recorded with `is_unpriced=1` |
| `> 5%` | significant | **Material divergence** — investigate same-day. Check ClickHouse `request_events` for `is_unpriced=1` rows in the period; compare per-model totals between our aggregate and the fal invoice line items |

Common drift causes:
1. **Pricing changed mid-period** — fal updated a price; you
   re-ran CSV import after the period started. Gateway-side
   `cost_usd` reflects the OLD price for events before the
   import; fal's invoice reflects the NEW price for all
   events. Re-running reconcile after applying the new
   price won't fix historical events (they're stamped with
   the price-at-time-of-write). Accept the drift and
   re-run sync earlier next month.
2. **Models without prices** (`is_unpriced=1` in
   `request_events`) — we billed the request as $0 but fal
   charged for it. Check ClickHouse:
   ```sql
   SELECT model, count(), sum(latency_ms)
   FROM request_events
   WHERE ts >= '2026-05-01' AND ts < '2026-06-01' AND is_unpriced = 1
   GROUP BY model ORDER BY count() DESC;
   ```
   If a model shows up: add it to next CSV import; close the
   gap going forward (won't backfill the missed period).
3. **Special-case `fal_billed = 0` with `gateway_recorded > 0`** —
   drift is undefined (NULL); classified `significant`; lookup
   the event tag `reconcile_unexpected_gateway_charges` in
   logs. Most likely cause: a period with no fal-billed
   activity but our gateway recorded some test traffic
   (operator-test, smoke test, etc.). Annotate the row via
   `details.notes` SQL update if you want a record.

---

## Where to find logs

### Per-event tags

Structured-log events use `event: '...'` for grouping. Search
in Loki / Sentry / local stdout by event tag:

**Pricing-import events:**
- `pricing_csv_file_error` — file read failed (ENOENT, perm)
- `pricing_csv_header_invalid` — header columns wrong
- `pricing_csv_empty` — header-only CSV
- `pricing_csv_row_upsert_failed` — single-row UPSERT failed
  (rare; DB hiccup or constraint violation)

**Reconcile events (Stage 9 C7):**
- `reconcile_drift_moderate`
- `reconcile_drift_significant`
- `reconcile_unexpected_gateway_charges` (fal=0 + gw>0
  special case)

### PromQL placeholders (Stage 11)

Stage 11 wires Prometheus + Grafana. Until then these are
documentation of the metric labels that will be available; the
PromQL queries are recipes for the dashboards.

```promql
# Per-row import outcome rate (last 5min sliding window).
rate(worker_pricing_sync_outcomes_total[5m])

# Just rejections — alert if non-zero indicates operator
# typo or schema drift.
rate(worker_pricing_sync_outcomes_total{outcome="row_rejected"}[5m])

# Reconcile drift trend over the last 30 days.
billing_reconciliation_drift_percent
```

**NULL filtering for `billing_reconciliation_drift_percent`**:
the metric exposes `drift_percent` from `billing_reconciliation`
which is NULL for the `fal=0 + gateway>0` special case (see
ARCHITECTURE.md §8.4). Aggregations must filter:

```promql
# Average drift over the last 7 days, excluding the NULL
# special-case rows.
avg_over_time(billing_reconciliation_drift_percent[7d])
# Note: Prometheus naturally skips NaN in avg_over_time, so
# this works as-written. The note is for operators who pull
# the raw rows via SQL — there `drift_percent IS NOT NULL`
# is required in any AVG / SUM.
```

Tracked formally in TODO #38 ("PromQL recipes for billing
reconciliation").

---

## Why stats may seem outdated (Stage 10 — /v1/stats/me)

`GET /v1/stats/me?period=...` is cached in Redis for **60 seconds**
per `(project_id, period)` tuple. An operator who runs a request,
fires more inference work, then immediately re-runs the stats call
will see **stale numbers until the TTL expires**.

This is intentional. ClickHouse aggregation across 30 days of
`request_events` for a high-traffic project costs ~50–200 ms; doing
it on every dashboard refresh would burn CH cycles for no gain.
60 s matches the typical Grafana panel refresh cadence and the
"check usage" reflex pattern operators actually use.

### Symptoms

- "I just ran 100 requests but `request_count` is still 0."
- "The dashboard says X but the SQL query against
  `request_events` shows X+N."
- "My cost line hasn't moved in a minute even though I'm seeing
  new completions in the live tail."

### How to confirm cache vs. live data

The diagnostic counters are `gateway_stats_cache_hits_total`
paired with `gateway_stats_cache_misses_total` (both labeled by
`period`). Each `/v1/stats/me` call increments exactly one of
these depending on outcome.

```promql
# Hit ratio over the last 5 minutes. Above ~0.5 means most
# operator requests are served from cache (expected steady state).
sum(rate(gateway_stats_cache_hits_total[5m]))
  / sum(rate(gateway_stats_requests_total[5m]))
```

If the operator is investigating "are MY stats stale":

  - **Single-shot path**: look at the response — the
    `period_start_utc` / `period_end_utc` ISO strings anchor the
    window. They stay stable across cache hits, so an end stamp
    that's 50+ seconds in the past confirms a cache hit.
  - **Server-side path**: enable debug logging on the gateway
    (`LOG_LEVEL=debug`). The StatsService logs
    `'stats: cache hit'` with `projectId` and `cacheKey` whenever
    a hit happens. The absence of that log line on a fresh call
    proves it was a miss (live CH query).

### Forcing a refresh

There is no `?nocache` query param by design — exposing one would
let a misbehaving client trivially bypass the cache and DDoS the
ClickHouse aggregate path.

Operator escalation path:

  1. **Wait 60 s.** Eight out of ten "stale stats" reports resolve
     here. Tell the user the bound.
  2. **DEL the cache key**: `redis-cli DEL "stats:{project_uuid}:{period}"`
     (substitute the project's UUID and the period — `24h` /
     `7d` / `30d`). Next call will miss → fresh CH query → SETEX
     with fresh 60 s TTL. This is the only legitimate "force
     refresh" path; document it in the support ticket so we can
     audit operator use over time.
  3. **If the operator keeps DEL'ing**: their dashboard refresh
     cadence is faster than 60 s. That's a process problem
     (Grafana panel set to 10 s refresh against an endpoint built
     for 60 s); the answer is to widen their panel cadence, not
     to shrink the TTL.

### Why no per-event cache invalidation

Events arrive at up to ~1 k RPS during peak hours. Invalidating
the cache on every `request_events` INSERT would turn the cache
into a write-amplifier with a worse hit rate than TTL — and
multiple aggregation reads per minute (which is what the cache is
*for*) would never get any benefit. The 60 s TTL is the right
trade-off; see `ARCHITECTURE.md` §6.6 caching section for the
full reasoning.

### Cache-corruption recovery

If `StatsResponseSchema` rejects a cached payload (Zod parse
failure or shape mismatch), the StatsService:

  1. DELs the corrupted key.
  2. Emits `gateway_stats_cache_corruption_total{period}`.
  3. Falls through to ClickHouse and re-populates the cache.

Operators do not need to intervene — the corruption metric
should stay at zero in steady state. A non-zero rate indicates
either a deploy that changed the response schema without
versioning the cache key, OR external corruption (someone
manually setting the Redis key). Both are deploy / ops issues,
not user-facing data loss.

---

## Monthly backup restore drill

A backup that has not been restored is wishful thinking. Run BOTH
the Postgres + ClickHouse restore drills on the 1st of every
month. Log the result here (one line: date + Pg-OK/Pg-FAIL +
CH-OK/CH-FAIL + restored-row-counts).

Recipes live in `docs/server-setup.md §11.6`:

  - **Postgres**: pull yesterday's `pg-YYYYMMDDTHHMMSSZ.sql.gz`
    via rclone, restore into a scratch `postgres:16-alpine`
    container, assert `SELECT count(*) FROM projects > 0`.
  - **ClickHouse**: spin up a scratch `clickhouse-server:24-alpine`,
    `RESTORE DATABASE gateway FROM S3(...)` directly (symmetric
    with `BACKUP TO S3` per Stage 12 C4 / TODO #46), assert
    `SELECT count(*) FROM gateway.request_events > 0`.

**Trigger to escalate**:
  - Restore fails → investigate immediately. Backups may have
    been corrupted (silent rclone error, B2 retention misfire,
    pg_dump truncation). Roll forward from the next-oldest known-
    good snapshot AND open an incident for the corrupted chain.
  - `request_events` row count drops vs. last month's drill (with
    similar traffic) → silent data loss in the backup pipeline.
    Same escalation path.

**Operator drill log** (oldest at top — append-only):

| Date (UTC) | Pg result | CH result | Pg rows (projects) | CH rows (request_events) | Notes |
|---|---|---|---|---|---|
| _first entry will land on the 1st of the month after pilot launch_ | | | | | |

## Adding a second domain to the gateway

Done once for `qr.footclo.uk` on 2026-09-08. The procedure is designed so
the LIVE domain cannot be affected — read the reasoning, not just the steps.

### Why a separate site block

`{$API_DOMAIN}`'s certificate comes from `import /etc/caddy/origin/*.caddy`
and is issued for the `api-str.click` zone. A domain in a DIFFERENT zone
added as a second hostname on that block would be served that certificate.
Today Cloudflare is on **"Full"**, which does not validate the origin
certificate at all, so it would appear to work — and would turn into an
instant 526 the day the zone is moved to "Full (strict)", which it should
be. Hence one block per zone, each with its own `tls`.

### Why the certificate is NOT dropped in as `*.caddy`

That glob is imported INSIDE the api-str.click block. A `.caddy` file in
`ops/caddy/origin/` attaches its `tls` to THAT site. The second domain's
certificate is therefore referenced by explicit path and named `*.pem`, so
the existing `.gitignore` rule covers it.

### Why this needs no container recreate

`ops/caddy/origin/` and the Caddyfile are already bind-mounted, so nothing
in `docker-compose.prod.yml` changes. That means `caddy reload` instead of
`up -d` — and reload **validates the new config before swapping**, leaving
the running config in place if anything is wrong. A typo cannot take the
site down.

### Trap: rsync/scp of the Caddyfile does NOT reach the container

`docker-compose.prod.yml` bind-mounts a **single file**:

```yaml
- ./ops/caddy/Caddyfile:/etc/caddy/Caddyfile:ro
```

A single-file bind mount is bound to the **inode**. `rsync` and `scp` do
not overwrite in place — they write a temp file and `rename()` it, which
allocates a NEW inode. The host path then points at the new file while the
container keeps seeing the OLD one.

The failure is silent and convincing: `caddy validate` and `caddy reload`
both succeed, because they are reading the stale file. A second domain
added this way produces a Cloudflare **525** (TLS handshake failed) — Caddy
has no certificate for an SNI it does not know about.

Confirm in ten seconds:

```bash
$C exec caddy grep -c <new-hostname> /etc/caddy/Caddyfile      # 0 = stale
grep -c <new-hostname> /opt/ai-gateway/ops/caddy/Caddyfile     # >0 = host is fine
```

Two remedies:

```bash
# Preferred going forward — preserve the inode, so `caddy reload` works
# and no container restart is needed:
rsync -av --inplace <local>/ops/caddy/Caddyfile \
  root@<host>:/opt/ai-gateway/ops/caddy/Caddyfile
#   (or, on the host: `cat new > ops/caddy/Caddyfile`)

# Recovery once the inode has already diverged — reload cannot help,
# the container must re-bind:
$C up -d --force-recreate caddy
```

Validate the file the HOST actually has by mounting the DIRECTORY, which
sidesteps the inode problem entirely:

```bash
cd /opt/ai-gateway && set -a && . ./.env && set +a
docker run --rm -e ACME_EMAIL -e API_DOMAIN -e GRAFANA_DOMAIN \
  -v /opt/ai-gateway/ops/caddy:/etc/caddy:ro caddy:2.8 \
  caddy validate --config /etc/caddy/Caddyfile
```

Read its output: it logs one `skipping automatic certificate management`
line per configured domain. If the new hostname is not in that list, the
config Caddy is about to load does not contain it — whatever the file on
disk says.

Note `ops/caddy/origin` is mounted as a DIRECTORY, so certificates dropped
in there do not suffer this problem — only the Caddyfile does.

### Steps

```bash
C="docker compose -f docker-compose.yml -f docker-compose.prod.yml"

# 0. BLOCKING PRECONDITION. reload re-reads the WHOLE Caddyfile, so the
#    api-str.click certificate must still be on disk. If this shows only
#    tls.caddy.example, STOP and restore it first — otherwise reload drops
#    the live domain's TLS and Caddy will try (and fail) to get an LE cert
#    for a Cloudflare-proxied host.
ls -la /opt/ai-gateway/ops/caddy/origin/

# 1. Upload the new zone's certificate (from laptop). NEVER --delete here.
scp cert.pem root@<host>:/opt/ai-gateway/ops/caddy/origin/<domain>.cert.pem
scp key.pem  root@<host>:/opt/ai-gateway/ops/caddy/origin/<domain>.key.pem
ssh root@<host> 'chmod 600 /opt/ai-gateway/ops/caddy/origin/<domain>.key.pem'

# 2. Upload the Caddyfile (single file, no --delete, nothing else touched)
scp ops/caddy/Caddyfile root@<host>:/opt/ai-gateway/ops/caddy/Caddyfile

# 3. Validate INSIDE the container before applying anything
$C exec caddy caddy validate --config /etc/caddy/Caddyfile

# 4. Apply. Atomic: on failure the old config keeps serving.
$C exec caddy caddy reload --config /etc/caddy/Caddyfile

# 5. Verify BOTH domains, live one first
curl -sS https://api-str.click/health
curl -sS https://<domain>/health
$C logs caddy --since 2m | grep -iE "error|reload"
```

### Rollback

**The production host is NOT a git checkout** — it is populated by rsync.
So there is nothing to `git checkout`; keep a copy before you overwrite.

```bash
# BEFORE step 2, on the host:
cp /opt/ai-gateway/ops/caddy/Caddyfile \
   /opt/ai-gateway/ops/caddy/Caddyfile.bak-$(date +%F-%H%M)

# To roll back:
cd /opt/ai-gateway
cp ops/caddy/Caddyfile.bak-<stamp> ops/caddy/Caddyfile
$C exec caddy caddy reload --config /etc/caddy/Caddyfile
curl -sS https://api-str.click/health
```

Seconds, no restart, no effect on the gateway or the worker. The orphaned
`*.pem` files can stay — nothing references them once the block is gone.

Note the backup file must NOT be named `*.caddy` and must not live in
`ops/caddy/origin/` — either would get picked up by an import glob.

If reload itself refuses (bad config), **nothing happened**: Caddy is still
serving the previous configuration. Fix the file and reload again.

## Per-project generation report (CSV)

```bash
pnpm report:generations <project_id> [hours]      # default 24h
# or directly: ops/scripts/report-generations.sh <project_id> [hours]
```

Runs from an operator laptop, reads production over ssh, writes a CSV to
`~/Downloads/` and prints the failure summary to the terminal. Read-only —
nothing is written on the server.

`LOCAL=1` points it at the dev docker-compose stack instead, which is how
it is exercised without touching production.

### One row per GENERATION, not per analytics row

This is the part that matters, and it is why the report exists rather than
a hand-written query. A content-blocked generation writes TWO rows for one
request:

```
/v1/queue/submit  completed                                 <- reached terminal
/v1/queue/result  failed   content_policy_violation         <- returned nothing
```

Both carry the same `request_id` and `fal_request_id`. The job ran at the
provider and WAS charged for.

Counting raw rows double-counts. Filtering the `/v1/queue/result` rows out
is worse: the generation then reads as `completed`, and a project whose
generations were all blocked reports **0% errors**. Seen on `ai-babe`
2026-09-23 — three of seven generations blocked, and the naive query said
everything was fine.

The report groups by `request_id` and derives one outcome per generation:

| `outcome` | meaning |
|---|---|
| `ok` | completed and produced output |
| `no_output` | completed and charged, result empty or blocked |
| `failed` | provider rejected or errored the job |
| `timeout` | sweeper gave up waiting |

`fail_pct` counts everything that is not `ok` — from the caller's side a
blocked generation is the same disappointment as a failed one, except it
also cost money.

### Reading the output

- **`blocked_no_output` high** — not a gateway fault and not a provider
  fault: the model ran, was paid for, and the content filter stopped the
  result. Look at the prompts or input images on the app side.
- **`rejected before a job existed`** is a separate block: submit failures
  (`request_id = ''`), which cost nothing but still returned an error.
- **Wrong identifier** — the script checks `projects` first and prints the
  whole list on a miss, so an empty CSV is never ambiguous between "no
  traffic" and "wrong id". It wants `projects.id` (UUID), not
  `firebase_aud`.

### Chat is reported separately, and is not a rejection

`ChatService` writes `request_id: ''` — not because anything was rejected,
but because a synchronous completion never creates a `requests` row. The
report therefore splits on the ENDPOINT, never on the id:

| endpoint | meaning |
|---|---|
| `/v1/chat/completions` | a chat request; counted in its own block |
| `/v1/queue/submit` with an id | a generation |
| `/v1/queue/submit`, id empty | a genuine pre-dispatch rejection |
| `/v1/queue/result` | an annotation on a generation that returned nothing |

The CSV carries a `kind` column (`queue` / `chat`) for the same reason.

This was wrong until 2026-09-24: keying "rejected" off an empty id labelled
every successful chat call a rejection, and a chat-only project reported
zero generations while its whole traffic sat in the rejection bucket.

### A high `unpriced` count

`unpriced` means OUR pricing table had no rate for that request, so
`spend_usd` understates what was spent. The report lists the offending
(provider, model) pairs whenever the count is non-zero.

The cause is almost always one model id missing from
`ops/pricing/gemini.csv` — it is the only CSV shipped, and chat is priced
from it alone. Compare what the apps actually call against what is priced:

```bash
# what IS priced, on prod
$C exec -T postgres psql -U gateway -d gateway \
  -c "SELECT provider, model, unit, unit_price_usd, source FROM pricing ORDER BY provider, model, unit"
```

Fix: add `token_input` and `token_output` rows for the missing model to
`ops/pricing/gemini.csv`, then run the import. **On production that needs
the CSV mounted into the container** — `ops/` is not in the image; see
"Running the import ON PRODUCTION" in the pricing chapter. While you are
there, enter any announced FUTURE price as a scheduled `manual` row in the
same sitting (same chapter) — that is the only way it does not get
forgotten.

**This is not retroactive.** `cost_usd` is written onto the row when the
request goes terminal, so a new rate prices FUTURE requests only — rows
already in ClickHouse stay unpriced. If the historical spend matters,
reconstruct it from `input_tokens` / `output_tokens`, which the report
sums per model for exactly this purpose.

For fal and Pika, `unpriced` is expected and harmless: no CSV exists for
them by design, and their real charge arrives in `request_billing`
(the `actual_spend_usd` column) rather than from our table.

### What it cannot show

401, 429 and route-level 400s never reach ClickHouse — the plugins that
reject them have no stats buffer. The real client-visible error rate is
HIGHER than `fail_pct`. For those:

```bash
$C logs gateway --since 24h | grep -E '"statusCode":(401|429)'
```

`error_message` is always empty by design (CLAUDE.md §6.3), so `error_code`
is the whole machine-readable story; the human text is in the gateway log,
findable by `request_id`.

## Admin usage export

`GET /v1/admin/usage` — cross-project usage and spend. The only endpoint
that reads more than one project. Full contract in ARCHITECTURE.md §6.8.

### Enabling it

```bash
# Generate a real credential — minimum 32 chars, enforced at boot.
openssl rand -base64 36

# /opt/ai-gateway/.env
ADMIN_API_KEY=<the value>

cd /opt/ai-gateway
C="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
$C up -d --force-recreate gateway
$C logs gateway --tail=30 | grep -i "admin usage"
```

Expect `admin usage export enabled (GET /v1/admin/usage, header X-Admin-Key)`.
Unset the variable and restart to turn it off — the route is then not
mounted at all and returns 404, which is the correct safe default.

Gateway only. The worker does not read this variable.

### Using it

```bash
# One app
curl -sS -H "X-Admin-Key: $ADMIN_API_KEY" \
  "https://api-str.click/v1/admin/usage?firebase_aud=<aud>&from=2026-09-01&to=2026-10-01" | jq .

# Every app (omit firebase_aud)
curl -sS -H "X-Admin-Key: $ADMIN_API_KEY" \
  "https://api-str.click/v1/admin/usage?from=2026-09-01&to=2026-10-01" | jq '.totals'
```

`[from, to)` is half-open and UTC: `to=2026-10-01` excludes October 1st.
Max window 366 days.

### Reading the cost

`total_usd` is the sum of two columns, and both stay visible:

| Field | Source | Covers |
|---|---|---|
| `table_priced_usd` | our `pricing` table | Gemini chat (synchronous — nothing to bill afterwards) |
| `provider_reported_usd` | what the provider charged | fal, Pika |

They never both apply to one request, so the sum is total spend rather
than a double count. If `table_priced_usd` is 0 across the board that is
expected — `ops/pricing/` ships only `gemini.csv`.

**Cross-check against the provider** when a number looks wrong:

```bash
# Pika's own ledger for the same day
curl -sS -H "X-API-Key: $PIKA_API_KEY" \
  "https://api.dev.pika.art/billing/spend/daily?start_date=2026-09-01&end_date=2026-09-01"
```

A gap usually means one of: a charge that has not settled yet (fal's
billing-sync lags ~5 min and fal itself can take hours), spend made
outside the gateway (a curl straight to the provider has no `requests`
row), or `worker_pika_settle_outcomes_total{outcome="abandoned"}` firing
— a Pika charge we failed to record at all.

### An `orphaned` block in the response

Means ClickHouse holds spend under a `project_id` that no longer exists in
Postgres. It is reported separately so `totals` stays exactly the sum of
`projects[]`, but the money was real — add it when reconciling against a
provider ledger. Find the rows with:

```bash
$C logs gateway --since 24h | grep usage_orphan_project
```

### Window skew is real and is declared in the response

`window.events_filtered_on` is `request_events.ts`; `charges_filtered_on`
is `request_billing.billed_ts`. A request made at 23:59 can carry a
charge stamped the next day, so a single-day export can show requests
whose charge appears in the next one. Re-running a past window later
settles it. This is why a month-end report should be run a day or two
into the next month, not at 00:05.

### What it cannot tell you

`coverage.excludes` repeats this in every response, deliberately, so an
integration does not read absence as zero: **401, 429 and route-level
400s never reach ClickHouse.** They are rejected by plugins that have no
stats buffer, and exist only in the gateway logs. If someone asks "why
are my clients failing", this endpoint cannot answer for the three
commonest failures — go to the logs:

```bash
$C logs gateway --since 2h | grep -E '"statusCode":(401|429)'
```

### Rotating or revoking the key

Edit `ADMIN_API_KEY` in `.env` and recreate the gateway. There is no
per-key `revoked_at` and no expiry — one env var is the whole story
(TODO #54 if that stops being enough).

Every accepted call logs `event: "admin_read"` with the route, method
and caller IP, and never the key. That log is the only audit trail this
credential has:

```bash
$C logs gateway --since 24h | grep admin_read
```

An `admin_read` you cannot account for is an incident: rotate first, ask
questions after.

## Manual code deploy over rsync

The normal path is push-to-main (CI builds, ssh's in, migrates, restarts).
`rsync` is the manual alternative — used to try something on prod before it
is merged. Three things bite, in order of how expensive they are.

### 1. NEVER rsync with `--delete` without excluding the secrets

`ops/caddy/origin/` holds the Cloudflare Origin Certificate
(`cert.pem` / `key.pem` / `tls.caddy`). Those are gitignored, so they exist
ONLY on the server — a working copy has just `tls.caddy.example`. A
`--delete` sync therefore **deletes the production TLS material**, and does
it silently: Caddy keeps serving from its in-memory config, so nothing
breaks until the next Caddy restart, at which point `import
/etc/caddy/origin/*.caddy` matches nothing, Caddy falls back to auto-LE,
the HTTP-01 challenge cannot reach a Cloudflare-proxied origin, and the
site goes down.

```bash
rsync -av --delete \
  --exclude '.git' --exclude 'node_modules' --exclude '.env' \
  --exclude '.DS_Store' --exclude 'dist' --exclude 'coverage' \
  --exclude 'ops/caddy/origin/*.pem' --exclude 'ops/caddy/origin/tls.caddy' \
  ~/path/to/ai-gateway/ root@<host>:/opt/ai-gateway/
```

Rule of thumb: anything in `.gitignore` that lives on the server is a
deletion candidate. Today that is `.env` and the Caddy origin material.
Always `--dry-run` first and read the `deleting ...` lines.

If it already happened, re-issue the Origin Certificate (Cloudflare →
SSL/TLS → Origin Server → Create Certificate), restore the two `.pem` files
and copy `tls.caddy.example` → `tls.caddy`. `chmod 600 key.pem`.

### 2. The image is built on the host, and `up -d` does not build

`docker-compose.prod.yml` overrides `image:` only for caddy; gateway and
worker inherit `image: ai-gateway:dev` plus a `build:` stanza from the dev
compose, and `deploy.sh` never passes `--build`. After an rsync you MUST:

```bash
C="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
$C build gateway worker      # otherwise the containers keep the old code
$C run --rm gateway pnpm migrate:all
$C --profile observability up -d
```

Migrations are in the image, so build BEFORE migrating.

### 3. CI deploy and this host disagree about git

`.github/workflows/deploy.yml` (and `ops/scripts/deploy.sh`) begin with
`git fetch origin main` + `git reset --hard origin/main`. **The production
host is not a git checkout**, so that path cannot run there as written — it
fails at the fetch rather than overwriting an rsync'd tree.

Consequences worth knowing:
- A push to main does NOT silently replace a manual rsync here. It also
  does not deploy anything: the workflow errors out.
- rsync is therefore the ONLY working deploy path on this host today, and
  the rollback material above is the ONLY safety net — there is no commit
  to return to.
- If the CI path is ever wanted, the host needs to be converted to a real
  checkout first (`docs/server-setup.md §7`), which is its own migration.

### Rolling back a manual deploy

**The host is NOT a git checkout** — `/opt/ai-gateway` is populated by
rsync, so there is no `git reset --hard` to fall back on. Rollback material
has to be created BEFORE the deploy, or it does not exist.

Two things to capture, and the second one is what makes rollback fast:

```bash
# 1. Snapshot the source tree (contains .env and the TLS material — keep it
#    root-only). node_modules excluded, it is rebuilt anyway.
tar czf /root/ai-gateway-$(date +%F-%H%M).tgz \
    -C /opt --exclude='ai-gateway/node_modules' ai-gateway
chmod 600 /root/ai-gateway-*.tgz

# 2. Tag the CURRENTLY RUNNING image before `build` overwrites it.
#    Without this, rolling back means restoring source and rebuilding
#    (~5 min on this VPS). With it, rollback is a retag and a restart.
docker tag ai-gateway:dev ai-gateway:rollback-$(date +%F-%H%M)
docker image ls ai-gateway
```

Fast rollback — code only, no rebuild:

```bash
docker tag ai-gateway:rollback-<stamp> ai-gateway:dev
$C --profile observability up -d gateway worker
curl -fsS https://api-str.click/health
```

Full rollback — source too (config, ops files, migrations):

```bash
$C --profile observability down
tar xzf /root/ai-gateway-<stamp>.tgz -C /opt
docker tag ai-gateway:rollback-<stamp> ai-gateway:dev
$C --profile observability up -d
```

Additive schema migrations do NOT need rolling back — old code ignores new
columns. That is what makes the image-only rollback sufficient in practice.

Prune old rollback tags occasionally (`docker image rm ai-gateway:rollback-…`)
— this VPS has limited disk.

## Errors

Alert anchor target for `gateway_submit_failure_any`,
`gateway_chat_failure_any` and `pika_charge_abandoned`.

### `gateway_submit_failed_total{provider, reason}`

A submit that failed BEFORE a `requests` row existed, so it is invisible in
`gateway_requests_total`. `reason` carries the provider's own error type when
available (fal `error_type`, pika `ModelErrorCode`), else our `AppError` code,
else `ORPHAN` / `UNKNOWN`.

| reason | Meaning | Action |
|---|---|---|
| `PROVIDER_AUTH_FAILED` | The provider rejected our key | fal: check `FAL_API_KEY` / `projects.fal_api_key`. pika: check `PIKA_API_KEY`. |
| `insufficient_balance`, `cycle_limit_exceeded` | Pika account cannot pay | Top up. Every pika submit fails until then. |
| `admission_suspended` | Pika stopped the account administratively | Not a balance problem — contact Pika. |
| `membership_required` | Model needs a plan we do not have | Subscribe, or stop routing to that model. |
| `PROVIDER_UNAVAILABLE`, `TIMEOUT` | Upstream down or slow | Check the provider status page; usually self-resolving. |
| `ORPHAN` | Provider accepted the job but our INSERT failed | Real money spent on an untracked job. Grep `event: 'orphan_request'`. TODO #15. |

**Not counted here:** asking for a provider this deployment does not serve
(e.g. `provider: 'pika'` with no `PIKA_API_KEY`). That is a 400 raised before
the provider call, on purpose — a client typo must not page the on-call about
a provider that is perfectly healthy. It appears as a 400 in the access log,
not in this counter.

### `pika_charge_abandoned`

`pika-billing-settle` gave up re-reading a Pika charge that never became
durable. **This is real spend we failed to record** — the job ran and Pika
billed us, but no `request_billing` row exists, so per-project cost is
understated.

```bash
# On the host — find the abandoned rows:
docker compose logs worker | grep pika_charge_abandoned
```

Each line carries `requestId`, `externalId` (Pika's job id), `projectId`,
`attempts` and `lastState`. Read the charge by hand and reconcile:

```bash
curl -s -H "X-API-Key: $PIKA_API_KEY" \
  "https://api.dev.pika.art/v1/media/jobs/<externalId>" | jq .billing
```

Pika documents `pending` as clearing in well under a second and never
persisting past ~10 minutes. Repeated firing means their billing plane is
degraded — contact Pika.

### 503 from the edge — NOT one of our codes

The gateway never returns 503. Our vocabulary is 400/404/422/425/429 for
client- and state-errors, 500 for `PROVIDER_AUTH_FAILED` /
`PROVIDER_ACCOUNT`, 502 for `PROVIDER_ERROR` / `PROVIDER_UNAVAILABLE`, 504
for `TIMEOUT`. **A 503 means Caddy had no healthy upstream and the request
never reached the app** — so there will be nothing in the gateway log for it.

```bash
# The request will be here...
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  logs caddy 2>&1 | grep '"status":503' | tail
# ...and NOT here.
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
  logs gateway --tail=200
```

Historically the usual cause was a deploy: `up -d` recreates the gateway
container while Caddy keeps running, and Caddy's passive failure tracking
(`max_fails` / `fail_duration 30s`) pinned the single upstream down for a
fixed 30 seconds — long after the new container was already serving. Real
client traffic in that window got a hard 503. Measured on 2026-09-01:
container started 09:05:48, 503s ran 09:05:51 → 09:06:17.

That is fixed in `ops/caddy/Caddyfile` (passive checks off, `lb_try_duration
20s`), so a request arriving mid-restart now waits instead of failing. If
you see a 503 window around a deploy again, check that the Caddyfile on the
host still carries `fail_duration 0` and `lb_try_duration` — an old copy
restores the old behaviour.

Note this is NOT zero-downtime deployment; it is graceful degradation for a
single replica. Zero-downtime needs TODO #45.

### Provider error taxonomies

- fal — `docs/fal-api-notes.md`
- Pika — `docs/pika-api-notes.md`. Note the trap: a FAILED Pika job can
  arrive with HTTP 200, 403, 429 or 503. The body shape, not the status
  code, decides whether a durable job exists.

## Latency

Alert anchor target for `gateway_p95_latency_high`.

`gateway_request_duration_seconds` measures wall time from `created_at` to
the terminal transition WE observed. It includes time the job sat in the
provider's queue and time between the job finishing and a client polling —
it is NOT provider inference time.

1. Split by `provider` and `model` first. A single slow model is a provider
   capacity issue, not ours.
2. Compare against `runtime_s` (pika) / `inference_time` (fal) in
   `request_events`. If OUR duration is much larger, the gap is polling
   latency, and the `poll-stale-jobs` interval is the lever.
3. Video models are inherently minutes-long. A pika video endpoint at a p95
   that would be alarming for fal image generation is normal — the current
   threshold was calibrated on image traffic and will likely need a
   per-provider split before pika video volume grows.

## Worker state

Alert anchor target for `pika_settle_backlog` and the worker job alerts.

### Scheduled jobs and their gates

| Job | Interval | Scheduled only when |
|---|---|---|
| `flush-stats` | 5s | always |
| `poll-stale-jobs` | 5min | always |
| `billing-sync` | 5min | `FAL_ADMIN_API_KEY` set |
| `pika-billing-settle` | 60s | `PIKA_API_KEY` set |

On boot the worker logs `enabledProviders` and one line per unscheduled job
naming the missing env var. Check that first:

```bash
docker compose logs worker | grep -E "provider registry|NOT scheduled"
```

### `pika_settle_backlog`

Deferred:settled ratio above 5:1 for 15 minutes. Pika's billing read is
failing (`billing.state = unavailable`) or charges are stuck `pending`.
Rows will start being **abandoned — and their spend lost** — once they
exhaust the retry ladder (20 attempts). Escalate to Pika before that
happens: after abandonment the only recovery is reading the charge back by
job id, by hand.

### The single-worker invariant

`poll-stale-jobs` and `pika-billing-settle` both assume exactly ONE worker
replica (TODO #27 — no distributed lock). Two replicas double-poll the
provider and race on the same rows. Scale the gateway freely; never scale
the worker.

### Provider key symmetry

`PIKA_API_KEY` must be set on BOTH gateway and worker (they share `.env`, so
one line does it). Gateway-only means pika submits are accepted but the
sweeper cannot poll them — those rows surface as
`worker_poll_stale_outcomes_total{outcome="error"}` and their charges are
never settled.


## Cross-references

- `ARCHITECTURE.md` §8.1 — pricing manual workflow design
- `ARCHITECTURE.md` §8.4 — billing reconciliation design
- `ARCHITECTURE.md` §6.6 — `/v1/stats/me` contract + cache design
- `docs/fal-api-notes.md` — fal API surface notes including the
  Stage 9 C4 "pricing/usage API doesn't exist" discovery
  (superseded: fal shipped billing-events, see TODO #40)
- `docs/pika-api-notes.md` — Pika API surface, the route allowlist, the
  inline-charge billing model, and the open questions (dev-vs-prod host,
  `/billing` auth, fal-URL acceptance, watermark defaults)
- `docs/integration-lessons.md` Lesson 5 — Stage 9 pivot
  decisions
- `TODO.md` #40 — "fal Pricing/Usage API когда появится"
  (revisit Stage 9 with original D1 auto-sync design)
- `TODO.md` #15 — submit orphan detection (Stage 8 partial;
  Stage 9 closure path revoked, see TODO #40)
- `TODO.md` #42 — StatsRepo schema-drift mapped to 502 should be 500
- `TODO.md` #43 — Stats cache thundering-herd protection
