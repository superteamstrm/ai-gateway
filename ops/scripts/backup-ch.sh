#!/usr/bin/env bash
# ClickHouse backup → Backblaze B2 via native `BACKUP TO S3(...)`.
#
# Stage 12 C4. Cron-driven weekly at 04:00 UTC Sunday per
# `docs/server-setup.md §11.5`.
#
# Strategy (closes TODO #46): option (a) — CH writes the .zip
# artifact straight to B2 via the per-statement S3 URL + B2
# credentials. No rclone, no `/var/lib/clickhouse/backups/`
# staging. See `ARCHITECTURE.md §13.7` for the pick rationale
# (rejected option b `clickhouse-backup` CLI as overkill for
# pilot scale).
#
# Credentials hygiene:
#   - The BACKUP query embeds the B2 access key + secret.
#   - We feed the query via heredoc piped to `clickhouse-client`
#     stdin, NOT via `--query "..."` command-line. Secrets DO NOT
#     appear in `ps aux` listings or docker exec's command-line
#     log. They DO appear in CH's query_log if enabled — acceptable
#     for pilot (operator-only host access).
#
# Pre-conditions on the host:
#   - /opt/ai-gateway/.env contains B2_BACKUP_BUCKET, B2_ENDPOINT,
#     B2_ACCESS_KEY_ID, B2_APPLICATION_KEY.
#
# Retention: B2 lifecycle rule prunes objects older than 30 days
# (same bucket-level rule as Postgres backups).
#
# Exit codes:
#   0 — backup statement returned successfully.
#   1 — pre-condition failed OR clickhouse-client exited non-zero.

set -euo pipefail

cd /opt/ai-gateway

[[ -f .env ]] || {
	echo "[backup-ch] /opt/ai-gateway/.env not found — see docs/server-setup.md §7" >&2
	exit 1
}

# Grep-extract per C1.1 B-2 (no `source .env`). `|| true` at the
# tail is load-bearing: under `set -euo pipefail`, an absent key
# makes grep exit 1 → pipefail kills the script SILENTLY before
# the caller's `:?` env-guard fires (C4.1 review pass 9 C-1).
# With `|| true`, an absent key returns empty string and the
# caller's `:?` reports it with an actionable message.
extract_env() {
	local key="$1"
	grep -E "^${key}=" .env | tail -n1 | cut -d= -f2- \
		| sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
		      -e 's/^"//' -e 's/"$//' \
		      -e "s/^'//" -e "s/'\$//" || true
}

B2_BACKUP_BUCKET=$(extract_env B2_BACKUP_BUCKET)
B2_ENDPOINT=$(extract_env B2_ENDPOINT)
B2_ACCESS_KEY_ID=$(extract_env B2_ACCESS_KEY_ID)
B2_APPLICATION_KEY=$(extract_env B2_APPLICATION_KEY)

: "${B2_BACKUP_BUCKET:?must be set in /opt/ai-gateway/.env (e.g. ai-gateway-backups)}"
: "${B2_ENDPOINT:?must be set in /opt/ai-gateway/.env (e.g. https://s3.us-west-002.backblazeb2.com)}"
: "${B2_ACCESS_KEY_ID:?must be set in /opt/ai-gateway/.env}"
: "${B2_APPLICATION_KEY:?must be set in /opt/ai-gateway/.env}"

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
# Full S3 URL — CH builds the path itself. B2's S3-compat endpoint
# uses the pattern `<endpoint>/<bucket>/<key>` (NOT the AWS
# region-scoped `<bucket>.s3.<region>.amazonaws.com` form).
# Object name `ch-${STAMP}.zip` mirrors `pg-${STAMP}.sql.gz` —
# tech-name consistency makes `rclone ls` output scannable.
S3_URL="${B2_ENDPOINT%/}/${B2_BACKUP_BUCKET}/clickhouse/ch-${STAMP}.zip"

echo "[backup-ch] BACKUP DATABASE gateway → ${S3_URL}"

# Heredoc piped via stdin — keeps secrets off the command line.
# `docker exec -i` is required for stdin to reach the container.
# Explicit 600s receive/send timeouts: default is 300s which is too
# tight for ~2 GB transfer on a 100 Mbit upstream. 600s is comfortably
# > p95 backup time. CLAUDE.md §10.3 spirit — every external call
# has a transport-level cap to prevent cron-stuck jobs (C4.1 review
# pass 9 H-4).
docker exec -i ai-gateway-clickhouse clickhouse-client \
	--receive_timeout 600 --send_timeout 600 <<SQL
BACKUP DATABASE gateway
TO S3('${S3_URL}', '${B2_ACCESS_KEY_ID}', '${B2_APPLICATION_KEY}')
SQL

echo "[backup-ch] OK"
