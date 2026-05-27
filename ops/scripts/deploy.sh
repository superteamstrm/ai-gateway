#!/usr/bin/env bash
# Production deploy script. Triggered by CI (push-to-main →
# .github/workflows/deploy.yml ssh-runs this) and by operator-
# initiated manual deploys (the same script either way per
# ARCHITECTURE.md §13.4).
#
# Body matches docs/server-setup.md §14 + the D1.1.1 fixes
# (`.env` precondition, env-sourcing, env-guard with no `:?`
# escape hatch).
#
# Pre-conditions on the host:
#   - /opt/ai-gateway exists and contains the repo checkout
#     (cloned during operator playbook §6).
#   - /opt/ai-gateway/.env exists with PROD_API_URL + DB
#     credentials + Sentry DSN + alertmanager secrets per §7.
#   - The `deploy` user has docker + git in PATH.
#
# Exit codes:
#   0  — deploy succeeded + post-deploy health check returned 200
#   1  — any pre-condition or step failed (script aborts; no
#        rollback — operator reverts the bad commit on main + pushes,
#        the next push-to-main fires this script again).
#
# Deploy mechanics: simple recreate (decision H, 5-10s downtime
# window). TODO #45 documents the path to rolling restart.

set -euo pipefail

cd /opt/ai-gateway

# ---- Pre-condition: .env must exist --------------------------------
# Operators following docs/server-setup.md §7 put PROD_API_URL and
# every secret in /opt/ai-gateway/.env. Without it, the env-guard
# below would fire with a confusing message AND Compose would later
# fail on `env_file:` with a less actionable "ENOENT" error. Fail
# loud, fail early.
[[ -f .env ]] || {
	echo "[deploy] /opt/ai-gateway/.env not found — see docs/server-setup.md §7" >&2
	exit 1
}

# ---- Read PROD_API_URL from .env -----------------------------------
# We do NOT `source .env`. Bash `source` performs shell expansion on
# values, and `.env` contains literal `$2a$14$...` bcrypt hashes
# (Caddy basic-auth) — `source` would mangle them by treating `$2`,
# `$a` etc. as variable expansions, silently corrupting the Caddy
# auth hash. Verified C1 review B-2.
#
# Instead: extract the single var we need from .env via grep. CI
# path: PROD_API_URL is ALSO in the ssh-env (set by GitHub Actions
# secret); the extraction is then redundant but harmless. Manual
# operator path: this is how PROD_API_URL becomes available at all.
#
# Format expectation: line `PROD_API_URL=https://api.example.com`,
# optionally with surrounding quotes that we strip. Comments and
# duplicates: `tail -n1` picks the LAST occurrence (matches
# .env-file precedence in dotenv libraries).
if [[ -z "${PROD_API_URL:-}" ]]; then
	# Pipeline: anchor on PROD_API_URL=, last-occurrence wins
	# (dotenv precedence), strip everything before the first `=`,
	# trim surrounding whitespace, strip optional matching quote
	# pair. Whitespace trim is important: an operator with a
	# trailing space in .env would otherwise burn 60s of retries
	# against `https://api.example.com   /health` and the trailing
	# whitespace is easy to miss in terminal output (C1.1 review M-1).
	# `|| true` at the tail is load-bearing: under `set -euo pipefail`,
	# an absent `PROD_API_URL=` line makes grep exit 1 → pipefail kills
	# the script SILENTLY before the `:?` env-guard below fires (C4.1
	# review pass 9 C-1, also caught in backup-pg.sh / backup-ch.sh).
	# With `|| true`, the absent-key case returns empty string and the
	# `:?` reports it with an actionable message.
	PROD_API_URL=$(grep -E '^PROD_API_URL=' .env | tail -n1 | cut -d= -f2- \
		| sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
		      -e 's/^"//' -e 's/"$//' \
		      -e "s/^'//" -e "s/'\$//" || true)
	export PROD_API_URL
fi

# ---- Env-guard: PROD_API_URL is required ---------------------------
# `:?` fires on both unset AND empty. Operators who left
# `PROD_API_URL=` in .env get a pointed error here rather than a
# `https:///health` curl at the end. Failure message tells the
# operator exactly where to fix it.
: "${PROD_API_URL:?must be set in /opt/ai-gateway/.env (full URL, no trailing path — e.g. https://api.example.com)}"

# ---- Re-assert .env perms ------------------------------------------
# `git reset --hard` below doesn't touch .env (it's .gitignored),
# but defensive: a previous `cp .env.example .env` may have
# restored 644.
chmod 600 .env

echo "[deploy] fetching main"
git fetch origin main
git reset --hard origin/main

echo "[deploy] pulling images"
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
	--profile observability pull

echo "[deploy] running migrations"
# The prod overlay (docker-compose.prod.yml) nulls out gateway's
# dev POSTGRES_URL / REDIS_URL / CLICKHOUSE_URL, so this `run --rm`
# picks up the operator's .env values rather than dev's
# gateway:gateway@postgres credentials.
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
	run --rm gateway pnpm migrate:all

echo "[deploy] restarting services (recreate)"
docker compose -f docker-compose.yml -f docker-compose.prod.yml \
	--profile observability up -d

echo "[deploy] post-deploy health check"
# Caddy `service_healthy` depends_on the gateway, so by the time
# `up -d` returns above, the gateway's healthcheck has passed at
# least once. But: on FIRST prod deploy Caddy is still issuing the
# Let's Encrypt cert (5-30s depending on LE load), and curl would
# get a TLS error during that window. Retry loop budget: best-case
# ~60s (every curl fast-fails connect-refused, sleep dominates);
# worst-case ~210s (every curl hits the 5s timeout). Subsequent
# deploys hit success on iteration 1. PROD_API_URL is the FULL URL
# (e.g. https://api.example.com); `%/` strips one trailing slash.
# `--max-time 5` per CLAUDE.md §10.3 (no HTTP without timeout).
url="${PROD_API_URL%/}/health"
for attempt in $(seq 1 30); do
	if curl -fsSL --max-time 5 "$url" > /dev/null 2>&1; then
		echo "[deploy] OK (health check passed on attempt $attempt)"
		exit 0
	fi
	sleep 2
done

echo "[deploy] HEALTH CHECK FAILED at $url after 30 attempts (worst-case ~210s)" >&2
echo "[deploy] last-attempt diagnostic (curl -v output below):" >&2
# Run one non-silent curl so the operator sees the exact failure mode
# (DNS, TLS handshake, connection refused, HTTP 5xx, etc.) instead
# of guessing from a generic "FAILED" message (C1.1 review M-2).
# `|| true` because we already know it's failing; we only want the
# diagnostic, not to mask the exit-1 below.
curl -v --max-time 5 "$url" >&2 || true
echo "[deploy] Rollback: revert the bad commit on main + push." >&2
echo "[deploy] Next push-to-main fires this script with the reverted code." >&2
exit 1
