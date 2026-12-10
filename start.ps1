[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet("auto", "dev", "web", "preview", "build", "build-frontend", "run", "check", "help")]
    [string]$Mode = "auto",

    [int]$Port = 0,
    [switch]$SkipInstall,
    [switch]$NoOpen,
    [switch]$AllowMissingCanvas,
    [switch]$NoBundle
)

$ErrorActionPreference = "Stop"
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot

# Add common user toolchain paths so newly installed Bun/Rust work without reopening the shell.
foreach ($extraDir in @(
    (Join-Path $env:USERPROFILE ".bun\bin"),
    (Join-Path $env:USERPROFILE ".cargo\bin")
)) {
    if ((Test-Path $extraDir) -and (($env:PATH -split ";") -notcontains $extraDir)) {
        $env:PATH = "$extraDir;$env:PATH"
    }
}

# Add Visual Studio bundled CMake to PATH when cmake is not globally installed.
if ($null -eq (Get-Command "cmake" -ErrorAction SilentlyContinue)) {
    $vswhereInit = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path $vswhereInit) {
        $vsRootInit = & $vswhereInit -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
        if ($vsRootInit) {
            $vsCmakeBin = Join-Path $vsRootInit "Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin"
            if ((Test-Path $vsCmakeBin) -and (($env:PATH -split ";") -notcontains $vsCmakeBin)) {
                $env:PATH = "$vsCmakeBin;$env:PATH"
            }
        }
    }
}

function Write-Info([string]$Message) {
    Write-Host "[TrellisStudio] $Message" -ForegroundColor Cyan
}

function Write-Ok([string]$Message) {
    Write-Host "[OK]   $Message" -ForegroundColor Green
}

function Write-Warn([string]$Message) {
    Write-Host "[WARN] $Message" -ForegroundColor Yellow
}

function Write-Err([string]$Message) {
    Write-Host "[ERR]  $Message" -ForegroundColor Red
}

function Test-CommandExists([string]$Name) {
    return $null -ne (Get-Command $Name -ErrorAction SilentlyContinue)
}

function Get-RustInfo {
    if (-not (Test-CommandExists "rustc") -or -not (Test-CommandExists "cargo")) {
        return @{ Installed = $false; Version = $null; MeetsMin = $false }
    }
    $verLine = (& rustc --version 2>$null) | Select-Object -First 1
    $ver = $null
    $meets = $false
    if ($verLine -match 'rustc\s+(\d+\.\d+\.\d+)') {
        $ver = [version]$Matches[1]
        $meets = ($ver -ge [version]"1.97.0")
    }
    return @{ Installed = $true; Version = $ver; Raw = $verLine; MeetsMin = $meets }
}

function Test-MsvcBuildTools {
    if (Test-CommandExists "cl.exe") {
        return $true
    }
    $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    if (Test-Path $vswhere) {
        $found = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath 2>$null
        if ($found) {
            return $true
        }
    }
    return $false
}

function Test-WebView2Runtime {
    $regPaths = @(
        "HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}",
        "HKCU:\Software\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}"
    )
    foreach ($p in $regPaths) {
        if (Test-Path $p) {
            $pv = (Get-ItemProperty -Path $p -ErrorAction SilentlyContinue).pv
            if ($pv) { return $pv }
        }
    }
    return $null
}

function Get-DesktopExecutable {
    $candidates = @(
        (Join-Path $ProjectRoot "src-tauri\target\x86_64-pc-windows-msvc\release\troupe.exe"),
        (Join-Path $ProjectRoot "src-tauri\target\release\troupe.exe"),
        (Join-Path $ProjectRoot "src-tauri\target\x86_64-pc-windows-msvc\debug\troupe.exe"),
        (Join-Path $ProjectRoot "src-tauri\target\debug\troupe.exe")
    )
    foreach ($exe in $candidates) {
        if (Test-Path $exe) { return $exe }
    }
    return $null
}

function Get-RgSidecarPath {
    return (Join-Path $ProjectRoot "src-tauri\bin\rg-x86_64-pc-windows-msvc.exe")
}

