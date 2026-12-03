# Klang Server

Klang is a chat app with servers, channels, groups and direct messages, plus voice, video and
screen sharing. This repository is the code that runs Klang Cloud at [klang.gg](https://klang.gg),
without the billing, so you can run Klang on your own machine.

- **License:** [AGPL-3.0](LICENSE).
- **Guide:** [docs.klang.gg/self-hosting](https://docs.klang.gg/self-hosting/).
- **Kit:** [`selfhost/`](selfhost/), for Docker Compose.

## What you get

- The whole app: servers, channels, groups and direct messages, voice, video and screen sharing,
  bots written for Discord's API, and a staff panel to moderate your install.
- Nothing to buy and nothing locked behind a plan. By default each file can be up to 500 MB and
  each person can store 100 GB. You can lower those and the other limits that cost you disk and
  bandwidth, like screen and camera quality.
- Caddy in front with automatic HTTPS, Postgres, Valkey, an S3 store and LiveKit for calls. The
  images are built for `linux/amd64` and `linux/arm64`.
- People use it in the browser, or install it as a web app. The official desktop app only opens
  klang.gg.

## What it isn't

- **Not a network.** An install doesn't talk to klang.gg or to other installs, and accounts from
  one don't work on another. There's no federation.
- **No official support.** Whoever runs an install operates it, moderates it and answers for it,
  including under the EU Digital Services Act and the GDPR where they apply.
- **No telemetry.** An install sends us nothing.
- **No TURN over TLS.** On networks that only let HTTPS out, calls to your install don't connect,
  though chat does. The guide explains why.
- **No private attachments.** Anyone who has a file's URL can open it, as on Klang Cloud. The
  URLs can't be guessed, and nobody can list the files.

## Quick start

You need a 64-bit Linux machine with Docker, four DNS hostnames pointing at it (the app, the
panel, files and voice) and a few ports open. The
[requirements](https://docs.klang.gg/self-hosting/requirements/) list them.

```bash
git clone --branch v0.0.31 --depth 1 https://github.com/klang-gg/klang-server.git
cd klang-server/selfhost
cp .env.example .env
sh init-env.sh               # fills every secret
$EDITOR .env                 # your four hostnames
docker compose pull
docker compose up -d
```

Register an account in your browser, then make it the admin:

```bash
docker compose exec api node dist/cli/create-admin.js <your username or email>
```

The [install guide](https://docs.klang.gg/self-hosting/install/) has every step, and how to try it
on one computer without a domain.

## Working on the code

Klang is developed in a private repository. Each release is published here as one commit on top
of the previous one, with its tag.

You need Node 22 (see `.nvmrc`) and pnpm 10:

```bash
pnpm install
pnpm build
pnpm typecheck && pnpm lint
```

If you work with an AI coding assistant, its instructions for this repository are in
[AGENTS.md](AGENTS.md).

## Bugs and contributions

**Issues are open for bugs**, with the template. Please don't use them for questions or feature
requests. To report a security problem, see [SECURITY.md](SECURITY.md), never a public issue.

Contributions aren't accepted yet: pull requests are closed without review. We'd like to accept
them in the future, and this file will say so when that happens.

## Notes for readers of the code

Comments in the code often cite `docs/NN` (for example `docs/02, messages`). Those are internal
design notes of the Klang team, in Spanish, and they aren't part of this repository. Some of
their content will be published in English at [docs.klang.gg](https://docs.klang.gg) over time.
Comments also cite internal unit codes such as `U9` or `U20`: like `docs/NN`, they point to
those internal design notes, which aren't included.

The interface is translated into ten languages (`apps/*/src/i18n/locales/`). The database
migrations under `packages/db/drizzle/` are kept as they were applied, apart from comments, so
the older ones have Spanish names.

## License

The code is under the [GNU Affero General Public License v3.0](LICENSE). If you offer a modified
Klang to others as a service, the AGPL requires you to publish your changes under the same
license.

The license covers the code, not the name or the logo: see [TRADEMARK.md](TRADEMARK.md).
Third-party fonts, icons and libraries keep their own licenses: see
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
