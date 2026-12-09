#!/usr/bin/env sh
set -eu

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"

if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' "[RepoBridge] Node.js not found on PATH." >&2
  printf '%s\n' "Please install Node.js 22.18+ (22.x), 24.x, or 26.x from https://nodejs.org/" >&2
  exit 1
fi

exec node -- "$SCRIPT_DIR/scripts/start_studio.mjs" "$@"
