#!/usr/bin/env bash
# Retroactively price `request_events` rows that were written before their
# model had a rate in the `pricing` table.
#
#   ops/scripts/backfill-unpriced-cost.sh                   # list candidates
#   ops/scripts/backfill-unpriced-cost.sh <model> [days]    # dry run
#   APPLY=1 ops/scripts/backfill-unpriced-cost.sh <model>   # write
#
# Dry run is the DEFAULT. Nothing is written without `APPLY=1`.
#
# ## Why this exists
#
# `cost_usd` is stamped onto the row at terminal time from whatever the
# `pricing` table said then. A model with no rate is written
# `cost_usd = NULL, is_unpriced = 1`, and adding the CSV row later fixes
# only FUTURE requests — so every dashboard and every export under-reports
# that spend forever.
#
# On 2026-09-24 that was 20787 requests of `gemini-3.6-flash` across ten
# projects, roughly $122 of real spend missing from every report, because
# the alert that should have named the model routed to a Slack channel
# nobody was reading (see `pricing_unpriced_model_appeared`).
#
# It is recoverable because the row keeps everything the price needs:
# `input_tokens` and `output_tokens` are stored alongside the NULL cost.
# So the fix is a ClickHouse mutation, not a re-run of anything.
#
# ## The rate is READ from the pricing table, never typed here
#
# The operator passes a model, not a price. The rate comes from the same
# query `PricingRepo.findActive*` uses — `effective_from <= now()`, ordered
# `source DESC, effective_from DESC` — so a backfill cannot disagree with
# what the live pricing path would have charged. A script taking a price on
# the command line is a second source of truth that diverges the first time
# someone fat-fingers a zero, and the result is invisible: a wrong cost
# looks exactly like a right one.
#
# Consequence worth stating: the rate applied is the one active TODAY,
# applied uniformly to the whole window. This is an estimate, not a replay
# of history. It is the best available one — the rows are unpriced
# precisely because no rate existed at the time — but if a provider changed
# a price mid-window, the backfill flattens that.
#
# ## Why it refuses when `request_billing` has charges
#
# Total spend is `request_events.cost_usd + request_billing.fal_cost_usd`,
# and the two are complementary by construction: synchronous chat is priced
# from our table, queue traffic is priced by the provider. See
# `UsageRepo`'s JSDoc — the admin export SUMS them.
#
# So writing a table price onto a row the provider already charged for
# DOUBLE COUNTS the money in every report that adds the two. A fal model
# showing up as `unpriced` is NOT a bug: it means "we have no estimate",
# while `request_billing` holds the real figure. The script therefore
# checks the target rows against `request_billing` and refuses outright if
# any of them are charged, rather than trusting the operator to know which
# providers are safe.
#
# ## Rows with zero tokens stay unpriced
#
# A chat request that failed before Google returned a usage block has
# `input_tokens = output_tokens = 0`. Pricing it at $0 would mark it
# "known to be free", which is a different claim from "we do not know".
# They are left alone, so the count after a backfill is normally non-zero.
#
# ## Precision
#
# `cost_usd` is `Decimal(12, 6)`, so each row truncates at $0.000001. That
# is well below a single chat request at any Gemini rate; the truncation
# shows up only in the last digit of a large sum.
#
# ## Local mode
#
# `LOCAL=1` runs against the dev docker-compose stack instead of ssh-ing to
# production, which is how this script is exercised safely.
set -euo pipefail

usage() {
	cat >&2 <<'USAGE'
Usage:
  ops/scripts/backfill-unpriced-cost.sh                 list what can be backfilled
  ops/scripts/backfill-unpriced-cost.sh <model> [days]  dry run for one model

Arguments:
  model   exact `request_events.model` value, e.g. gemini-3.6-flash
  days    limit to the last N days (default: all history)

Environment:
  APPLY=1          actually write. Without it the script only reports.
  PROVIDER=google  provider column value (default google)
  HOST=user@host   production host (default root@149.248.39.114)
  LOCAL=1          run against the local dev stack instead of ssh
USAGE
}

if [ "${1:-}" = "-h" ] || [ "${1:-}" = "--help" ]; then
	usage
	exit 0
fi

MODEL="${1:-}"
DAYS="${2:-0}"
PROVIDER="${PROVIDER:-google}"
HOST="${HOST:-root@149.248.39.114}"
APPLY="${APPLY:-0}"

case "$DAYS" in
[0-9]*) ;;
*)
	echo "error: days must be a non-negative integer, got '$DAYS'" >&2
	exit 2
	;;
