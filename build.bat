@echo off
setlocal enabledelayedexpansion

:: ============================================================================
::  Capsule Voice Assistant - One-Click Build Script
::  Generates executable exe + distributable NSIS installer
::
::  Usage:
::    build.bat                   Build frontend + Rust + NSIS installer
::                                (uses pre-built senseVoice.exe)
::    build.bat --build-sidecar   Also rebuild senseVoice.exe via PyInstaller
:: ============================================================================

set "ROOT=%~dp0"
set "ROOT=%ROOT:~0,-1%"
cd /d "%ROOT%"

set "SIDECAR_SRC=%ROOT%\senseVoice_build"
set "SIDECAR_DIST=%SIDECAR_SRC%\dist\senseVoice"
set "RESOURCE_DIR=%ROOT%\src-tauri\resources\asr\senseVoice"
set "SIDECAR_BUILD_PS1=%SIDECAR_SRC%\build.ps1"
set "TAURI_INSTALLER_PS1=%ROOT%\scripts\build-installer.ps1"
set "BUNDLE_DIR=%ROOT%\src-tauri\target\release\bundle\nsis"
set "EXE_DIR=%ROOT%\src-tauri\target\release"
set "NSIS_OUTPUT=%ROOT%\src-tauri\target\release\nsis\x64\nsis-output.exe"
set "PRODUCT_NAME=CapsuleVoiceAssistant"
set "VERSION=1.0.0"

set "BUILD_SIDECAR=0"
if /i "%~1"=="--build-sidecar" set "BUILD_SIDECAR=1"

echo.
echo ============================================================
echo   Capsule Voice Assistant - Build
echo   Root: %ROOT%
echo ============================================================
echo.

:: -- [0/4] Environment check --
echo [0/4] Checking build environment...

call :check_cmd node Node.js || goto :fail
call :check_cmd npm npm || goto :fail
call :check_cmd cargo Rust/Cargo || goto :fail
call :check_cmd rustc Rust-Compiler || goto :fail

:: Check Tauri CLI
call npm list -g @tauri-apps/cli >nul 2>&1
if errorlevel 1 (
    call npm list @tauri-apps/cli >nul 2>&1
    if errorlevel 1 (
        echo   [!] Tauri CLI not found, installing dependencies...
        call npm install || goto :fail
    )
)
echo   [OK] All required tools ready
echo.

:: -- [1/4] Prepare sidecar resources --
echo [1/4] Preparing sidecar resources...

if "%BUILD_SIDECAR%"=="1" (
    echo   Building senseVoice.exe via PyInstaller...
    if not exist "%SIDECAR_BUILD_PS1%" (
        echo   [!] Sidecar build script not found: %SIDECAR_BUILD_PS1%
        goto :fail
    )
    call :check_cmd_silent python
    if errorlevel 1 (
        echo   [!] Python not found, cannot build sidecar
        goto :fail
    )
    powershell -NoProfile -ExecutionPolicy Bypass -File "%SIDECAR_BUILD_PS1%"
    if errorlevel 1 (
        echo   [!] Sidecar build failed
        goto :fail
    )
    echo   [OK] senseVoice.exe built
    echo.
)

:: Check: is senseVoice.exe already in resources?
set "SIDECAR_SOURCE="
if exist "%RESOURCE_DIR%\senseVoice.exe" (
    set "SIDECAR_SOURCE=resources"
)
:: If dist has a newer build, prefer it
if exist "%SIDECAR_DIST%\senseVoice.exe" (
    set "SIDECAR_SOURCE=dist"
)

if "!SIDECAR_SOURCE!"=="" (
    echo   [!] senseVoice.exe not found.
    echo   [!] Options:
    echo       1. Build it:    build.bat --build-sidecar
    echo       2. Place it at: src-tauri\resources\asr\senseVoice\senseVoice.exe
    goto :fail
)

