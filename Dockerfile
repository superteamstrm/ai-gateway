# Single image, two entry points (gateway + worker). docker-compose
# launches each as a separate `command:` override.
#
# ## Single-image rationale
#
# Gateway and worker share 95%+ of their dependency footprint
# (Fastify pulls a lot, but worker also pulls pg/redis/CH/zod/pino).
# One image = one build cache, one set of layers to push, half the
# deploy bandwidth. The `command:` override picks the entry point
# in compose / k8s manifests.
#
# ## Why tsx at runtime instead of compiling to dist/
#
# The monorepo packages declare `main` / `exports` pointing at
# `./src/index.ts` (the dev convention — tsx watch handles it).
# Switching to `dist/index.js` for production would either
# (a) double-build every dev run, or (b) require a publishConfig
# rewrite step. Neither is worth the ~100ms tsx startup overhead
# for long-running services — workers and gateways restart on
# deploys, not per-request.
#
# When this becomes a hot-path concern (deploys taking too long
# in CI, or cold-start latency in serverless platforms): replace
# tsx with a bundler step (esbuild produces a single
# self-contained dist/index.js per entry point in <500ms).
# Tracked in TODO.md.

FROM node:22-alpine AS base
WORKDIR /app
RUN apk add --no-cache tini
RUN corepack enable && corepack prepare pnpm@9.15.0 --activate

# --- install stage ---
# Layer caching: deps first, source last. Lockfile + manifests
# change less often than source, so this cache hits on most builds.
FROM base AS install
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
COPY packages/shared/package.json packages/shared/
COPY packages/core/package.json packages/core/
COPY packages/gateway/package.json packages/gateway/
COPY packages/worker/package.json packages/worker/
COPY scripts/package.json scripts/
RUN pnpm install --frozen-lockfile --prod

# --- runtime stage ---
FROM base AS runtime
ENV NODE_ENV=production

# Copy installed prod deps + source as the `node` user (UID 1000)
# rather than root. Stage 12 C2 hardening — container processes
# never run with root privileges, limiting blast radius if the
# Node.js runtime hits a sandbox-escape bug. `node:22-alpine`
# ships the `node` user out of the box; no useradd needed.
#
# --chown=node:node on every COPY so files are readable+executable
# by the runtime user. Without this, COPY defaults to root:root
# and `USER node` below cannot read /app/packages/* contents.
COPY --from=install --chown=node:node /app/node_modules ./node_modules
COPY --from=install --chown=node:node /app/packages/shared/node_modules packages/shared/node_modules
COPY --from=install --chown=node:node /app/packages/core/node_modules packages/core/node_modules
COPY --from=install --chown=node:node /app/packages/gateway/node_modules packages/gateway/node_modules
COPY --from=install --chown=node:node /app/packages/worker/node_modules packages/worker/node_modules

# Manifests + source (.ts directly executed via tsx).
COPY --chown=node:node package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY --chown=node:node packages packages
COPY --chown=node:node scripts scripts

USER node

# tini as PID 1: handles SIGTERM/SIGCHLD properly so the worker /
# gateway processes see signals (Node doesn't reap zombies natively
# when running as PID 1 in containers).
ENTRYPOINT ["/sbin/tini", "--"]

# Default CMD points at the gateway. docker-compose overrides for
# the worker service. Operators running `docker run <image>` without
# a command get the gateway (more common interactive case).
CMD ["pnpm", "--filter", "@ai-gateway/gateway", "exec", "tsx", "src/index.ts"]
