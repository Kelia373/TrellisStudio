#requires -Version 5.1
<#
.SYNOPSIS
  Isolated regression test for the Windows NSIS uninstaller hooks.

.DESCRIPTION
  Compiles the real src-tauri/windows/installer-hooks.nsh into a small NSIS
  installer/uninstaller harness and checks three cases in a temporary directory:

    1. Delete app data + nested junctions with sentinels in their targets:
       every junction is unlinked, app data is removed, external targets are
       untouched, and the app, shortcuts and uninstall registry key are gone.
    2. Do not delete app data: app, shortcuts and registry key are removed,
       app data and its junctions remain untouched.
    3. A junction cannot be unlinked: app data is kept (no RmDir /r over the
       link) while the app, shortcuts and registry key are still removed.

  The harness never reads or writes the real %APPDATA%\com.trellis-studio.app,
  ~/.claude, ~/.codex or ~/.gemini. It only uses a temporary root and a test
  registry key under HKCU\Software\TrellisItem251Test.

  The uninstaller is installed the same way the real POSTINSTALL hook does it:
  the NSIS uninstaller is renamed to uninstall-helper.exe and the compiled
  uninstall-launcher is installed as uninstall.exe. The inherited TEMP/TMP is
  pointed at a separate writable directory to verify that the launcher does not
  copy the real uninstaller there (that is the Low-integrity TEMP failure mode).
#>
param(
  [string]$MakensisPath = '',
  [string]$RustcPath = '',
  [string]$InheritedTemp = '',
  [switch]$KeepTemp
)

$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$hookSource = Join-Path $repoRoot 'src-tauri\windows\installer-hooks.nsh'
$launcherSource = Join-Path $repoRoot 'src-tauri\src\windows_uninstall_launcher.rs'

function Resolve-Tool([string]$explicit, [string[]]$names, [string[]]$candidates) {
  if ($explicit) {
    if (-not (Test-Path -LiteralPath $explicit)) { throw "Tool not found: $explicit" }
    return $explicit
  }
  foreach ($name in $names) {
    $cmd = Get-Command $name -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
  }
  foreach ($candidate in $candidates) {
    if ($candidate -and (Test-Path -LiteralPath $candidate)) { return $candidate }
  }
  throw "Could not find any of: $($names -join ', '). Pass the path explicitly."
}

$makensis = Resolve-Tool $MakensisPath @('makensis.exe', 'makensis') @(
  (Join-Path $env:LOCALAPPDATA 'tauri\NSIS\makensis.exe'),
  'C:\Program Files (x86)\NSIS\makensis.exe',
  'C:\Program Files\NSIS\makensis.exe'
)
$rustc = Resolve-Tool $RustcPath @('rustc.exe', 'rustc') @(
  (Join-Path $env:USERPROFILE '.cargo\bin\rustc.exe')
)
foreach ($required in @($hookSource, $launcherSource)) {
  if (-not (Test-Path -LiteralPath $required)) { throw "Missing source: $required" }
}