:: If source is dist, sync to resources (excluding large model files)
if "!SIDECAR_SOURCE!"=="dist" (
    echo   Syncing pre-built sidecar from dist to resources...
    if exist "%RESOURCE_DIR%" rmdir /s /q "%RESOURCE_DIR%"
    mkdir "%RESOURCE_DIR%" 2>nul

    copy "%SIDECAR_DIST%\senseVoice.exe" "%RESOURCE_DIR%\senseVoice.exe" >nul
    if errorlevel 1 (
        echo   [!] Failed to copy senseVoice.exe
        goto :fail
    )

    xcopy "%SIDECAR_DIST%\_internal" "%RESOURCE_DIR%\_internal\" /E /I /Q /Y >nul
    if errorlevel 1 (
        echo   [!] Failed to copy _internal directory
        goto :fail
    )

    copy "%SIDECAR_DIST%\config.json" "%RESOURCE_DIR%\config.json" >nul 2>nul

    :: Only copy small model files. Large files are downloaded at runtime.
    if exist "%SIDECAR_DIST%\model" (
        mkdir "%RESOURCE_DIR%\model" 2>nul
        for %%f in (silero_vad.onnx tokens.txt configuration.json README.txt) do (
            if exist "%SIDECAR_DIST%\model\%%f" (
                copy "%SIDECAR_DIST%\model\%%f" "%RESOURCE_DIR%\model\%%f" >nul
            )
        )
    )
    echo   [OK] Sidecar synced to resources
) else (
    echo   [OK] Using existing senseVoice.exe in resources
)

:: Safety check: warn if large model files are present in resources
if exist "%RESOURCE_DIR%\model\model.onnx" (
    echo   [!] WARNING: model.onnx found in resources - installer will be ~1GB
    echo   [!] Large model files should be downloaded at runtime, not bundled.
    echo   [!] Run: del "%RESOURCE_DIR%\model\model.onnx"
    echo   [!] Continuing anyway...
)
if exist "%RESOURCE_DIR%\model\model_q8.onnx" (
    echo   [!] WARNING: model_q8.onnx found in resources
    echo   [!] Run: del "%RESOURCE_DIR%\model\model_q8.onnx"
)
if exist "%RESOURCE_DIR%\vad_debug_segments" (
    rmdir /s /q "%RESOURCE_DIR%\vad_debug_segments"
)
echo.

:: -- [2/4] Frontend build --
echo [2/4] Building frontend (React + Vite)...

if exist "%ROOT%\dist" rmdir /s /q "%ROOT%\dist"

call npm run build
if errorlevel 1 (
    echo   [!] Frontend build failed
    goto :fail
)
echo   [OK] Frontend build complete
echo.

:: -- [3/4] Rust compile + NSIS installer --
echo [3/4] Compiling Rust backend + generating NSIS installer...

if exist "%BUNDLE_DIR%" (
    del /q "%BUNDLE_DIR%\*-setup.exe" 2>nul
)

:: Run the existing build-installer.ps1 (includes NSIS patch logic)
powershell -NoProfile -ExecutionPolicy Bypass -File "%TAURI_INSTALLER_PS1%"
set "PS1_EXIT=!errorlevel!"

:: If PS1 failed, check if nsis-output.exe exists as fallback
if not "!PS1_EXIT!"=="0" (
    echo   [!] build-installer.ps1 exited with code !PS1_EXIT!
    echo   Checking for fallback installer output...
    if exist "%NSIS_OUTPUT%" (
        echo   Found nsis-output.exe, copying to bundle directory...
        if not exist "%BUNDLE_DIR%" mkdir "%BUNDLE_DIR%"
        powershell -NoProfile -Command "Copy-Item -LiteralPath '%NSIS_OUTPUT%' -Destination '%BUNDLE_DIR%\$([char]0x80F6 + [char]0x56CA + [char]0x8BED + [char]0x97F3 + [char]0x52A9 + [char]0x624B + '_%VERSION%_x64-setup.exe' -Force"
        if errorlevel 1 (
            echo   [!] Failed to copy installer, trying ASCII name...
            copy "%NSIS_OUTPUT%" "%BUNDLE_DIR%\CapsuleVoiceAssistant_%VERSION%_x64-setup.exe" >nul
        )
        echo   [OK] Installer copied via fallback
    ) else (
        echo   [!] No installer output found
        goto :fail
    )
)

