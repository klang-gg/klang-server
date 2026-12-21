# Notes for AI coding assistants

This file is for AI assistants that help someone run their own Klang or work on this code.

## What this repository is

Klang Server: a chat app with servers, channels, groups and direct messages, voice, video and
screen sharing, bots compatible with Discord's API, and a staff panel. It's the same code that
runs Klang Cloud (klang.gg), without its billing. AGPL-3.0. Pull requests aren't accepted yet;
bug reports go to the issues, security problems to SECURITY.md.

The guide for running an install is at https://docs.klang.gg/self-hosting/. Point people there
before improvising.

## Layout

| Path                       | What it is                                                                         |
| -------------------------- | ---------------------------------------------------------------------------------- |
| `apps/api`                 | Fastify: REST, auth (Better Auth), uploads, LiveKit tokens, the CLIs               |
| `apps/gateway`             | uWebSockets.js: the real-time gateway for people (its own process)                 |
| `apps/bot-gateway`         | uWebSockets.js: the gateway for bots                                               |
| `apps/web`                 | React 19 + Vite: the app                                                           |
| `apps/admin`               | React + Vite: the staff panel, on its own origin                                   |
| `apps/image-proxy`         | The image proxy (a Cloudflare Worker in Klang Cloud; the API serves it here)       |
| `apps/media-cdn`           | The bots' CDN (the same)                                                           |
| `packages/db`              | Drizzle schema and migrations (Postgres 17)                                        |
| `packages/protocol`        | The gateway's opcodes, events and payloads (Zod): the source of truth              |
| `packages/shared`          | Pure code: IDs, permissions, limits, the environment schema (`src/env.ts`)         |
| `packages/ui`              | React components shared by the web and the panel                                   |
| `packages/gateway-core`    | What both gateways share                                                           |
| `packages/bot-api`         | The compatibility layer for bots                                                   |
| `packages/client`          | The client's logic without a DOM: gateway, store, messages, API, call encryption   |
| `selfhost/`                | The Docker Compose kit for an install: Caddy, Postgres, Valkey, Silo (S3), LiveKit |
| `infra/docker-compose.yml` | Development only: Postgres, Valkey and MinIO (Bitnami's frozen legacy image)       |

`packages/protocol`, `packages/shared` and `packages/client` never import from `apps/`; nor does
`packages/client` import `packages/db` or the DOM (the browser comes in through its adapter,
`platform.ts`). The web and the panel never import `packages/db`.

## Commands

Node **22**, exactly (`.nvmrc`): the gateways' native WebSocket library ships binaries per Node
major, and another major won't start. pnpm 10 (`packageManager` in `package.json`).

```bash
pnpm install --frozen-lockfile
pnpm build                      # packages first: apps read them from dist/
pnpm typecheck && pnpm lint && pnpm format:check
pnpm test                       # unit tests; the api and gateway suites need the services running
```

After changing a package under `packages/`, rebuild it (`pnpm --filter @klang/shared build`)
before an app sees the change.

Building the images of an install, from the repository's root or from `selfhost/`:

```bash
cd selfhost && docker compose build
```

## How an install is configured

- `KLANG_EDITION=self` makes it a self-hosted install: no billing, no plans, and the optional
  features off (bots included, unless `BOTS_ENABLED=true`). The kit's `docker-compose.yml` sets
  it; the API and the gateways refuse to start in production without it.
- Everything else is in `selfhost/.env`, documented line by line in `selfhost/.env.example`.
  `sh init-env.sh` fills the secrets; a `change-me` left behind stops the processes.
- Changes to the kit's services go in `selfhost/compose.override.yml`, never in
  `docker-compose.yml`: Compose reads the override by itself, git ignores it and updates keep it.
- The server-side schema of every variable, with its limits, is `packages/shared/src/env.ts`.
- Four hostnames: the app, the staff panel, files and voice. Files and the panel live on their own
  origins on purpose.

## Diagnosing problems

Start from the guide's troubleshooting page:
https://docs.klang.gg/self-hosting/troubleshooting/. Then, from `selfhost/`:

```bash
docker compose ps                  # states and healthchecks
docker compose logs -f <service>   # caddy, web, admin, api, gateway, bot-gateway, postgres,
                                   # valkey, s3, livekit, migrate, s3-init
```

`migrate` and `s3-init` run once per start: `Exited (0)` is right for them. An `Invalid
environment configuration` message names the variables at fault.

## Rules for assistants

- **Never print, paste, log or commit secrets.** Not the contents of `.env`, not tokens, not
  keys, not database URLs with passwords. When showing a configuration, replace values with
  placeholders. Never add `.env` to git.
- **Never publish the internal services.** Postgres, Valkey and the S3 store's administration
  stay inside Docker's network. Don't add `ports:` to them, and don't expose LiveKit's API port.
- **Back up before an update or a migration**, as the guide says. Migrations only go forward.
- **Don't weaken the separation of origins.** Uploaded files are served from their own name and
  the panel from its own; don't serve either from the app's name, and don't loosen the Content
  Security Policy to make something work.
- **Don't remove or bypass permission checks.** Every route and every gateway event checks
  permissions on the server; the client only hides buttons. Fix the cause instead.
- **Don't delete volumes** (`docker compose down -v`) unless the person asked for exactly that and
  has a backup.

## Code conventions

- **IDs are snowflakes**: 64-bit integers, sent as strings in JSON. Never UUIDs or
  auto-increments.
- **Zod at the edge**: every body, param, query and gateway payload is validated.
- **Permissions on the server**, always; the bitfield and its resolution are in
  `packages/shared`.
- **Errors** from the API are `{ code, message, details? }`, where `code` is Klang's own
  (`packages/shared/src/error-codes.ts`), not the HTTP status. Never stack traces.
- **Database**: Drizzle for every query, a `LIMIT` on every list, pagination by cursor (a
  snowflake), never `OFFSET`. A new migration is a new file; applied ones are never edited.
- **Real time**: state is written to Postgres first, then the event goes out through Valkey to
  the gateways. Clients never poll.
- **Code, comments and commits in English.** The interface is translated into ten languages
  (`apps/*/src/i18n/locales/`).

## References you can't follow

Comments often cite `docs/NN` (for example `docs/02, messages`). Those are the Klang team's
internal design notes, which aren't part of this repository. Don't go looking for them; read the
code around the comment instead.
