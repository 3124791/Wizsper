# Wizsper Chat — one-command setup for Windows PowerShell
#
# Usage:
#   .\setup.ps1              # configure, upload secret, deploy to Cloudflare
#   .\setup.ps1 --local      # local development only (wrangler dev)
#   .\setup.ps1 --name my-chat --deploy
#
# If PowerShell blocks scripts, run:
#   powershell -ExecutionPolicy Bypass -File .\setup.ps1
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host 'Node.js 22.19+ is required. Install it from https://nodejs.org and run setup again.' -ForegroundColor Red
  exit 1
}

$nodeVersion = (& node -v)
Write-Host "Using Node.js $nodeVersion" -ForegroundColor DarkGray
& node scripts/setup.mjs @args
exit $LASTEXITCODE
