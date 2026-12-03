# syntax=docker/dockerfile:1
#
# The staff panel (apps/admin) for a self-hosted install (selfhost/docker-compose.yml, docs/14).
# Built from the repository's root, like the API's:
#
#   docker build -f apps/admin/Dockerfile -t klang-admin .
#
# A self build for any domain (KLANG_EDITION=self, no VITE_API_URL): the image is the same for
# everyone, and its container writes the install's hosts into index.html and the security
# headers when it starts (selfhost/static/render-config.sh, packages/shared/src/self-runtime.ts).
# The final image is Caddy serving the files: no Node, no sources, no source maps.

ARG NODE_VERSION=22

FROM node:${NODE_VERSION}-trixie-slim AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable

# ── 1. Prune: only the packages this app depends on, and their part of the lockfile.
FROM base AS prune
WORKDIR /repo
COPY . .
RUN pnpm dlx turbo@2.10.12 prune @klang/admin --docker

# ── 2. Install and build. A build for any domain must leave the placeholders in.
FROM base AS build
WORKDIR /repo
COPY --from=prune /repo/out/json/ .
COPY --from=prune /repo/.npmrc ./.npmrc
RUN pnpm install --frozen-lockfile
COPY --from=prune /repo/out/full/ .
# `turbo prune` doesn't copy what belongs to no package: the shared TypeScript config.
COPY --from=prune /repo/tsconfig.base.json ./tsconfig.base.json
ENV KLANG_EDITION=self
RUN pnpm turbo run build --filter=@klang/admin \
    && find apps/admin/dist -name '*.map' -delete \
    && grep -q 'klang-self.invalid' apps/admin/dist/index.html

# ── 3. The final image: Caddy and the files.
FROM caddy:2.11.9-alpine AS final
COPY --from=build /repo/apps/admin/dist /srv
# The originals the container renders from at every start.
RUN mkdir -p /opt/klang && mv /srv/index.html /srv/_headers /opt/klang/
# Not root: a static file server on 8080 needs no privilege. Only what render-config writes (the
# page and the headers) and Caddy's own folders belong to the user (nobody).
RUN mkdir -p /run/klang && touch /srv/index.html \
    && chown -R 65534:65534 /run/klang /srv/index.html /data /config
USER 65534:65534
COPY selfhost/static/Caddyfile /etc/caddy/Caddyfile
COPY --chmod=0755 selfhost/static/render-config.sh /usr/local/bin/render-config
EXPOSE 8080
CMD ["sh", "-c", "render-config && exec caddy run --config /etc/caddy/Caddyfile --adapter caddyfile"]
