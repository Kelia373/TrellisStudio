#!/usr/bin/env pwsh
# Thin PowerShell wrapper around scripts/release/upload-r2-release.mjs.
# Credentials are read from the environment:
#   R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY
# Optional: R2_BUCKET (default marginworks-dl), R2_PREFIX (default trellis).
# Use -DryRun (or --dry-run) to print the full ordered upload plan without
# credentials or network requests.
param(
  [string]$AssetsDir = 'release-assets',
  [string]$Version,
  [string]$LatestStable = 'latest-stable.r2.json',
  [string]$Latest = 'latest.r2.json',
  [switch]$DryRun,
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]]$Rest = @()
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest

$forwarded = @()
foreach ($arg in $Rest) {
  if ($arg -eq '--dry-run') {
    $DryRun = $true
  }
  else {
    $forwarded += $arg
  }
}

if (-not $Version) {
  throw 'Version is required. Usage: publish-r2.ps1 -Version <version> [-AssetsDir release-assets] [-LatestStable latest-stable.r2.json] [-Latest latest.r2.json] [-DryRun]'
}

$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  $node = Get-Command bun -ErrorAction SilentlyContinue
}
if (-not $node) {
  throw 'node or bun is required to run upload-r2-release.mjs'
}

$script = Join-Path $PSScriptRoot 'upload-r2-release.mjs'
$arguments = @(
  $script,
  '--assets-dir', $AssetsDir,
  '--version', $Version,
  '--latest-stable', $LatestStable,
  '--latest', $Latest
)
if ($DryRun) {
  $arguments += '--dry-run'
}
if ($forwarded.Count -gt 0) {
  $arguments += $forwarded
}

& $node.Source @arguments
exit $LASTEXITCODE