function Ensure-FrontendDeps {
    if ($SkipInstall) { return }
    if (Test-Path (Join-Path $ProjectRoot "node_modules")) { return }

    Write-Info "node_modules not found; installing frontend dependencies..."
    if (Test-CommandExists "bun") {
        & bun install
    } elseif (Test-CommandExists "npm") {
        & npm install --no-package-lock --ignore-scripts
    } else {
        Write-Err "Neither Bun nor npm was found. Install Node.js (>= 20) or Bun (>= 1.3)."
        exit 1
    }
    if ($LASTEXITCODE -ne 0) {
        Write-Err "Dependency installation failed (exit code $LASTEXITCODE)."
        exit $LASTEXITCODE
    }
}

function Invoke-Vite([string[]]$ViteArgs) {
    if (Test-CommandExists "bun") {
        & bun x vite @ViteArgs | Out-Host
    } else {
        & npx vite @ViteArgs | Out-Host
    }
}

function Invoke-Tauri([string[]]$TauriArgs) {
    if (Test-CommandExists "bun") {
        & bun run tauri @TauriArgs | Out-Host
    } else {
        & npx tauri @TauriArgs | Out-Host
    }
}

function Build-Frontends {
    Ensure-FrontendDeps
    Write-Info "Building web frontend (dist-web)..."
    Invoke-Vite @("build", "--config", "vite.config.web.ts")
    if ($LASTEXITCODE -ne 0) {
        Write-Err "Web frontend build failed (exit code $LASTEXITCODE)."
        exit $LASTEXITCODE
    }
    Write-Info "Building Tauri frontend (dist-tauri)..."
    Invoke-Vite @("build", "--config", "vite.config.tauri.ts")
    if ($LASTEXITCODE -ne 0) {
        Write-Err "Tauri frontend build failed (exit code $LASTEXITCODE)."
        exit $LASTEXITCODE
    }
    Write-Ok "Frontends built successfully: dist-web/ and dist-tauri/."
}

function Get-DesktopMissingPrereqs {
    $missing = @()
    $rust = Get-RustInfo
    if (-not $rust.Installed) {
        $missing += "Rust toolchain (>= 1.97): install via https://rustup.rs/ or 'winget install Rustlang.Rustup'"
    } elseif (-not $rust.MeetsMin) {
        $missing += "Rust >= 1.97 required (found $($rust.Version)): run 'rustup update stable'"
    }
    if (-not (Test-MsvcBuildTools)) {
        $missing += "Visual Studio C++ Build Tools (MSVC): install 'Desktop development with C++' via Visual Studio Installer or 'winget install Microsoft.VisualStudio.2022.BuildTools'"
    }
    $rgPath = Get-RgSidecarPath
    if (-not (Test-Path $rgPath)) {
        $missing += "Ripgrep sidecar missing ($rgPath): restore from git via 'git sparse-checkout add src-tauri/bin'"
    }
    return $missing
}

function Show-Check {
    Write-Info "Environment & build readiness check:"
    if (Test-CommandExists "node") {
        Write-Ok "Node.js: $(& node -v)"
    } else {
        Write-Err "Node.js: NOT FOUND"
    }

    if (Test-CommandExists "bun") {
        Write-Ok "Bun: $(& bun --version)"
    } else {
        Write-Warn "Bun: NOT FOUND (npm fallback is active; recommended: powershell -c 'irm bun.sh/install.ps1 | iex')"
    }

    $rust = Get-RustInfo
    if ($rust.Installed -and $rust.MeetsMin) {
        Write-Ok "Rust: $($rust.Raw)"
    } elseif ($rust.Installed) {
        Write-Err "Rust: $($rust.Raw) (requires >= 1.97)"
    } else {
        Write-Err "Rust: NOT FOUND (requires >= 1.97 for Tauri desktop build)"
    }

    if (Test-MsvcBuildTools) {
        Write-Ok "MSVC Build Tools: Found"
    } else {
        Write-Err "MSVC Build Tools: NOT FOUND (required for Windows Rust/Tauri compilation)"
    }

    $wv2 = Test-WebView2Runtime
    if ($wv2) {
        Write-Ok "WebView2 Runtime: $wv2"
    } else {
        Write-Warn "WebView2 Runtime: Not detected in registry"
    }

    if (Test-Path (Get-RgSidecarPath)) {
        Write-Ok "Ripgrep sidecar: Present"
    } else {
        Write-Warn "Ripgrep sidecar: Missing (run 'git sparse-checkout add src-tauri/bin')"
    }

    if (Test-Path (Join-Path $ProjectRoot "node_modules")) {
        Write-Ok "node_modules: Installed"
    } else {
        Write-Warn "node_modules: Not installed"
    }

    if (Test-Path (Join-Path $ProjectRoot "dist-web\index.html")) {
        Write-Ok "dist-web: Built"
    } else {
        Write-Warn "dist-web: Not built"
    }

    if (Test-Path (Join-Path $ProjectRoot "dist-tauri\tauri-index.html")) {
        Write-Ok "dist-tauri: Built"
    } else {
        Write-Warn "dist-tauri: Not built"
    }

    if (Test-Path (Join-Path $ProjectRoot "canvas\bundle\index.html")) {
        Write-Ok "canvas/bundle: Present"
    } else {
        Write-Warn "canvas/bundle: Missing (fetched automatically during desktop release build)"
    }

    $exe = Get-DesktopExecutable
    if ($exe) {
        Write-Ok "Desktop binary: $exe"
    } else {
        Write-Warn "Desktop binary: Not built yet"
    }
}