esac

# The heredoc delimiter is QUOTED, so the local shell expands nothing
# inside it — the remote shell does all the expanding. Do not add
# backslashes to the `$` signs: they survive into the SQL as literals and
# match nothing, which reads as "no rows to fix" rather than as an error.
read -r -d '' REMOTE_BODY <<'REMOTE' || true
set -euo pipefail
M="$1"; DAYS="$2"; MODE="$3"; PROV="$4"; APPLY="$5"

if [ "$MODE" = "local" ]; then
	cd "$LOCAL_REPO"
	DC="docker compose"
else
	cd /opt/ai-gateway
	DC="docker compose -f docker-compose.yml -f docker-compose.prod.yml"
fi
CH="$DC exec -T clickhouse clickhouse-client --database gateway"
PSQL="$DC exec -T postgres psql -U gateway -d gateway -t -A"

if [ "$DAYS" = "0" ]; then
	WINDOW=""
	WINDOW_LABEL="all history"
else
	WINDOW="AND ts >= now('UTC') - INTERVAL $DAYS DAY"
	WINDOW_LABEL="last ${DAYS}d"
fi

# ---------------------------------------------------------------- discovery
# No model argument: show what is unpriced and, for each, whether the
# pricing table can now price it. Without this the operator has to cross
# two systems by hand to find out which of a dozen unpriced models are
# actually actionable.
if [ -z "$M" ]; then
	echo "-- unpriced rows by provider/model ($WINDOW_LABEL) --" >&2
	$CH --format PrettyCompact --query "
	SELECT provider, model, count() AS rows,
	       sum(input_tokens) AS in_tokens, sum(output_tokens) AS out_tokens,
	       countIf(input_tokens = 0 AND output_tokens = 0) AS zero_token_rows,
	       max(ts) AS last_seen
	FROM request_events
	WHERE is_unpriced = 1 $WINDOW
	GROUP BY provider, model ORDER BY rows DESC" </dev/null >&2
	echo >&2
	echo "-- models the pricing table CAN now price (provider=$PROV) --" >&2
	$PSQL -c "
	SELECT DISTINCT model FROM pricing
	WHERE provider='$PROV' AND unit IN ('token_input','token_output')
	  AND effective_from <= now()
	ORDER BY model" </dev/null >&2
	echo >&2
	echo "Pick one model from the first table that appears in the second, then:" >&2
	echo "  ops/scripts/backfill-unpriced-cost.sh <model>   # dry run" >&2
	echo >&2
	echo "A fal or pika model in the first table is NOT actionable here: its real" >&2
	echo "cost lives in request_billing, and writing an estimate on top double-counts." >&2
	exit 0
fi

echo "Model:    $M (provider=$PROV)" >&2
echo "Window:   $WINDOW_LABEL" >&2

# ------------------------------------------------------------------- rates
# Same predicate and ordering as PricingRepo.findActiveByUnit, so the
# backfill cannot charge a different rate than the live path would have.
read_rate() {
	$PSQL -c "
	SELECT unit_price_usd FROM pricing
	WHERE provider='$PROV' AND model='$M' AND unit='$1'
	  AND effective_from <= now()
	ORDER BY source DESC, effective_from DESC
	LIMIT 1" </dev/null | tr -d '[:space:]'
}

R_IN=$(read_rate token_input)
R_OUT=$(read_rate token_output)

for pair in "token_input:$R_IN" "token_output:$R_OUT"; do
	unit="${pair%%:*}"
	rate="${pair#*:}"
	case "$rate" in
	'')
		echo "error: no active $unit rate for $PROV/$M in the pricing table." >&2
		echo "       Add both rows to ops/pricing/gemini.csv and import them first:" >&2
		echo "         pnpm sync:pricing-from-csv \$PWD/ops/pricing/gemini.csv" >&2
		exit 3
		;;
	*[!0-9.]* | *.*.*)
		echo "error: $unit rate for $PROV/$M is not a plain number: '$rate'" >&2
		exit 3
		;;
	esac
done

echo "Rates:    in=\$$R_IN  out=\$$R_OUT per token (from the pricing table)" >&2
echo >&2