# Prefer a normal-integrity temp parent under LOCALAPPDATA (D:\dsh-tmp on this
# machine is Low integrity, which is the very failure mode being tested).
$tempParent = Join-Path $env:LOCALAPPDATA 'Temp'
if (-not (Test-Path -LiteralPath $tempParent)) {
  $tempParent = [System.IO.Path]::GetTempPath()
}
$root = Join-Path $tempParent ("trellis-nsis-item251-" + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $root | Out-Null
if ($KeepTemp) { Write-Host "Test root: $root" }

$instDir = Join-Path $root 'inst'
$desktopDir = Join-Path $root 'desktop'
$startMenuDir = Join-Path $root 'startmenu'
$appDataRoot = Join-Path $root 'appdata\com.trellis-studio.app'
$localAppDataRoot = Join-Path $root 'localappdata\com.trellis-studio.app'
$targetsRoot = Join-Path $root 'targets'
$managedInheritedTemp = -not $InheritedTemp
if ($managedInheritedTemp) {
  $inheritedTemp = Join-Path $root 'inherited-temp'
} else {
  $inheritedTemp = $InheritedTemp
  New-Item -ItemType Directory -Force -Path $inheritedTemp | Out-Null
}
$uninstallKey = 'Software\TrellisItem251Test\Uninstall\Trellis'
$manufacturerKey = 'Software\TrellisItem251Test\Trellis'
$productName = 'TrellisItem251Test'

Add-Type @'
using System;
using System.Runtime.InteropServices;
public static class Item251JunctionHandle {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  private static extern IntPtr CreateFileW(string name, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr templ);
  [DllImport("kernel32.dll", SetLastError=true)]
  public static extern bool CloseHandle(IntPtr handle);
  // Open the junction itself (OPEN_REPARSE_POINT) with read/write sharing but
  // no FILE_SHARE_DELETE, which makes RemoveDirectoryW fail with access denied.
  public static IntPtr OpenNoDelete(string path) {
    return CreateFileW(path, 0x80000000, 3, IntPtr.Zero, 3, 0x02000000 | 0x00200000, IntPtr.Zero);
  }
}
'@

function Assert-True([bool]$condition, [string]$message) {
  if (-not $condition) { throw "ASSERT FAILED: $message" }
}

function Assert-False([bool]$condition, [string]$message) {
  if ($condition) { throw "ASSERT FAILED: $message" }
}

function Remove-TestRegistry {
  foreach ($key in @($uninstallKey, 'Software\TrellisItem251Test')) {
    $path = "HKCU:\$key"
    if (Test-Path $path) { Remove-Item -Path $path -Recurse -Force }
  }
  $native = Join-Path $env:WINDIR 'System32\reg.exe'
  & $native delete 'HKCU\Software\TrellisItem251Test' /f 2>$null | Out-Null
}

function Reset-Environment {
  Remove-TestRegistry
  $dirs = @($instDir, $desktopDir, $startMenuDir, $appDataRoot, $localAppDataRoot, $targetsRoot)
  if ($managedInheritedTemp) { $dirs += $inheritedTemp }
  foreach ($dir in $dirs) {
    $parent = Split-Path -Path $dir -Parent
    if (Test-Path -LiteralPath $dir) {
      # Remove junctions themselves first so removing a temp directory can never
      # walk into an external target.
      Get-ChildItem -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue |
        Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } |
        ForEach-Object { [void](cmd /c rmdir "$($_.FullName)" 2>$null) }
      Remove-Item -LiteralPath $dir -Recurse -Force
    }
  }
  $create = @($instDir, $desktopDir, $startMenuDir, $appDataRoot, $localAppDataRoot, $targetsRoot)
  if ($managedInheritedTemp) { $create += $inheritedTemp }
  New-Item -ItemType Directory -Force -Path $create | Out-Null
}

function Get-InheritedTempEntries {
  if (-not (Test-Path -LiteralPath $inheritedTemp)) { return '' }
  return (@(Get-ChildItem -LiteralPath $inheritedTemp -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -like '~nsu*' } |
    Select-Object -ExpandProperty Name | Sort-Object) -join "`n")
}

function New-TestJunction([string]$relativeLink, [string]$targetName, [bool]$withSentinel) {
  $link = Join-Path $appDataRoot $relativeLink
  $target = Join-Path $targetsRoot $targetName
  New-Item -ItemType Directory -Force -Path (Split-Path -Path $link -Parent), $target | Out-Null
  if ($withSentinel) {
    Set-Content -LiteralPath (Join-Path $target 'sentinel.txt') -Value "KEEP-$targetName" -NoNewline
  }
  $out = & cmd /c "mklink /J `"$link`" `"$target`" 2>&1"
  if ($LASTEXITCODE -ne 0) { throw "mklink failed for ${link}: $out" }
  return $link
}

function Get-JunctionCount([string]$rootDir) {
  if (-not (Test-Path -LiteralPath $rootDir)) { return 0 }
  return @(Get-ChildItem -LiteralPath $rootDir -Recurse -Force -ErrorAction SilentlyContinue |
    Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint }).Count
}

$hook = Get-Content -LiteralPath $hookSource -Raw -Encoding UTF8
$hook = $hook.Replace('$APPDATA\${BUNDLEID}', (Join-Path $root 'appdata\com.trellis-studio.app'))
$hook = $hook.Replace('$LOCALAPPDATA\${BUNDLEID}', (Join-Path $root 'localappdata\com.trellis-studio.app'))
$hookTestPath = Join-Path $root 'hook-test.nsh'
Set-Content -LiteralPath $hookTestPath -Value $hook -Encoding UTF8

$launcherExe = Join-Path $root 'uninstall-launcher.exe'
& $rustc --edition=2021 -O -C panic=abort -o $launcherExe $launcherSource
if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $launcherExe)) {
  throw 'Failed to compile the uninstall launcher'
}

$nsi = @'
Unicode true
!include LogicLib.nsh
!include FileFunc.nsh
!include x64.nsh
!macro CheckIfAppIsRunning _exe _product
!macroend

