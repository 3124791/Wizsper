# Wizsper Chat — deploy to Cloudflare (Windows PowerShell)
# Uses credentials in .dev.vars, uploads ADMIN_PASSWORD, and runs `wrangler deploy`.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js 22.19+ is required. Install it from https://nodejs.org and run deploy again.' -ForegroundColor Red
  exit 1
}

& node scripts/setup.mjs --deploy @args
exit $LASTEXITCODE
