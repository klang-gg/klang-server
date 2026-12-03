# Self-hosting kit

What you need to run Klang on your own machine with Docker Compose: Caddy in front with automatic
HTTPS, Postgres 17, Valkey, an S3 store (Silo, the community fork of MinIO), LiveKit for voice,
video and screen sharing, and Klang's API, gateways, web and staff panel.

The full guide (requirements, DNS, firewall, email, updating, backups and common problems) is at
**[docs.klang.gg/self-hosting](https://docs.klang.gg/self-hosting/)**.

## Quick start

You need a Linux machine with Docker (64-bit x86 or ARM: the images are published for
`linux/amd64` and `linux/arm64`), four DNS hostnames pointing at it (the app, the panel, files
and voice), and these ports open: 80 and 443 (TCP), 443 (UDP, for HTTP/3), 7881 (TCP), and 7882
and 3478 (UDP).

```bash
cd selfhost
cp .env.example .env
sh init-env.sh               # fills every secret
$EDITOR .env                 # your four hostnames, and SMTP if you want email
docker compose pull           # this release's images (or: docker compose build)
docker compose up -d
```

Register your account in your browser, then make it the admin of the staff panel (it asks you to
set up two-factor authentication the first time):

```bash
docker compose exec api node dist/cli/create-admin.js <your username or email>
```

## What's here

| File                 | What it is                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------ |
| `docker-compose.yml` | The services, their volumes and healthchecks. Only Caddy and LiveKit's media ports are published |
| `Caddyfile`          | The four hostnames: the app (web, `/api`, `/gateway`, `/bot-gateway`), the panel, files, voice   |
| `.env.example`       | Every setting, documented; what's optional is off                                                |
| `init-env.sh`        | Fills each `change-me` of `.env` with a random secret                                            |
| `s3-init.sh`         | Creates the bucket, its public reads and expiry rule, and the API's own key, at every start      |
| `static/`            | How the web and panel images serve their files and learn your hostnames when they start          |
| `compose.local.yml`  | Trying it on one computer, with `.localhost` hostnames and Caddy's own certificates              |

Each release's images are on GitHub's registry (`ghcr.io/klang-gg/klang-<name>`, tagged with the
release's version), built from this repository's `apps/*/Dockerfile`: `docker compose build`
builds the same ones locally. `s3` is a two-line build on top of Silo's image, made by
`docker compose up` itself.

## Your own changes

Don't edit `docker-compose.yml`: an update replaces it. Put your changes in a
`compose.override.yml` next to it. Compose reads it by itself with every command, and git
ignores it (`.gitignore`), like `.env` and a `backups/` folder. For example, to cap the size of
the API's logs on disk:

```yaml
services:
  api:
    logging:
      options:
        max-size: 10m
        max-file: '3'
```

The guide's "Behind your own reverse proxy" page has a longer one.

## Users

Every service runs as an unprivileged user, set in `docker-compose.yml`, and Valkey asks for a
password (`VALKEY_PASSWORD`) even inside Docker's network. To check the users:

```bash
for s in $(docker compose ps --services); do echo "$s $(docker compose exec -T "$s" id -u)"; done
```