!define PRODUCTNAME "Trellis"
!define BUNDLEID "com.trellis-studio.app"
!define INSTALLMODE "currentUser"
!define ARCH "x64"
!define MAINBINARYNAME "trellis-studio"
!include "@HOOK@"

OutFile "@ROOT@\setup.exe"
InstallDir "@INST@"
RequestExecutionLevel user
Var PassiveMode
Var UpdateMode
Var DeleteAppDataCheckboxState

Section
  SetRegView 64
  SetOutPath "$INSTDIR"
  FileOpen $9 "$INSTDIR\trellis-studio.exe" w
  FileWrite $9 "main"
  FileClose $9
  FileOpen $9 "$INSTDIR\rg.exe" w
  FileWrite $9 "rg"
  FileClose $9
  File "/oname=uninstall-launcher.exe" "@LAUNCHER@"
  WriteUninstaller "$INSTDIR\uninstall.exe"
  CreateShortcut "@DESKTOP@\Trellis.lnk" "$INSTDIR\trellis-studio.exe"
  CreateShortcut "@STARTMENU@\Trellis.lnk" "$INSTDIR\trellis-studio.exe"
  WriteRegStr HKCU "@UNINSTKEY@" "DisplayName" "Trellis"
  WriteRegStr HKCU "@UNINSTKEY@" "UninstallString" "$\"$INSTDIR\uninstall.exe$\""
  WriteRegStr HKCU "@MANUKEY@" "" "$INSTDIR"
  !insertmacro NSIS_HOOK_POSTINSTALL
SectionEnd

Function un.onInit
  SetRegView 64
  ${GetOptions} $CMDLINE "/P" $PassiveMode
  ${IfNot} ${Errors}
    StrCpy $PassiveMode 1
  ${EndIf}
  ${GetOptions} $CMDLINE "/UPDATE" $UpdateMode
  ${IfNot} ${Errors}
    StrCpy $UpdateMode 1
  ${EndIf}
  ${GetOptions} $CMDLINE "/DELETEDATA" $DeleteAppDataCheckboxState
  ${IfNot} ${Errors}
    StrCpy $DeleteAppDataCheckboxState 1
  ${EndIf}
FunctionEnd

Section Uninstall
  SetRegView 64
  !insertmacro NSIS_HOOK_PREUNINSTALL
  !insertmacro CheckIfAppIsRunning "$INSTDIR\${MAINBINARYNAME}.exe" "${PRODUCTNAME}"
  Delete "$INSTDIR\${MAINBINARYNAME}.exe"
  Delete "$INSTDIR\rg.exe"
  Delete "$INSTDIR\uninstall.exe"
  RMDir "$INSTDIR"
  ${If} $UpdateMode <> 1
    Delete "@DESKTOP@\Trellis.lnk"
    Delete "@STARTMENU@\Trellis.lnk"
  ${EndIf}
  DeleteRegKey HKCU "@UNINSTKEY@"
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    DeleteRegKey HKCU "@MANUKEY@"
    RmDir /r "@APPDATA@"
    RmDir /r "@LOCALAPPDATA@"
  ${EndIf}
  !insertmacro NSIS_HOOK_POSTUNINSTALL
  SetAutoClose true
SectionEnd
'@
$nsi = $nsi.Replace('@HOOK@', $hookTestPath)
$nsi = $nsi.Replace('@ROOT@', $root)
$nsi = $nsi.Replace('@INST@', $instDir)
$nsi = $nsi.Replace('@LAUNCHER@', $launcherExe)
$nsi = $nsi.Replace('@DESKTOP@', $desktopDir)
$nsi = $nsi.Replace('@STARTMENU@', $startMenuDir)
$nsi = $nsi.Replace('@UNINSTKEY@', "Software\TrellisItem251Test\Uninstall\Trellis")
$nsi = $nsi.Replace('@MANUKEY@', "Software\TrellisItem251Test\Trellis")
$nsi = $nsi.Replace('@APPDATA@', $appDataRoot)
$nsi = $nsi.Replace('@LOCALAPPDATA@', $localAppDataRoot)
$nsiPath = Join-Path $root 'harness.nsi'
Set-Content -LiteralPath $nsiPath -Value $nsi -Encoding UTF8

& $makensis /V2 $nsiPath
if ($LASTEXITCODE -ne 0) { throw "makensis failed with exit code $LASTEXITCODE" }
$setupExe = Join-Path $root 'setup.exe'

