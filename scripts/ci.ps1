$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
Push-Location $Root

try {
    Write-Host "==> npm run build"
    npm run build

    Write-Host "==> npm run test"
    npm run test

    Write-Host "==> cargo test (src-tauri)"
    Push-Location (Join-Path $Root "src-tauri")
    cargo test
    Pop-Location

    Write-Host "==> cargo check (src-tauri)"
    Push-Location (Join-Path $Root "src-tauri")
    cargo check
    Pop-Location

    Write-Host "CI passed."
} finally {
    Pop-Location
}
