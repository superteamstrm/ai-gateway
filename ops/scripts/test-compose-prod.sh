#!/usr/bin/env bash
# Regression test: production compose overlay strips host port
# publishing from every infra service. Only Caddy may publish
# ports (80 + 443).
#
# Catches the C1 review B-1 class of bug: `ports: []` in a compose
# overlay is APPENDED, not REPLACED. Only `ports: !reset []`
# actually strips inherited ports. Without this guard, a future
# refactor could silently re-expose postgres / redis / clickhouse
# / observability services publicly.
#
# Run via `pnpm test:compose-prod`. Will be wired into the C2
# GitHub Actions PR workflow as a required check.

set -euo pipefail

cd "$(dirname "$0")/../.."

# Dummy env injection so the prod overlay's `:?` env-guards don't
# fire during validation (real production passes values via .env).
export API_DOMAIN=api.test.invalid
export GRAFANA_DOMAIN=grafana.test.invalid
export ACME_EMAIL=test@invalid
# shellcheck disable=SC2089
# Valid-shape bcrypt — Caddy's basic_auth parser checks the hash format.
export GRAFANA_ADMIN_PASSWORD_HASH='$2a$14$Gjs5jEYkr3oAQddKnyPi3eb23F6BN49IE.qtlyYqopkVgiJUTEEv2'
# Grafana admin login password (distinct from the Caddy basic_auth
# hash above) — the prod overlay guards it with `:?`.
export GRAFANA_ADMIN_PASSWORD=dummy-grafana-admin-pw

CONFIG=$(docker compose \
	-f docker-compose.yml \
	-f docker-compose.prod.yml \
	--profile observability \
	config 2>&1)

# Extract every `published: "PORT"` line. With the !reset [] fix in
# docker-compose.prod.yml, only Caddy's 80 + 443 should appear.
# Anything else is a regression and the test fails loud.
PUBLISHED=$(echo "$CONFIG" | grep -E "^\s+published:" | sort -u || true)
EXPECTED=$(printf '        published: "443"\n        published: "80"\n')

if [[ "$PUBLISHED" == "$EXPECTED" ]]; then
	echo "[test:compose-prod] OK — only Caddy 80 + 443 publish; all infra services bound to docker network only"
	exit 0
fi

echo "[test:compose-prod] FAILED — unexpected port publishing in prod overlay merge"
echo ""
echo "Expected (Caddy-only):"
echo "$EXPECTED"
echo ""
echo "Actual:"
echo "$PUBLISHED"
echo ""
echo "Likely cause: a service in docker-compose.prod.yml uses 'ports: []'"
echo "instead of 'ports: !reset []'. The empty-list form APPENDS to the"
echo "inherited ports from docker-compose.yml; only the !reset directive"
echo "actually strips them. See C1 review B-1 and ARCHITECTURE.md §13.2."
exit 1
