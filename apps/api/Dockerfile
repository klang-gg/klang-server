# syntax=docker/dockerfile:1
#
# The API (apps/api) for production (docs/10, C1), for Klang Cloud and for the self-hosting
# kit (selfhost/docker-compose.yml). It's built from the repo root:
#
#   docker build -f apps/api/Dockerfile -t klang-api .
#
# Four stages: prune the monorepo down to what the API needs (`turbo prune --docker`),
# install only the production deps, install everything and compile, and a final image with
# Node, those deps and the `dist/`s. No pnpm, npm or compilers in the final one; no `.env`
# (.dockerignore): whoever runs it sets the variables.
#
# Debian 13 (trixie) slim and not Alpine: it's what the gateway needs too (uWebSockets.js
# requires glibc 2.38 or later and doesn't work with musl) and this way both images share
# a base layer. Nothing here assumes an architecture: the same file builds linux/amd64 and
# linux/arm64 (the self-hosted images are published for both).

# Node's major comes from .nvmrc (22): if it changes there, it changes here.
ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-trixie-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
# pnpm, in the `packageManager` version (package.json), through corepack.
RUN corepack enable

# ── 1. Prune: only the packages the API depends on, and their part of the lockfile.
FROM base AS prune
WORKDIR /repo
COPY . .
# The same turbo version as the lockfile.
RUN pnpm dlx turbo@2.10.12 prune @klang/api --docker

# ── 2. The production dependencies, and nothing else. Only the package.json files and the
# lockfile: the layer is reused as long as the dependencies don't change.
FROM base AS deps
WORKDIR /repo
COPY --from=prune /repo/out/json/ .
COPY --from=prune /repo/.npmrc ./.npmrc
# No scripts: the root's `prepare` (husky) is for development, and nothing in production
# needs to compile on install.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts
# Better Auth declares development tools as optional "peer" dependencies (drizzle-kit,
# vitest, react…), and pnpm resolves them with the monorepo's: with `--prod` they still
# come in, some 90 MB the API never loads. Out they go, and it's checked that what does
# get loaded still loads. The image is glibc's (Debian): the musl builds of native packages,
# for whichever architecture this is built for (amd64 or arm64), never load either.
RUN rm -rf node_modules/.pnpm/esbuild@* node_modules/.pnpm/@esbuild+* \
      node_modules/.pnpm/lightningcss* node_modules/.pnpm/vite@* node_modules/.pnpm/vite-node@* \
      node_modules/.pnpm/vitest@* node_modules/.pnpm/@vitest+* node_modules/.pnpm/drizzle-kit@* \
      node_modules/.pnpm/tsx@* node_modules/.pnpm/react@* node_modules/.pnpm/react-dom@* \
      node_modules/.pnpm/*linux-*-musl* node_modules/.pnpm/*linuxmusl* \
    && cd apps/api && node --input-type=module -e " \
      await import('better-auth'); await import('better-auth/adapters/drizzle'); \
      await import('better-auth/plugins'); await import('@sentry/node'); \
      await import('fastify'); await import('@aws-sdk/client-s3'); \
      await import('livekit-server-sdk'); await import('stripe');" \
    && cd ../../packages/db && node --input-type=module -e " \
      await import('drizzle-orm/postgres-js/migrator'); await import('postgres');"

# ── 3. Everything (with the dev deps, to compile) and compile.
FROM base AS build
WORKDIR /repo
COPY --from=prune /repo/out/json/ .
COPY --from=prune /repo/.npmrc ./.npmrc
RUN pnpm install --frozen-lockfile
COPY --from=prune /repo/out/full/ .
# `turbo prune` doesn't copy what belongs to no package: the shared TypeScript config.
COPY --from=prune /repo/tsconfig.base.json ./tsconfig.base.json
RUN pnpm turbo run build --filter=@klang/api \
    && find packages apps -path '*/dist/*' -name '*.test.*' -delete

# ── 4. The final image: the pruned monorepo with its production deps and the compiled code.
FROM node:${NODE_VERSION}-trixie-slim AS final
# Out with what isn't needed to run: the package managers the image brings.
RUN rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
      /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
      /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-* /usr/local/include
ENV NODE_ENV=production
# Owned by root and read-only for whoever runs it: the process can't rewrite its own code.
COPY --from=deps /repo /app
COPY --from=build /repo/packages/shared/dist /app/packages/shared/dist
COPY --from=build /repo/packages/protocol/dist /app/packages/protocol/dist
COPY --from=build /repo/packages/bot-api/dist /app/packages/bot-api/dist
COPY --from=build /repo/packages/db/dist /app/packages/db/dist
COPY --from=build /repo/packages/db/drizzle /app/packages/db/drizzle
COPY --from=build /repo/apps/api/dist /app/apps/api/dist
WORKDIR /app/apps/api
# The unprivileged user the official Node image brings (uid 1000).
USER node
EXPOSE 3001
# Directly with node, without pnpm: it gets SIGTERM and closes cleanly (index.ts).
#   Migrate (pre-deploy command):  node /app/packages/db/dist/migrate.js
#   CLIs:  node dist/cli/create-admin.js · staff.js · beta.js · games.js · purge-accounts.js · stats.js
CMD ["node", "dist/index.js"]
