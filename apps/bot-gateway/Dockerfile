# syntax=docker/dockerfile:1
#
# The bot gateway (apps/bot-gateway, Klang 0.0.25) for production (docs/10, "El gateway de
# bots"), for Klang Cloud and for the self-hosting kit (selfhost/docker-compose.yml). It's
# built from the repo root:
#
#   docker build -f apps/bot-gateway/Dockerfile -t klang-bot-gateway .
#
# The same four stages as the people's gateway (apps/gateway/Dockerfile): prune with
# `turbo prune --docker`, production dependencies apart, compile, and a final image with Node,
# those dependencies and the `dist/`s, with no tools and no `.env`.
#
# **Debian 13 (trixie, glibc 2.41), never Alpine or bookworm**, for the same reason as the
# people's gateway: uWebSockets.js is a native binary precompiled for glibc 2.38 or later and
# for the ABI of each Node major (`uws_linux_x64_127.node` is Node 22 on amd64,
# `uws_linux_arm64_127.node` on arm64: the package brings both, and step 2 keeps the one of the
# architecture being built). The Node major is the one in .nvmrc, in CI and in development.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-trixie-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

# ── 1. Prune: only the packages the bot gateway depends on (shared, protocol, db,
# gateway-core and bot-api).
FROM base AS prune
WORKDIR /repo
COPY . .
RUN pnpm dlx turbo@2.10.12 prune @klang/bot-gateway --docker

# ── 2. The production dependencies. uWebSockets.js isn't on npm: the lockfile pins it as the
# GitHub tarball of its version (codeload.github.com), which pnpm downloads without git.
# `discord-api-types` stays out: it's a development dependency, used only as types.
FROM base AS deps
WORKDIR /repo
COPY --from=prune /repo/out/json/ .
COPY --from=prune /repo/.npmrc ./.npmrc
# No scripts: the root's `prepare` (husky) is for development, and nothing in production
# needs to compile on install (uWebSockets.js comes precompiled).
RUN pnpm install --frozen-lockfile --prod --ignore-scripts
# The uWebSockets.js package brings the binary for every system and every Node: only the one
# for this platform and this ABI stays. If it isn't there, better to fail here than at startup.
RUN set -eu; \
    uws="$(dirname "$(readlink -f apps/bot-gateway/node_modules/uWebSockets.js/package.json)")"; \
    binary="uws_linux_$(node -p process.arch)_$(node -p process.versions.modules).node"; \
    test -f "$uws/$binary"; \
    find "$uws" -maxdepth 1 -name 'uws_*.node' ! -name "$binary" -delete; \
    cd apps/bot-gateway && node -e "require('uWebSockets.js')"

# ── 3. Everything, and compile.
FROM base AS build
WORKDIR /repo
COPY --from=prune /repo/out/json/ .
COPY --from=prune /repo/.npmrc ./.npmrc
RUN pnpm install --frozen-lockfile
COPY --from=prune /repo/out/full/ .
# `turbo prune` doesn't copy what belongs to no package: the shared TypeScript config.
COPY --from=prune /repo/tsconfig.base.json ./tsconfig.base.json
RUN pnpm turbo run build --filter=@klang/bot-gateway \
    && find packages apps -path '*/dist/*' -name '*.test.*' -delete

# ── 4. The final image.
FROM node:${NODE_VERSION}-trixie-slim AS final
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* /usr/local/include
ENV NODE_ENV=production
# Owned by root and read-only for whoever runs it: the process can't rewrite its own code.
COPY --from=deps /repo /app
COPY --from=build /repo/packages/shared/dist /app/packages/shared/dist
COPY --from=build /repo/packages/protocol/dist /app/packages/protocol/dist
COPY --from=build /repo/packages/db/dist /app/packages/db/dist
COPY --from=build /repo/packages/gateway-core/dist /app/packages/gateway-core/dist
COPY --from=build /repo/packages/bot-api/dist /app/packages/bot-api/dist
COPY --from=build /repo/apps/bot-gateway/dist /app/apps/bot-gateway/dist
WORKDIR /app/apps/bot-gateway
# The unprivileged user the official Node image brings (uid 1000).
USER node
# 3003: the WebSocket and /health (public). The /metrics one (BOT_GATEWAY_METRICS_PORT) isn't
# published: it's only reachable over the private network (docs/09).
EXPOSE 3003
# For `docker run` and any orchestrator that reads it (some check /health on their own). With
# Node's fetch: the image has no curl.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.BOT_GATEWAY_PORT || '3003') + '/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# Directly with node, without pnpm: it gets SIGTERM and sends every bot RECONNECT (index.ts).
CMD ["node", "dist/index.js"]