function Show-Help {
    @"
TrellisStudio (Troupe) Startup Script

Usage:
  .\start.ps1 [Mode] [-Port <number>] [-SkipInstall] [-NoOpen] [-AllowMissingCanvas] [-NoBundle]
  start.bat   [Mode] [options...]

Modes:
  auto            (Default) Launch compiled desktop exe if present; else start Tauri dev
                  if Rust/MSVC are ready; otherwise preview the compiled web build.
  dev             Start Tauri desktop app in development mode (requires Rust + MSVC).
  web             Start Vite web client dev server with HMR (Node.js only).
  preview         Serve the compiled dist-web/ production bundle (Node.js only).
  build           Full production build: frontends + Tauri desktop installer/binary
                  (add -NoBundle to build troupe.exe only without NSIS/WiX installers).
  build-frontend  Build dist-web/ and dist-tauri/ frontends only (Node.js only).
  run             Launch an already-compiled desktop binary (troupe.exe).
  check           Check local toolchain and build artifact status.
  help            Show this help message.

Examples:
  .\start.ps1
  .\start.ps1 check
  .\start.ps1 web -Port 5173
  .\start.ps1 preview -Port 4173
  .\start.ps1 build-frontend
  .\start.ps1 build
  .\start.ps1 dev
"@ | Write-Host
}

function Start-WebDev {
    Ensure-FrontendDeps
    $usePort = if ($Port -gt 0) { $Port } else { 5173 }
    $argsList = @("--config", "vite.config.web.ts", "--port", "$usePort")
    if (-not $NoOpen) { $argsList += "--open" }
    Write-Info "Starting Web UI dev server on http://localhost:$usePort ..."
    Invoke-Vite $argsList
    exit $LASTEXITCODE
}

function Start-WebPreview {
    Ensure-FrontendDeps
    if (-not (Test-Path (Join-Path $ProjectRoot "dist-web\index.html"))) {
        Write-Info "dist-web not found; building web frontend first..."
        Invoke-Vite @("build", "--config", "vite.config.web.ts")
        if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
    }
    $usePort = if ($Port -gt 0) { $Port } else { 4173 }
    $argsList = @("preview", "--config", "vite.config.web.ts", "--port", "$usePort")
    if (-not $NoOpen) { $argsList += "--open" }
    Write-Info "Starting Web UI production preview on http://localhost:$usePort ..."
    Invoke-Vite $argsList
    exit $LASTEXITCODE
}

function Start-DesktopDev {
    Ensure-FrontendDeps
    $missing = Get-DesktopMissingPrereqs
    if ($missing.Count -gt 0) {
        Write-Err "Cannot start Tauri desktop dev mode because prerequisites are missing:"
        foreach ($item in $missing) { Write-Host "  - $item" -ForegroundColor Yellow }
        Write-Info "Tip: Run '.\start.ps1 web' or '.\start.ps1 preview' to start the Web UI with Node.js alone."
        exit 1
    }
    Write-Info "Starting Tauri desktop app in development mode..."
    Invoke-Tauri @("dev", "--config", "src-tauri/tauri.conf.dev.json")
    exit $LASTEXITCODE
}

