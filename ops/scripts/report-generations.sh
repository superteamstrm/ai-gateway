#!/usr/bin/env bash
# Per-project generation report: a CSV of individual generations plus a
# failure-rate summary, for a time window.
#
#   ops/scripts/report-generations.sh <project_id> [hours]
#   pnpm report:generations <project_id> [hours]
#
# Runs FROM an operator laptop and reads the production ClickHouse over
# ssh. Read-only: it never writes to the server, and the CSV lands on the
# laptop.
#
# ## Why one row per request is not one row per `request_events` row
#
# A content-blocked generation produces TWO rows for the same request:
#
#   endpoint=/v1/queue/submit  status=completed   <- reached a terminal state
#   endpoint=/v1/queue/result  status=failed      <- ...and returned nothing
#     error_code=content_policy_violation
#
# The second row exists so money spent for no output stays visible: the
# provider ran the job and charged for it. Both rows carry the same
# `request_id` and `fal_request_id`.
#
# Counting raw rows therefore inflates BOTH the denominator and the
# numerator. Filtering the `/v1/queue/result` rows away instead is worse:
# the generation then reads as `completed`, and a project whose every
# generation was blocked reports a 0% failure rate. Observed on the
# `ai-babe` project, 2026-09-23: three of seven generations blocked, naive
# filtering would have reported zero errors.
#
# So the report GROUPs BY `request_id` and derives one outcome per request:
#
#   ok         completed and produced output
#   no_output  completed and charged, but the result was empty/blocked
#   failed     the provider rejected or errored the job
#   timeout    we gave up waiting (sweeper marked it)
#
# `fail_pct` counts everything that is not `ok`, because from the caller's
# side a blocked generation and a failed one are the same disappointment —
# except the blocked one also cost money.
#
# ## Requests rejected before a job existed
#
# Submit failures (bad model, refused body, provider auth) are written with
# `request_id = ''`, since no `requests` row was ever created. They are
# reported separately rather than mixed into the generation stats: they
# cost nothing, but the client still got an error.
#
# ## `unpriced`
#
# A terminal request our `pricing` table had no rate for. The report lists
# the offending (provider, model) pairs whenever the count is non-zero,
# because the cause is almost always one specific model id missing from
# `ops/pricing/gemini.csv` — the only CSV shipped, and the sole source of
# chat pricing. Note `unpriced` is about OUR estimate only: fal and Pika
# report their own charge into `request_billing`, so a queue request can be
# `unpriced` here and still be correctly billed.
#
# Adding the CSV rate prices FUTURE requests only — `cost_usd` is stamped
# onto the row at terminal time. The rows already written are recoverable
# though, because the row keeps `input_tokens` / `output_tokens` next to
# the NULL cost: `ops/scripts/backfill-unpriced-cost.sh <model>` reads the
# rate back out of the pricing table and rewrites them.
#
# ## What this CANNOT show
#
# 401 (auth), 429 (rate limit) and route-level 400s never reach ClickHouse
# — the plugins that reject them have no stats buffer. The real
# client-visible error rate is therefore HIGHER than `fail_pct`. For those,
# read the gateway log.
#
# ## Timezone
#
# `request_events.ts` holds UTC wall-clock, while `now()` follows the
# ClickHouse server timezone. The queries use `now('UTC')` explicitly so
# the window is correct regardless of how the server is configured.
#
# ## Local mode
#
# `LOCAL=1` runs against the dev docker-compose stack instead of ssh, which
# is how this script is exercised without touching production.
set -euo pipefail

usage() {
	cat >&2 <<'USAGE'
Usage:
  ops/scripts/report-generations.sh <project_id> [hours]

Arguments:
  project_id   UUID from the `projects` table (NOT the firebase_aud).
               Run with a wrong id and the script prints the full list.
  hours        Look-back window, default 24.

Environment:
  HOST=user@host   production host (default root@149.248.39.114)
  OUT=/path.csv    output file (default ~/Downloads/generations-<stamp>.csv)
  LOCAL=1          query the local dev stack instead of ssh-ing to prod
USAGE
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
	usage
	exit 0
fi
if [ -z "${1:-}" ]; then
	echo "error: project_id is required" >&2
	usage
	exit 2
fi

PROJECT="$1"
HOURS="${2:-24}"
HOST="${HOST:-root@149.248.39.114}"
OUT="${OUT:-$HOME/Downloads/generations-$(date +%F-%H%M).csv}"

case "$HOURS" in
[0-9]*) ;;
*)
	echo "error: hours must be a positive integer, got '$HOURS'" >&2
	exit 2
	;;