# ------------------------------------------------------- double-count guard
# The one way this script can destroy data rather than recover it. See the
# header: the admin export ADDS our estimate to the provider's charge, so
# an estimate written onto an already-charged row inflates every report.
CHARGED=$($CH --format TSV --query "
SELECT count() FROM request_events
WHERE provider='$PROV' AND model='$M' AND is_unpriced = 1 $WINDOW
  AND fal_request_id != ''
  AND fal_request_id IN (SELECT fal_request_id FROM request_billing)" </dev/null)

if [ "${CHARGED:-0}" != "0" ]; then
	echo "REFUSING: $CHARGED of the target rows already carry a provider charge in" >&2
	echo "          request_billing. Writing a table estimate on top of them would" >&2
	echo "          double-count that money in /v1/admin/usage and in Grafana." >&2
	echo "          Those rows are already billed correctly; 'unpriced' only means" >&2
	echo "          we hold no estimate of our own. Nothing was written." >&2
	exit 4
fi

# ------------------------------------------------------------------ dry run
echo "-- what would change --" >&2
$CH --format Vertical --query "
SELECT count()                         AS rows_to_price,
       sum(input_tokens)               AS in_tokens,
       sum(output_tokens)              AS out_tokens,
       round(sum(input_tokens * $R_IN + output_tokens * $R_OUT), 6) AS recovered_usd,
       min(ts)                         AS oldest,
       max(ts)                         AS newest,
       uniqExact(project_id)           AS projects
FROM request_events
WHERE provider='$PROV' AND model='$M' AND is_unpriced = 1 $WINDOW
  AND (input_tokens > 0 OR output_tokens > 0)" </dev/null >&2

echo "-- left alone: zero-token rows (we do not know they were free) --" >&2
$CH --format TSV --query "
SELECT count() FROM request_events
WHERE provider='$PROV' AND model='$M' AND is_unpriced = 1 $WINDOW
  AND input_tokens = 0 AND output_tokens = 0" </dev/null >&2

if [ "$APPLY" != "1" ]; then
	echo >&2
	echo "DRY RUN — nothing written. To apply:" >&2
	echo "  APPLY=1 ops/scripts/backfill-unpriced-cost.sh $M $( [ "$DAYS" = "0" ] || echo "$DAYS" )" >&2
	exit 0
fi

# ------------------------------------------------------------------- apply
# `mutations_sync = 2` blocks until every replica finished, so a failure
# surfaces here as a non-zero exit instead of being left half-applied in
# system.mutations for someone to find later.
echo >&2
echo "-- applying --" >&2
$CH --query "
ALTER TABLE request_events
UPDATE cost_usd  = toDecimal64(input_tokens * $R_IN + output_tokens * $R_OUT, 6),
       cost_unit = 'token',
       is_unpriced = 0
WHERE provider='$PROV' AND model='$M' AND is_unpriced = 1 $WINDOW
  AND (input_tokens > 0 OR output_tokens > 0)
SETTINGS mutations_sync = 2" </dev/null

echo "-- after --" >&2
$CH --format Vertical --query "
SELECT countIf(is_unpriced = 0)          AS now_priced,
       round(sumIf(cost_usd, is_unpriced = 0), 6) AS cost_usd_total,
       countIf(is_unpriced = 1)          AS still_unpriced
FROM request_events
WHERE provider='$PROV' AND model='$M' $WINDOW" </dev/null >&2

echo "Done. Grafana reads the same rows, so its unpriced panel drops immediately." >&2
REMOTE

if [ "${LOCAL:-}" = "1" ]; then
	REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
	LOCAL_REPO="$REPO_ROOT" bash -c "$REMOTE_BODY" _ "$MODEL" "$DAYS" local "$PROVIDER" "$APPLY"
else
	# `ssh host bash -s -- "$MODEL" …` does NOT work: ssh joins its arguments
	# into ONE command string and the remote shell splits it again, so an
	# EMPTY argument vanishes in transit. With no model (discovery mode)
	# only four arguments arrive, and `set -u` aborts on `$5` before the
	# script prints anything — which reads as a broken script rather than
	# as a quoting problem.
	#
	# `printf %q` renders an empty string as `''`, which survives the remote
	# shell's re-parse as a real empty argument. Local mode never had the
	# bug because `bash -c … _ "$MODEL"` passes arguments directly.
	REMOTE_ARGS=$(printf '%q ' "$MODEL" "$DAYS" remote "$PROVIDER" "$APPLY")
	# SSH_BIN exists so the argument handoff can be regression-tested with a
	# stand-in that joins and re-parses exactly as ssh does. Nothing else
	# should set it.
	"${SSH_BIN:-ssh}" "$HOST" "bash -s -- $REMOTE_ARGS" <<<"$REMOTE_BODY"
fi