function Start-DesktopBuild {
    Ensure-FrontendDeps
    $missing = Get-DesktopMissingPrereqs
    if ($missing.Count -gt 0) {
        Write-Err "Cannot build Tauri desktop app because prerequisites are missing:"
        foreach ($item in $missing) { Write-Host "  - $item" -ForegroundColor Yellow }
        Write-Info "Tip: Run '.\start.ps1 build-frontend' to build dist-web/ and dist-tauri/ without Rust."
        exit 1
    }

    if (-not (Test-Path (Join-Path $ProjectRoot "canvas\bundle\index.html"))) {
        if ($AllowMissingCanvas) {
            $env:TERMUL_ALLOW_MISSING_CANVAS_BUNDLE = "1"
            Write-Warn "Skipping figcraft canvas bundle (TERMUL_ALLOW_MISSING_CANVAS_BUNDLE=1)."
        } else {
            Write-Info "Fetching figcraft canvas bundle (canvas/bundle)..."
            if (Test-CommandExists "bun") {
                & bun (Join-Path $ProjectRoot "scripts\canvas\fetch-figcraft-bundle.mjs")
            } else {
                & node --use-env-proxy (Join-Path $ProjectRoot "scripts\canvas\fetch-figcraft-bundle.mjs")
            }
            if ($LASTEXITCODE -ne 0) {
                Write-Err "Failed to fetch canvas bundle. Retry with -AllowMissingCanvas for offline builds."
                exit $LASTEXITCODE
            }
        }
    }

    Build-Frontends

    $tauriArgs = @("build", "--config", "src-tauri/tauri.conf.prod.json")
    $tempOverrideConfig = $null
    if ($NoBundle) {
        $tauriArgs += "--no-bundle"
        Write-Info "Building Tauri desktop release executable (--no-bundle)..."
    } else {
        if (-not $env:TAURI_SIGNING_PRIVATE_KEY) {
            Write-Warn "TAURI_SIGNING_PRIVATE_KEY is not set; disabling updater signature artifacts for local build."
            $tempOverrideConfig = Join-Path $ProjectRoot "src-tauri\target\.tauri.local-unsigned.json"
            New-Item -ItemType Directory -Path (Split-Path -Parent $tempOverrideConfig) -Force | Out-Null
            Set-Content -Path $tempOverrideConfig -Value '{"bundle":{"createUpdaterArtifacts":false}}' -Encoding Ascii
            $tauriArgs += @("--config", $tempOverrideConfig)
        }
        Write-Info "Building Tauri desktop release bundle..."
    }
    try {
        Invoke-Tauri $tauriArgs
        $buildExit = $LASTEXITCODE
    } finally {
        if ($tempOverrideConfig -and (Test-Path $tempOverrideConfig)) {
            Remove-Item $tempOverrideConfig -Force -ErrorAction SilentlyContinue
        }
    }
    if ($buildExit -ne 0) {
        Write-Err "Tauri desktop build failed (exit code $buildExit)."
        exit $buildExit
    }
    if ($NoBundle) {
        Write-Ok "Build completed! Executable is at src-tauri\target\release\troupe.exe"
    } else {
        Write-Ok "Build completed! Artifacts are in src-tauri\target\release\bundle\"
    }
}

function Start-DesktopRun {
    $exe = Get-DesktopExecutable
    if (-not $exe) {
        Write-Err "No compiled desktop binary found under src-tauri\target\."
        Write-Info "Run '.\start.ps1 build' or '.\start.ps1 dev' first."
        exit 1
    }
    Write-Info "Launching desktop binary: $exe"
    Start-Process -FilePath $exe -WorkingDirectory $ProjectRoot
}

switch ($Mode) {
    "help"           { Show-Help }
    "check"          { Show-Check }
    "build-frontend" { Build-Frontends }
    "build"          { Start-DesktopBuild }
    "dev"            { Start-DesktopDev }
    "web"            { Start-WebDev }
    "preview"        { Start-WebPreview }
    "run"            { Start-DesktopRun }
    "auto" {
        $exe = Get-DesktopExecutable
        if ($exe) {
            Start-DesktopRun
            break
        }
        $missing = Get-DesktopMissingPrereqs
        if ($missing.Count -eq 0) {
            Start-DesktopDev
        } else {
            Write-Warn "Desktop runtime prerequisites are not complete:"
            foreach ($item in $missing) { Write-Host "  - $item" -ForegroundColor Yellow }
            Write-Info "Falling back to compiled Web UI preview mode..."
            Start-WebPreview
        }
    }
}