esac

# The remote body is fed to bash over stdin with the project id and window
# as positional arguments.
#
# The heredoc delimiter is QUOTED ('REMOTE'), so the local shell expands
# NOTHING inside it — the text arrives verbatim and the remote shell does
# the expanding. Do NOT "defensively" backslash-escape the `$` in `$P` /
# `$H`: that survives into the SQL as the literal string `$P`, matches no
# project, and yields an empty CSV with no error. That exact mistake cost
# a debugging round on 2026-09-23.
read -r -d '' REMOTE_BODY <<'REMOTE' || true
set -euo pipefail
P="$1"; H="$2"; MODE="$3"

if [ "$MODE" = "local" ]; then
	cd "$LOCAL_REPO"
	DC="docker compose"
else
	cd /opt/ai-gateway
	DC="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
fi
CH="$DC exec -T clickhouse clickhouse-client --database gateway"

# Resolve the project first. Without this an empty CSV is ambiguous
# between "no traffic" and "wrong identifier", and the second is by far
# the likelier operator mistake.
NAME=$($DC exec -T postgres psql -U gateway -d gateway -t -A \
	-c "SELECT name FROM projects WHERE id='$P'" </dev/null 2>/dev/null || true)
if [ -z "$NAME" ]; then
	echo "WARNING: no project with id '$P'." >&2
	echo "This wants the project_id (UUID), not the firebase_aud. Known projects:" >&2
	$DC exec -T postgres psql -U gateway -d gateway \
		-c "SELECT id, name, firebase_aud, status FROM projects ORDER BY name" </dev/null >&2
else
	echo "Project: $NAME ($P) — last ${H}h (UTC)" >&2
fi
echo >&2

# --- summary -> stderr, so it shows in the terminal and stays out of the CSV
$CH --format Vertical --query "
WITH per_request AS (
  SELECT request_id,
         countIf(endpoint='/v1/queue/result')>0 AS no_output,
         anyIf(status, endpoint='/v1/queue/submit') AS lifecycle,
         anyIf(is_unpriced, endpoint='/v1/queue/submit') AS unpriced
  FROM request_events
  WHERE project_id='$P' AND ts >= now('UTC') - INTERVAL $H HOUR AND request_id != ''
  GROUP BY request_id)
SELECT count() AS generations,
       countIf(lifecycle='completed' AND NOT no_output) AS ok,
       countIf(no_output) AS blocked_no_output,
       countIf(lifecycle='failed') AS failed,
       countIf(lifecycle='timeout') AS timeout,
       round(100*countIf(NOT (lifecycle='completed' AND NOT no_output))/nullIf(count(),0),2) AS fail_pct,
       countIf(unpriced = 1) AS unpriced
FROM per_request" </dev/null >&2

