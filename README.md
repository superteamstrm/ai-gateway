# AI Gateway

Unified proxy server for AI requests from the company's apps to
fal.ai (and other providers in the future).

## Documentation map

- **`ARCHITECTURE.md`** — full design: stack, auth model, schema,
  HTTP surface, observability. Read first.
- **`CLAUDE.md`** — coding rules + decision boundaries for
  contributors.
- **`TODO.md`** — known tech debt with concrete trigger
  conditions for each item.
- **`docs/operator-runbook.md`** — **operational procedures
  for production**. Where to look when you're doing a monthly
  pricing import, investigating billing drift, or
  troubleshooting a CLI error. CLI + SQL workflows that don't
  have admin UI yet.
- **`docs/fal-api-notes.md`** — observed shapes of fal API
  responses (and the gaps where fal doesn't expose what
  ARCHITECTURE.md assumed they would).
- **`docs/integration-lessons.md`** — distilled lessons from
  integration work (mocks vs reality, schema migration
  pre-flight, the Stage 9 fal-API-doesn't-exist pivot).
- **`docs/observability-recipes.md`** — PromQL recipes for
  Prometheus dashboards (Stage 11 lights these up).

## Quick commands

```bash
# Local infrastructure (Postgres + Redis + ClickHouse).
docker compose up -d postgres redis clickhouse

# Migrations.
pnpm migrate:all          # apply to dev DB
pnpm migrate:test:all     # apply to test DB

# Run the gateway + worker locally (docker-compose, both services).
docker compose up -d

# Test suite.
pnpm test                 # full sweep
pnpm test:watch           # interactive

# Operator workflows — see docs/operator-runbook.md for full steps.
pnpm sync:pricing-from-csv <path-to-csv>                    # pricing import (Stage 9)
pnpm reconcile:enter-manual <YYYY-MM-DD> <fal-billed-usd>   # billing reconcile (Stage 9 C7)
```

## Stages shipped

- **Stages 0–12 shipped**: scaffolding → auth → pricing/ClickHouse
  → fal provider → queue → image upload → rate limiting → worker
  → manual pricing/billing workflow (Stage 9 pivot) → stats API
  → observability → deployment. See `ARCHITECTURE.md` §14 for the
  per-stage checklists + closure reports.
- Stage 9 pivoted to an operator-curated manual workflow after
  C4 discovery proved fal doesn't publicly expose pricing/usage
  APIs. See `docs/integration-lessons.md` Lesson 5 + `TODO.md` #40.
- **Current frontier**: Stage 12 C5 (first production deploy —
  operator action per `docs/server-setup.md`) + Stage 13 (Pilot:
  connect Cleaner Pro, observe, gradual rollout).

## Contributing

Follow `CLAUDE.md`. Highlights:

- Conventional commits. Atomic — one logical change per commit.
- `pnpm lint && pnpm test && pnpm tsc --noEmit` before commit.
- Never log secrets, request bodies, JWTs, or API keys.
- Never `throw new Error('...')` in product code — use the
  classes from `@ai-gateway/shared/errors`.
- Never `JSON.parse` external input without Zod.
- Schema migrations: `\d <table>` against the live DB BEFORE
  writing the migration (lesson 4 in
  `docs/integration-lessons.md`).
