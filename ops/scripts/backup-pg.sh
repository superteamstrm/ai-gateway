#!/usr/bin/env bash
# Postgres backup → Backblaze B2 via rclone streaming.
#
# Stage 12 C4. Cron-driven daily at 03:00 UTC per
# `docs/server-setup.md §11.5`. Operator can also run by hand
# for ad-hoc snapshots.
#
# Streaming pipeline (`pg_dump | gzip | rclone rcat`) — NO
# `/tmp` staging. The 8 GB VPS uses systemd tmpfs (~4 GB cap),
# and a multi-GB pg_dump would OOM the box if buffered. `rcat`
# (rclone v1.50+) reads stdin straight to the remote object.
# Review pass 3 H-4 caught the staging risk.
#
# Pre-conditions on the host:
#   - rclone configured with a remote named `b2` (see operator
#     playbook §11.2).
#   - /opt/ai-gateway/.env contains B2_BACKUP_BUCKET. We do NOT
#     `source .env` (C1.1 B-2 lesson: source mangles bcrypt
#     hashes in other vars); grep-extract single value instead.
#
# Retention: B2 lifecycle rule prunes objects older than 30 days.
# See `docs/server-setup.md §11.1` for the bucket setup recipe.
#
# Exit codes:
#   0 — dump streamed to B2 successfully.
#   1 — pre-condition failed OR rclone pipeline non-zero.

set -euo pipefail

cd /opt/ai-gateway

[[ -f .env ]] || {
	echo "[backup-pg] /opt/ai-gateway/.env not found — see docs/server-setup.md §7" >&2
	exit 1
}

# Grep-extract per C1.1 B-2 (no `source .env`). The `|| true` at
# the tail is load-bearing: under `set -euo pipefail`, an absent
# key makes grep exit 1 → pipefail propagates → command
# substitution returns non-zero → script exits silently BEFORE the
# `:?` env-guard fires (C4.1 review pass 9 C-1). With `|| true`,
# the pipeline returns empty string on miss and the `:?` reports
# the missing var with an actionable message.
B2_BACKUP_BUCKET=$(grep -E '^B2_BACKUP_BUCKET=' .env | tail -n1 | cut -d= -f2- \
	| sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
	      -e 's/^"//' -e 's/"$//' \
	      -e "s/^'//" -e "s/'\$//" || true)
: "${B2_BACKUP_BUCKET:?must be set in /opt/ai-gateway/.env (e.g. ai-gateway-backups)}"

STAMP=$(date -u +%Y%m%dT%H%M%SZ)
DEST="b2:${B2_BACKUP_BUCKET}/postgres/pg-${STAMP}.sql.gz"

echo "[backup-pg] streaming pg_dump → gzip → ${DEST}"

# pipefail (set -o) ensures the script exits non-zero if any
# stage of the pipeline fails — pg_dump errors don't get
# silently swallowed by rclone's success exit. POSIX gives
# `set -o pipefail` first-class status under `set -eo pipefail`
# (already in `set -euo pipefail` above).
# `--no-owner` omits `ALTER TABLE ... OWNER TO gateway` lines. The
# monthly restore drill (docs/server-setup.md §11.6) restores into a
# scratch postgres container that has NO `gateway` role, so the
# OWNER lines would emit `ERROR: role "gateway" does not exist`
# during restore — a false-positive that operators misread as drill
# failure (C4.1 review pass 9 C-2). Ownership is recreated by
# migrations anyway when we restore into the real prod role.
docker exec ai-gateway-postgres pg_dump --no-owner -U gateway gateway \
	| gzip -c \
	| rclone rcat "$DEST"

echo "[backup-pg] OK"
