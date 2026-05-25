#!/usr/bin/env bash
# Bring down the production stack. Same overlay + profile selection
# as up.sh so the down operation reaches every container that the
# corresponding up brought up.
#
# Usage:
#   ./ops/scripts/down.sh             # stop everything
#   ./ops/scripts/down.sh --volumes   # stop AND drop named volumes (DESTRUCTIVE — irreversible data loss)
#
# Default: containers are stopped + removed, named volumes (postgres-data,
# clickhouse-data, redis-data, caddy-data, caddy-config, prometheus-data,
# alertmanager-data, grafana-data) PERSIST. Pass --volumes only when
# wiping a host for a fresh re-bootstrap.
#
# See ARCHITECTURE.md §13.2.

set -euo pipefail

cd "$(dirname "$0")/../.."

exec docker compose \
	-f docker-compose.yml \
	-f docker-compose.prod.yml \
	--profile observability \
	down "$@"