# Which models we could not price, shown only when there are any. A high
# `unpriced` almost always means one model is missing from the `pricing`
# table — most often a Gemini id absent from ops/pricing/gemini.csv, since
# that is the only CSV shipped and chat is priced from it alone.
UNPRICED=$($CH --format TSV --query "
SELECT count() FROM request_events
WHERE project_id='$P' AND ts >= now('UTC') - INTERVAL $H HOUR AND is_unpriced = 1" </dev/null || echo 0)
if [ "${UNPRICED:-0}" != "0" ]; then
	echo >&2
	echo "-- unpriced: our pricing table had no rate for these --" >&2
	$CH --format PrettyCompact --query "
	SELECT provider, model, count() AS requests,
	       sum(input_tokens) AS in_tokens, sum(output_tokens) AS out_tokens,
	       max(ts) AS last_seen
	FROM request_events
	WHERE project_id='$P' AND ts >= now('UTC') - INTERVAL $H HOUR AND is_unpriced = 1
	GROUP BY provider, model ORDER BY requests DESC" </dev/null >&2
	echo "   provider=google -> add token_input + token_output rows to ops/pricing/gemini.csv," >&2
	echo "   then: pnpm sync:pricing-from-csv ops/pricing/gemini.csv" >&2
	echo "   then backfill the rows already written (dry run by default):" >&2
	echo "     ops/scripts/backfill-unpriced-cost.sh <model>" >&2
fi

# Chat is a DIFFERENT shape of request and gets its own block. ChatService
# writes `requestId: ''` — not because anything was rejected, but because a
# synchronous completion never creates a `requests` row. Keying "rejected"
# off an empty request_id therefore labelled every successful chat call a
# rejection, and the generation summary above (which filters
# `request_id != ''`) reported zero generations for a chat-only project.
# The distinction is the ENDPOINT, never the id.
CHAT=$($CH --format TSV --query "
SELECT count() FROM request_events
WHERE project_id='$P' AND ts >= now('UTC') - INTERVAL $H HOUR
  AND endpoint = '/v1/chat/completions'" </dev/null || echo 0)
if [ "${CHAT:-0}" != "0" ]; then
	echo >&2
	echo "-- chat completions (synchronous; no request_id by design) --" >&2
	$CH --format Vertical --query "
	SELECT count() AS chat_requests,
	       countIf(status='completed') AS ok,
	       countIf(status='failed') AS failed,
	       round(100*countIf(status='failed')/nullIf(count(),0),2) AS fail_pct,
	       sum(input_tokens) AS in_tokens,
	       sum(output_tokens) AS out_tokens
	FROM request_events
	WHERE project_id='$P' AND ts >= now('UTC') - INTERVAL $H HOUR
	  AND endpoint = '/v1/chat/completions'" </dev/null >&2
fi

echo >&2
echo "-- queue submits rejected before a job existed (cost nothing, client still saw an error) --" >&2
$CH --format PrettyCompact --query "
SELECT error_code, count() AS n
FROM request_events
WHERE project_id='$P' AND ts >= now('UTC') - INTERVAL $H HOUR
  AND request_id = '' AND endpoint = '/v1/queue/submit'
GROUP BY error_code ORDER BY n DESC" </dev/null >&2

# --- the table -> stdout -> CSV on the laptop
# `max(ts) AS last_ts`, not `AS ts`: aliasing it back to the column name
# makes ClickHouse read the WHERE filter as referring to the aggregate and
# fail with ILLEGAL_AGGREGATION.
$CH --format CSVWithNames --query "
SELECT 'queue' AS kind,
       max(ts) AS last_ts,
       any(provider) AS provider,
       any(model) AS model,
       multiIf(countIf(endpoint='/v1/queue/result')>0,'no_output',
               anyIf(status, endpoint='/v1/queue/submit')='completed','ok',
               anyIf(status, endpoint='/v1/queue/submit')) AS outcome,
       anyIf(error_code, error_code != '') AS error_code,
       anyIf(latency_ms, endpoint='/v1/queue/submit') AS latency_ms,
       anyIf(input_tokens, endpoint='/v1/queue/submit') AS in_tokens,
       anyIf(output_tokens, endpoint='/v1/queue/submit') AS out_tokens,
       any(fal_request_id) AS provider_id,
       request_id
FROM request_events
WHERE project_id='$P' AND ts >= now('UTC') - INTERVAL $H HOUR AND request_id != ''
GROUP BY request_id
UNION ALL
SELECT 'chat' AS kind, ts AS last_ts, provider, model,
       if(status='completed','ok','failed') AS outcome,
       error_code, latency_ms, input_tokens AS in_tokens, output_tokens AS out_tokens,
       '' AS provider_id, '' AS request_id
FROM request_events
WHERE project_id='$P' AND ts >= now('UTC') - INTERVAL $H HOUR
  AND endpoint = '/v1/chat/completions'
ORDER BY last_ts DESC" </dev/null
REMOTE

if [ "${LOCAL:-}" = "1" ]; then
	REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
	LOCAL_REPO="$REPO_ROOT" bash -c "$REMOTE_BODY" _ "$PROJECT" "$HOURS" local >"$OUT"
else
	ssh "$HOST" bash -s -- "$PROJECT" "$HOURS" remote >"$OUT" <<<"$REMOTE_BODY"
fi

echo >&2
echo "CSV: $OUT ($(($(wc -l <"$OUT") - 1)) rows)" >&2