function Invoke-Setup {
  $setup = Start-Process -FilePath $setupExe -ArgumentList '/S' -PassThru -Wait
  if ($setup.ExitCode -ne 0) { throw "setup failed with exit code $($setup.ExitCode)" }
  Assert-True (Test-Path -LiteralPath (Join-Path $instDir 'uninstall.exe')) 'launcher installs as uninstall.exe'
  Assert-True (Test-Path -LiteralPath (Join-Path $instDir 'uninstall-helper.exe')) 'real uninstaller is uninstall-helper.exe'
  Assert-False (Test-Path -LiteralPath (Join-Path $instDir 'uninstall-launcher.exe')) 'launcher staging name is renamed away'
}

function Invoke-Uninstaller([string]$arguments) {
  $beforeTempEntries = Get-InheritedTempEntries
  $oldTemp = $env:TEMP
  $oldTmp = $env:TMP
  $env:TEMP = $inheritedTemp
  $env:TMP = $inheritedTemp
  try {
    $proc = Start-Process -FilePath (Join-Path $instDir 'uninstall.exe') -ArgumentList $arguments -PassThru
  } finally {
    $env:TEMP = $oldTemp
    $env:TMP = $oldTmp
  }
  if ($proc.Id -and -not $proc.HasExited) {
    [void]$proc.WaitForExit(15000)
  }
  # The launcher exits immediately for normal uninstalls (like the stock NSIS
  # stub); the helper finishes asynchronously. Wait for the install folder and
  # the test uninstall key to be gone.
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Date) -lt $deadline) {
    $instGone = -not (Test-Path -LiteralPath $instDir)
    $keyGone = -not (Test-Path -LiteralPath "HKCU:\$uninstallKey")
    if ($instGone -and $keyGone) {
      $afterTempEntries = Get-InheritedTempEntries
      Assert-True ($beforeTempEntries -eq $afterTempEntries) 'launcher must not copy the uninstaller into inherited TEMP'
      return
    }
    Start-Sleep -Milliseconds 100
  }
  throw "uninstaller did not finish within 30s (instDir exists: $(Test-Path -LiteralPath $instDir), uninstall key exists: $(Test-Path -LiteralPath "HKCU:\$uninstallKey"))"
}

