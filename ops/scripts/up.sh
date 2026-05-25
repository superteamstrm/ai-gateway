#!/usr/bin/env bash
# Bring up the production stack — dev compose + prod overlay +
# observability profile. Wraps the long compose command operators
# would otherwise need to type at every restart.
#
# Usage:
#   ./ops/scripts/up.sh                 # bring up everything
#   ./ops/scripts/up.sh gateway worker  # bring up only specific services
#
# Idempotent: re-running with no changes is a no-op. To force
# recreation (e.g. after editing .env), use:
#   ./ops/scripts/up.sh --force-recreate <service>
#
# See ARCHITECTURE.md §13.2.

set -euo pipefail

cd "$(dirname "$0")/../.."

exec docker compose \
	-f docker-compose.yml \
	-f docker-compose.prod.yml \
	--profile observability \
	up -d "$@"
