#!/usr/bin/env bash
# Wizsper Chat — deploy to Cloudflare (macOS / Linux / WSL)
# Uses credentials in .dev.vars, uploads ADMIN_PASSWORD, and runs `wrangler deploy`.
set -euo pipefail
cd "$(dirname "$0")"

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js 22.19+ is required. Install it from https://nodejs.org and run deploy again." >&2
  exit 1
fi

exec node scripts/setup.mjs --deploy "$@"