try {
  $scenarios = @()

  # Scenario 1: delete app data, nested junctions (including an empty target).
  Write-Host '=== Scenario 1: delete app data + nested junctions ==='
  Reset-Environment
  Invoke-Setup
  $links1 = @(
    (New-TestJunction 'antigravity-accounts\default\config' 'gemini-config' $true),
    (New-TestJunction 'antigravity-accounts\default\antigravity-acp\brain' 'gemini-brain' $true),
    (New-TestJunction 'claude-accounts\default\projects' 'claude-projects' $true),
    (New-TestJunction 'claude-accounts\default\skills' 'claude-skills-empty' $false),
    (New-TestJunction 'codex-accounts\default\sessions' 'codex-sessions' $true)
  )
  Set-Content -LiteralPath (Join-Path $localAppDataRoot 'cache.tmp') -Value 'cache'
  Assert-True ((Get-JunctionCount $appDataRoot) -eq 5) 'five junctions created'
  Invoke-Uninstaller '/S /DELETEDATA'
  Assert-False (Test-Path -LiteralPath $appDataRoot) 'AppData test folder deleted'
  Assert-False (Test-Path -LiteralPath $localAppDataRoot) 'LocalAppData test folder deleted'
  foreach ($target in @('gemini-config', 'gemini-brain', 'claude-projects', 'codex-sessions')) {
    Assert-True (Test-Path -LiteralPath (Join-Path $targetsRoot "$target\sentinel.txt")) "sentinel intact: $target"
  }
  Assert-True (Test-Path -LiteralPath (Join-Path $targetsRoot 'claude-skills-empty')) 'empty junction target directory still exists'
  Assert-False (Test-Path -LiteralPath $instDir) 'install folder deleted'
  Assert-False (Test-Path -LiteralPath (Join-Path $desktopDir 'Trellis.lnk')) 'desktop shortcut deleted'
  Assert-False (Test-Path -LiteralPath (Join-Path $startMenuDir 'Trellis.lnk')) 'start menu shortcut deleted'
  Assert-False (Test-Path -LiteralPath "HKCU:\$uninstallKey") 'uninstall registry key deleted'
  Assert-False (Test-Path -LiteralPath "HKCU:\$manufacturerKey") 'manufacturer registry key deleted'
  $scenarios += 'Scenario 1 PASS'

  # Scenario 2: keep app data.
  Write-Host '=== Scenario 2: do not delete app data ==='
  Reset-Environment
  Invoke-Setup
  $links2 = @(
    (New-TestJunction 'claude-accounts\default\projects' 'claude-projects' $true),
    (New-TestJunction 'codex-accounts\default\sessions' 'codex-sessions' $true)
  )
  Set-Content -LiteralPath (Join-Path $localAppDataRoot 'cache.tmp') -Value 'cache'
  Assert-True ((Get-JunctionCount $appDataRoot) -eq 2) 'two junctions created'
  Invoke-Uninstaller '/S'
  Assert-True (Test-Path -LiteralPath $appDataRoot) 'AppData test folder kept'
  Assert-True (Test-Path -LiteralPath $localAppDataRoot) 'LocalAppData test folder kept'
  Assert-True ((Get-JunctionCount $appDataRoot) -eq 2) 'junctions kept untouched'
  Assert-True (Test-Path -LiteralPath (Join-Path $targetsRoot 'claude-projects\sentinel.txt')) 'sentinel intact: claude-projects'
  Assert-True (Test-Path -LiteralPath (Join-Path $targetsRoot 'codex-sessions\sentinel.txt')) 'sentinel intact: codex-sessions'
  Assert-False (Test-Path -LiteralPath $instDir) 'install folder deleted'
  Assert-False (Test-Path -LiteralPath (Join-Path $desktopDir 'Trellis.lnk')) 'desktop shortcut deleted'
  Assert-False (Test-Path -LiteralPath (Join-Path $startMenuDir 'Trellis.lnk')) 'start menu shortcut deleted'
  Assert-False (Test-Path -LiteralPath "HKCU:\$uninstallKey") 'uninstall registry key deleted'
  $scenarios += 'Scenario 2 PASS'

  # Scenario 3: one junction cannot be unlinked.
  Write-Host '=== Scenario 3: junction unlink failure keeps app data only ==='
  Reset-Environment
  Invoke-Setup
  $links3 = @(
    (New-TestJunction 'claude-accounts\default\projects' 'claude-projects' $true),
    (New-TestJunction 'claude-accounts\default\skills' 'claude-skills' $true),
    (New-TestJunction 'codex-accounts\default\sessions' 'codex-sessions' $true)
  )
  Set-Content -LiteralPath (Join-Path $localAppDataRoot 'cache.tmp') -Value 'cache'
  Assert-True ((Get-JunctionCount $appDataRoot) -eq 3) 'three junctions created'
  $held = [Item251JunctionHandle]::OpenNoDelete($links3[0])
  if ($held -eq [IntPtr]::Zero -or $held -eq [IntPtr](-1)) { throw 'failed to hold junction handle' }
  try {
    Invoke-Uninstaller '/S /DELETEDATA'
  } finally {
    [void][Item251JunctionHandle]::CloseHandle($held)
  }
  Assert-True (Test-Path -LiteralPath $appDataRoot) 'AppData test folder kept when a link cannot be unlinked'
  Assert-True (Test-Path -LiteralPath $localAppDataRoot) 'LocalAppData test folder kept when a link cannot be unlinked'
  Assert-True (Test-Path -LiteralPath $links3[0]) 'locked junction remains'
  Assert-True (Test-Path -LiteralPath (Join-Path $targetsRoot 'claude-projects\sentinel.txt')) 'sentinel intact: claude-projects'
  Assert-True (Test-Path -LiteralPath (Join-Path $targetsRoot 'claude-skills\sentinel.txt')) 'sentinel intact: claude-skills'
  Assert-True (Test-Path -LiteralPath (Join-Path $targetsRoot 'codex-sessions\sentinel.txt')) 'sentinel intact: codex-sessions'
  Assert-False (Test-Path -LiteralPath $instDir) 'install folder deleted even with a leftover junction'
  Assert-False (Test-Path -LiteralPath (Join-Path $desktopDir 'Trellis.lnk')) 'desktop shortcut deleted even with a leftover junction'
  Assert-False (Test-Path -LiteralPath (Join-Path $startMenuDir 'Trellis.lnk')) 'start menu shortcut deleted even with a leftover junction'
  Assert-False (Test-Path -LiteralPath "HKCU:\$uninstallKey") 'uninstall registry key deleted even with a leftover junction'
  $scenarios += 'Scenario 3 PASS'

  $scenarios | ForEach-Object { Write-Host $_ }
  Write-Host 'ALL SCENARIOS PASSED'
} finally {
  Reset-Environment | Out-Null
  Remove-TestRegistry | Out-Null
  if (-not $KeepTemp) {
    # Remove junctions in the test root before the recursive delete.
    Get-ChildItem -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.Attributes -band [IO.FileAttributes]::ReparsePoint } |
      ForEach-Object { [void](cmd /c rmdir "$($_.FullName)" 2>$null) }
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
  }
}
