#!/usr/bin/env pwsh
$ErrorActionPreference = "Stop"

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error "Node.js not found on PATH. Please install Node.js 22.18+ (22.x), 24.x, or 26.x from https://nodejs.org/"
  exit 1
}

$scriptPath = Join-Path $PSScriptRoot "scripts\start_studio.mjs"
& node -- $scriptPath @args
exit $LASTEXITCODE
