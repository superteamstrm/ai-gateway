#!/usr/bin/env bash
# Regression test: the production compose overlay must not publish any
# infra / observability port to the PUBLIC internet. Only Caddy may bind
# public ports (80 + 443). Everything else must be either docker-network
# only (`ports: !reset []`) or explicitly bound to host loopback
# (127.0.0.1, reachable solely via ssh tunnel — e.g. Grafana, Adminer).
#
# Catches the C1 review B-1 class of bug: `ports: []` in a compose overlay
# is APPENDED, not REPLACED. Only `ports: !reset []` (or an explicit
# `ports: !override` loopback bind) strips the inherited 0.0.0.0 publish.
# Without this guard a refactor could silently re-expose postgres / redis /
# clickhouse / observability services publicly.
#
# Run via `pnpm test:compose-prod`. Wired into the C2 GitHub Actions check.

set -euo pipefail

cd "$(dirname "$0")/../.."

# Dummy env injection so the prod overlay's `:?` env-guards don't fire
# during validation (real production passes values via .env).
export API_DOMAIN=api.test.invalid
export GRAFANA_DOMAIN=grafana.test.invalid
export ACME_EMAIL=test@invalid
# Grafana admin login password — the prod overlay guards it with `:?`.
export GRAFANA_ADMIN_PASSWORD=dummy-grafana-admin-pw

CONFIG_JSON=$(docker compose \
	-f docker-compose.yml \
	-f docker-compose.prod.yml \
	--profile observability \
	config --format json 2>&1)

# Assert: every published port is either Caddy's public 80/443, or bound
# to host loopback (127.0.0.1 / ::1). Any other public bind is a regression.
echo "$CONFIG_JSON" | node -e '
const c = JSON.parse(require("fs").readFileSync(0, "utf8"));
const bad = [];
for (const [name, svc] of Object.entries(c.services || {})) {
  for (const p of svc.ports || []) {
    const pub = String(p.published ?? "");
    const ip = p.host_ip || "0.0.0.0";
    const loopback = ip === "127.0.0.1" || ip === "::1";
    if (!loopback && pub !== "80" && pub !== "443") bad.push(`${name}: ${ip}:${pub}`);
  }
}
if (bad.length) {
  console.error("[test:compose-prod] FAILED — public port publishing in prod overlay:");
  for (const b of bad) console.error("  " + b);
  console.error("");
  console.error("Only Caddy (80/443) may bind a public address. Infra services must use");
  console.error("`ports: !reset []` (docker-network only) or an explicit `ports: !override`");
  console.error("127.0.0.1 bind (ssh-tunnel only). A bare `ports: []` APPENDS to the");
  console.error("inherited 0.0.0.0 publish — see C1 review B-1, ARCHITECTURE.md §13.2.");
  process.exit(1);
}
console.log("[test:compose-prod] OK — only Caddy 80/443 are public; all other ports are loopback or docker-network only");
'
