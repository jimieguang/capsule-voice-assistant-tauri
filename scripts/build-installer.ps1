$ErrorActionPreference = "Stop"

$Root = Split-Path -Parent $PSScriptRoot
$NsisDir = Join-Path $Root "src-tauri\target\release\nsis\x64"
$InstallerScript = Join-Path $NsisDir "installer.nsi"
$BundleDir = Join-Path $Root "src-tauri\target\release\bundle\nsis"
$NsisOutput = Join-Path $NsisDir "nsis-output.exe"

Push-Location $Root
try {
    if (Test-Path $BundleDir) {
        Get-ChildItem -LiteralPath $BundleDir -Filter "*-setup.exe" -File |
            Remove-Item -Force
    }

    npm run tauri build

    if (-not (Test-Path $InstallerScript)) {
        throw "NSIS script not found: $InstallerScript"
    }

    $content = Get-Content -LiteralPath $InstallerScript -Raw
    $installPatch = @'
  ; Stop ASR sidecar before overwriting bundled runtime files.
  ; Tauri's helper can miss an orphaned sidecar, so taskkill is kept as a Windows fallback.
  ExecWait '"$SYSDIR\taskkill.exe" /F /T /IM "${MAINBINARYNAME}.exe"'
  ExecWait '"$SYSDIR\taskkill.exe" /F /T /IM "senseVoice.exe"'
  !if "${INSTALLMODE}" == "currentUser"
    nsis_tauri_utils::KillProcessCurrentUser "${MAINBINARYNAME}.exe"
    nsis_tauri_utils::KillProcessCurrentUser "senseVoice.exe"
  !else
    nsis_tauri_utils::KillProcess "${MAINBINARYNAME}.exe"
    nsis_tauri_utils::KillProcess "senseVoice.exe"
  !endif
  Pop $R0
  Pop $R0
  Sleep 2000

'@

    $uninstallPatch = @'
  ; Stop ASR sidecar before deleting bundled runtime files.
  ; Tauri's helper can miss an orphaned sidecar, so taskkill is kept as a Windows fallback.
  ExecWait '"$SYSDIR\taskkill.exe" /F /T /IM "${MAINBINARYNAME}.exe"'
  ExecWait '"$SYSDIR\taskkill.exe" /F /T /IM "senseVoice.exe"'
  !if "${INSTALLMODE}" == "currentUser"
    nsis_tauri_utils::KillProcessCurrentUser "${MAINBINARYNAME}.exe"
    nsis_tauri_utils::KillProcessCurrentUser "senseVoice.exe"
  !else
    nsis_tauri_utils::KillProcess "${MAINBINARYNAME}.exe"
    nsis_tauri_utils::KillProcess "senseVoice.exe"
  !endif
  Pop $R0
  Pop $R0
  Sleep 2000

'@

    $runtimeCleanupPatch = @'
  ; Delete runtime ASR sidecar data, including first-run downloaded model files.
  RMDir /r /REBOOTOK "$INSTDIR\resources\asr"
  RMDir /r /REBOOTOK "$INSTDIR\asr"

'@

    if ($content -notmatch [regex]::Escape('Stop ASR sidecar before overwriting bundled runtime files.')) {
        $marker = "Section Install`r`n  SetOutPath `$INSTDIR"
        if (-not $content.Contains($marker)) {
            $marker = "Section Install`n  SetOutPath `$INSTDIR"
        }
        if (-not $content.Contains($marker)) {
            throw "NSIS install marker not found"
        }
        $content = $content.Replace($marker, "Section Install`r`n" + $installPatch + "  SetOutPath `$INSTDIR")
        Set-Content -LiteralPath $InstallerScript -Value $content -Encoding UTF8
    }

    if ($content -notmatch [regex]::Escape('Stop ASR sidecar before deleting bundled runtime files.')) {
        $marker = "Section Uninstall`r`n"
        if (-not $content.Contains($marker)) {
            $marker = "Section Uninstall`n"
        }
        if (-not $content.Contains($marker)) {
            throw "NSIS uninstall section marker not found"
        }
        $content = $content.Replace($marker, $marker + $uninstallPatch)
        Set-Content -LiteralPath $InstallerScript -Value $content -Encoding UTF8
    }

    if ($content -notmatch [regex]::Escape('RMDir /r /REBOOTOK "$INSTDIR\asr"')) {
        $marker = "  ; Delete uninstaller"
        if (-not $content.Contains($marker)) {
            throw "NSIS uninstall marker not found: $marker"
        }
        $content = $content.Replace($marker, $runtimeCleanupPatch + $marker)
        Set-Content -LiteralPath $InstallerScript -Value $content -Encoding UTF8
    }

    $makensis = (Get-Command makensis.exe -ErrorAction SilentlyContinue).Source
    if (-not $makensis) {
        $makensis = Join-Path $env:LOCALAPPDATA "tauri\NSIS\makensis.exe"
    }
    if (-not (Test-Path $makensis)) {
        throw "makensis.exe not found"
    }

    Push-Location $NsisDir
    try {
        & $makensis "installer.nsi"
    } finally {
        Pop-Location
    }

    if (-not (Test-Path $NsisOutput)) {
        throw "Patched NSIS output not found: $NsisOutput"
    }

    $BundleInstaller = Get-ChildItem -LiteralPath $BundleDir -Filter "*-setup.exe" -File |
        Sort-Object LastWriteTime -Descending |
        Select-Object -First 1
    if (-not $BundleInstaller) {
        throw "Tauri installer output not found in: $BundleDir"
    }

    Copy-Item -LiteralPath $NsisOutput -Destination $BundleInstaller -Force
    Remove-Item -LiteralPath $NsisOutput -Force
    Write-Host "Patched installer written to: $($BundleInstaller.FullName)" -ForegroundColor Green
} finally {
    Pop-Location
}
