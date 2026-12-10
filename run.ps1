[CmdletBinding()]
param(
    # Non-interactive escape hatch: `.\run.ps1 3` runs choice 3 and exits.
    [Parameter(Position = 0)]
    [string]$Choice = "",

    # Extra arguments for the chosen command, e.g. `.\run.ps1 5 src/a.test.ts`.
    [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
    [string[]]$Rest = @()
)

# Native tools (bun, cargo) write progress and warnings to stderr; with "Stop"
# PowerShell would turn any of that into a terminating error. The exit code is
# what matters here, and it is read from $LASTEXITCODE.
$ErrorActionPreference = "Continue"
$ProjectRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $ProjectRoot
$StartScript = Join-Path $ProjectRoot "start.ps1"

# Bun/Rust can be installed after the terminal opened; make them reachable.
foreach ($extraDir in @(
    (Join-Path $env:USERPROFILE ".bun\bin"),
    (Join-Path $env:USERPROFILE ".cargo\bin")
)) {
    if ((Test-Path $extraDir) -and (($env:PATH -split ";") -notcontains $extraDir)) {
        $env:PATH = "$extraDir;$env:PATH"
    }
}

# The tests need React's development build. Without this the suite loads the
# production bundle and `act(...)` rejects thousands of updates (the same trap
# that makes a full run look broken while single files pass).
$env:NODE_ENV = "test"

function Write-Menu([string]$Message) { Write-Host $Message -ForegroundColor Cyan }
function Write-Note([string]$Message) { Write-Host "        $Message" -ForegroundColor DarkGray }
function Write-Hit([string]$Message) { Write-Host $Message -ForegroundColor Green }

# Each entry: Key, Label, Note, Action (a scriptblock with no parameters).
function Get-MenuItems {
    return @(
        @{
            Key    = "1"
            Label  = "Tauri 桌面开发模式（改前端即时生效，推荐）"
            Note   = "tauri dev，Rust 增量编译 + 前端 HMR"
            Action = { & $StartScript dev }
        },
        @{
            Key    = "2"
            Label  = "运行已编译的桌面版"
            Note   = "启动 src-tauri\target 下的 troupe.exe（不含未编译的新改动）"
            Action = { & $StartScript run }
        },
        @{
            Key    = "3"
            Label  = "前端类型检查（最快）"
            Note   = "bun run typecheck，不编译 Rust"
            Action = { & bun run typecheck }
        },
        @{
            Key    = "4"
            Label  = "Rust 类型检查（正在修 Rust 时用）"
            Note   = "cargo check，约 10 秒；但它和 build 的缓存不通用"
            Action = { & cargo check --manifest-path (Join-Path $ProjectRoot "src-tauri\Cargo.toml") }
        },
        @{
            Key    = "5"
            Label  = "前端测试"
            Note   = "bun run test；可带路径只跑部分，如 5 src/renderer/lib/agents"
            Action = { & bun run test @Rest }
        },
        @{
            Key    = "6"
            Label  = "Rust 测试（Rune 客户端）"
            Note   = "cargo test -p troupe-app；首次编译较慢"
            Action = { & cargo test --manifest-path (Join-Path $ProjectRoot "apps\rune\Cargo.toml") -p troupe-app }
        },
        @{
            Key    = "7"
            Label  = "web 版开发服务器（完全不碰 Rust）"
            Note   = "浏览器打开，改前端最快"
            Action = { & $StartScript web }
        },
        @{
            Key    = "8"
            Label  = "打生产安装包（耗时长，出包才用）"
            Note   = "前端 + Tauri release 构建，产物在 src-tauri\target\release"
            Action = { & $StartScript build }
        },
        @{
            Key    = "9"
            Label  = "环境自检"
            Note   = "检查 Node/Bun/Rust/MSVC/WebView2/构建产物"
            Action = { & $StartScript check }
        },
        @{
            Section = "客户端开发（不编译 Rust，移动端暂不涉及）"
        },
        @{
            Key    = "10"
            Label  = "客户端全套自检（提交前跑一次）"
            Note   = "typecheck + lint + 测试，一条命令过完"
            Action = {
                & bun run typecheck
                if ($LASTEXITCODE -ne 0) { Write-Host "typecheck 失败，已中止。" -ForegroundColor Red; return }
                & bun run lint
                if ($LASTEXITCODE -ne 0) { Write-Host "lint 失败，已中止。" -ForegroundColor Red; return }
                & bun run test @Rest
            }
        },
        @{
            Key    = "11"
            Label  = "前端 lint 检查"
            Note   = "biome lint，只报问题不修改"
            Action = { & bun run lint }
        },
        @{
            Key    = "12"
            Label  = "前端 lint 自动修复"
            Note   = "biome lint --write，会直接改文件"
            Action = { & bun run lint:fix }
        },
        @{
            Key    = "13"
            Label  = "只构建 web 前端（验证生产构建）"
            Note   = "vite build，产物 dist-web/；不碰 Rust"
            Action = { & bun run build:web }
        },
        @{
            Key    = "14"
            Label  = "前端测试（watch 模式）"
            Note   = "改文件自动重跑；Ctrl+C 退出"
            Action = { & bun run test:watch @Rest }
        },
        @{
            Key    = "0"
            Label  = "退出"
            Note   = ""
            Action = { }
        }
    )
}

function Show-Menu {
    Write-Host ""
    Write-Menu "=============================================="
    Write-Menu "  TrellisStudio 常用命令"
    Write-Menu "=============================================="
    foreach ($item in Get-MenuItems) {
        if ($item.Section) {
            Write-Host ""
            Write-Host ("  -- {0} --" -f $item.Section) -ForegroundColor DarkCyan
            continue
        }
        Write-Host ("  [{0}] {1}" -f $item.Key, $item.Label) -ForegroundColor White
        if ($item.Note) { Write-Note $item.Note }
    }
    Write-Host ""
}

function Invoke-Choice([string]$Key) {
    $item = Get-MenuItems | Where-Object { $_.Key -and $_.Key -eq $Key }
    if (-not $item) {
        Write-Host "无效选项：$Key" -ForegroundColor Yellow
        return $false
    }
    Write-Host ""
    Write-Hit ">>> $($item.Label)"
    Write-Host ""
    & $item.Action
    return $true
}

# `.\run.ps1 3` — run one choice and exit, so the menu never blocks a script.
if ($Choice) {
    if (-not (Invoke-Choice $Choice)) { exit 2 }
    exit $LASTEXITCODE
}

# The menu loops so the window stays useful after a slow build finishes.
while ($true) {
    Show-Menu
    $answer = Read-Host "请输入编号（0-14，0 退出）"
    $trimmed = if ($null -eq $answer) { "" } else { $answer.Trim() }
    if ($trimmed -eq "") { continue }
    if ($trimmed -eq "0") {
        Write-Host "已退出。" -ForegroundColor DarkGray
        exit 0
    }
    [void](Invoke-Choice $trimmed)
    Write-Host ""
    [void](Read-Host "按回车返回菜单")
}
