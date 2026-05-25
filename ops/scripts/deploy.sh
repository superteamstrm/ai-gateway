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

# ---- Source .env so this shell can see PROD_API_URL ----------------
# `set -a` exports every var assigned during the source; `set +a`
# restores normal behavior. CI path: PROD_API_URL is already in the
# ssh-env, sourcing .env is idempotent. Manual operator path: this
# is how PROD_API_URL becomes available at all.
set -a
# shellcheck disable=SC1091
source .env
set +a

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
# Caddy has `service_healthy` depends_on the gateway, so by the time
# `up -d` returns above, the gateway's healthcheck has passed at
# least once. The 5s sleep here is for external DNS / Caddy boot
# settling — without it, the curl can race the ACME issuance and
# get a TLS error.
sleep 5

# PROD_API_URL is the FULL URL (e.g. https://api.example.com).
# Strip trailing slash, append /health. The `%/` parameter
# expansion strips one trailing slash if present; the URL still
# works without it.
if curl -fsSL "${PROD_API_URL%/}/health" > /dev/null; then
	echo "[deploy] OK"
else
	echo "[deploy] HEALTH CHECK FAILED at ${PROD_API_URL%/}/health" >&2
	echo "[deploy] Rollback: revert the bad commit on main + push." >&2
	echo "[deploy] Next push-to-main fires this script with the reverted code." >&2
	exit 1
fi
