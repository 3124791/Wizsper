#!/usr/bin/env bash
# Wizsper Chat — one-command setup for macOS / Linux / WSL
#
# Usage:
#   ./setup.sh              # configure, upload secret, deploy to Cloudflare
#   ./setup.sh --local      # local development only (wrangler dev)
#   ./setup.sh --name my-chat --deploy
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22.19+ is required. Install it from https://nodejs.org and run setup again." >&2
  exit 1
fi

echo "Using Node.js $(node -v)"
exec node scripts/setup.mjs "$@"
