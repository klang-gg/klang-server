#!/bin/sh
# Fills every `change-me` of .env with a fresh random secret, in place. Run it once, after
# `cp .env.example .env`; it never touches a value that isn't `change-me`.
#
#   sh init-env.sh [path to .env]
set -eu

file="${1:-.env}"
if [ ! -f "$file" ]; then
  echo "init-env: no $file (cp .env.example .env first)" >&2
  exit 1
fi

# Hex from the kernel's generator: safe inside a URL (POSTGRES_PASSWORD and VALKEY_PASSWORD go in one).
hex() { od -An -tx1 -N"$1" /dev/urandom | tr -d ' \n'; }
# 32 bytes in base64: the format of the two keys that encrypt (WEBHOOK_TOKEN_KEY, APP_SIGNING_KEY_KEY).
key32() { head -c 32 /dev/urandom | base64 | tr -d '\n'; }

tmp="$file.tmp.$$"
filled=0
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    *=change-me)
      name="${line%%=*}"
      case "$name" in
        WEBHOOK_TOKEN_KEY | APP_SIGNING_KEY_KEY) value="$(key32)" ;;
        LIVEKIT_API_KEY) value="API$(hex 8)" ;;
        S3_ROOT_USER) value="root$(hex 6)" ;;
        S3_API_ACCESS_KEY) value="klang$(hex 10)" ;;
        *) value="$(hex 32)" ;;
      esac
      printf '%s=%s\n' "$name" "$value"
      filled=$((filled + 1))
      ;;
    *) printf '%s\n' "$line" ;;
  esac
done < "$file" > "$tmp"
mv "$tmp" "$file"
chmod 600 "$file"
echo "init-env: $filled secrets written to $file"
