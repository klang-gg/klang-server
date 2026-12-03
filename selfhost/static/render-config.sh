#!/bin/sh
# Makes the web (or the panel) image this install's, when its container starts.
#
# The image is built once for any domain (packages/shared/src/self-runtime.ts): its index.html
# and its security headers carry three placeholder hosts. Here they become the real ones, from
# the environment (selfhost/docker-compose.yml): no request more when the app opens, and the
# first byte is already right. The originals stay in /opt/klang, so a restart with other names
# renders again.
set -eu

check() {
  # A host name and maybe a port, nothing else: what goes in the HTML can't be anything else.
  if ! printf '%s' "$2" | grep -Eq '^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?(:[0-9]{1,5})?$'; then
    echo "render-config: $1 must be a host name (and maybe :port), not \"$2\"" >&2
    exit 1
  fi
}
check KLANG_APP_HOST "${KLANG_APP_HOST:-}"
check KLANG_FILES_HOST "${KLANG_FILES_HOST:-}"
check KLANG_VOICE_HOST "${KLANG_VOICE_HOST:-}"

render() {
  sed -e "s/app\.klang-self\.invalid/${KLANG_APP_HOST}/g" \
    -e "s/files\.klang-self\.invalid/${KLANG_FILES_HOST}/g" \
    -e "s/voice\.klang-self\.invalid/${KLANG_VOICE_HOST}/g" "$1"
}

mkdir -p /run/klang
render /opt/klang/index.html > /srv/index.html

# The build's `_headers` (Cloudflare's format: a path, then its headers indented) as Caddy
# directives, so both editions send the same ones.
render /opt/klang/_headers | awk '
  /^\// { n++; printf "@headers%d path %s\n", n, $1; next }
  /^  [A-Za-z-]+: / {
    line = $0; sub(/^  /, "", line)
    i = index(line, ": "); name = substr(line, 1, i - 1); value = substr(line, i + 2)
    # No header the build writes has a double quote; if one ever does, stop here.
    if (index(value, "\"") > 0) { print "render-config: a header value with a double quote" > "/dev/stderr"; exit 1 }
    printf "header @headers%d %s \"%s\"\n", n, name, value
  }
' > /run/klang/headers.caddy

if grep -q 'klang-self\.invalid' /srv/index.html /run/klang/headers.caddy; then
  echo 'render-config: a placeholder is left' >&2
  exit 1
fi