:: Verify installer exists in bundle directory
set "FOUND_INSTALLER=0"
if exist "%BUNDLE_DIR%\*-setup.exe" (
    set "FOUND_INSTALLER=1"
)

if "!FOUND_INSTALLER!"=="0" (
    if exist "%NSIS_OUTPUT%" (
        echo   Fallback: copying nsis-output.exe to bundle directory...
        if not exist "%BUNDLE_DIR%" mkdir "%BUNDLE_DIR%"
        powershell -NoProfile -Command "Copy-Item -LiteralPath '%NSIS_OUTPUT%' -Destination '%BUNDLE_DIR%\$([char]0x80F6 + [char]0x56CA + [char]0x8BED + [char]0x97F3 + [char]0x52A9 + [char]0x624B + '_%VERSION%_x64-setup.exe' -Force"
        if errorlevel 1 (
            copy "%NSIS_OUTPUT%" "%BUNDLE_DIR%\CapsuleVoiceAssistant_%VERSION%_x64-setup.exe" >nul
        )
        set "FOUND_INSTALLER=1"
    )
)

if "!FOUND_INSTALLER!"=="0" (
    echo   [!] No installer generated
    goto :fail
)

echo   [OK] Rust compile + NSIS installer complete
echo.

:: -- [4/4] Summary --
echo [4/4] Build artifacts summary
echo.

:: Executable exe
set "FOUND_EXE=0"
for %%f in ("%EXE_DIR%\*.exe") do (
    set "fname=%%~nxf"
    if /i not "!fname!"=="senseVoice.exe" (
        if /i not "!fname!"=="nsis-output.exe" (
            if not "%%~pf"=="%EXE_DIR%\deps\" (
                if not "%%~pf"=="%EXE_DIR%\build\" (
                    if not "%%~pf"=="%EXE_DIR%\nsis\x64\" (
                        echo   Executable:
                        echo     %%~f
                        echo     Size: %%~zf bytes
                        set "FOUND_EXE=1"
                    )
                )
            )
        )
    )
)

:: Installer
set "FOUND_INSTALLER=0"
if exist "%BUNDLE_DIR%" (
    for %%f in ("%BUNDLE_DIR%\*-setup.exe") do (
        echo.
        echo   Installer:
        echo     %%~f
        echo     Size: %%~zf bytes
        set "FOUND_INSTALLER=1"
    )
)

if "!FOUND_INSTALLER!"=="0" (
    echo   [!] No installer found in: %BUNDLE_DIR%
)

echo.
echo ============================================================
echo   Build complete!
echo ============================================================
echo.
echo   Executable:  src-tauri\target\release\
echo   Installer:   src-tauri\target\release\bundle\nsis\
echo.
echo   Tip: Use --build-sidecar to rebuild senseVoice.exe via PyInstaller
echo.

:end
exit /b 0

:: -- Failure --
:fail
echo.
echo ============================================================
echo   Build FAILED! Check error messages above.
echo ============================================================
echo.
exit /b 1

:: ============================================================================
::  Helper functions
:: ============================================================================

:check_cmd
:: Check if command exists in PATH
:: %1 = command name, %2 = display name
where %1 >nul 2>&1
if errorlevel 1 (
    echo   [!] %2 not found, please install: %1
    exit /b 1
)
echo   [OK] %2
exit /b 0

:check_cmd_silent
:: Silently check if command exists in PATH
where %1 >nul 2>&1
exit /b %errorlevel%
