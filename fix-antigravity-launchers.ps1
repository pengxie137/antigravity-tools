# fix-antigravity-launchers.ps1 -- repoint every Antigravity shortcut through the proxy launcher.
#
# Why: the updater rewrites Start Menu shortcuts back to a bare Antigravity.exe.
# A bare launch loses two things that were measured on this machine:
#   1. HTTP_PROXY/HTTPS_PROXY/ALL_PROXY env -> language_server.exe (Go) ignores WinINET
#      and every *.googleapis.com call dies with "dial tcp ... i/o timeout".
#   2. --remote-debugging-port=0 -> AGYStudioDaemon treats the process as
#      "needs CDP takeover", sends WM_CLOSE, waits 8s, gives up => looks like a crash.
# start-antigravity.vbs injects both. This script is idempotent: safe to re-run any time.
#
# Usage:
#   pwsh -File fix-antigravity-launchers.ps1 -VbsPath 'C:\path\to\start-antigravity.vbs'
#   pwsh -File fix-antigravity-launchers.ps1 -VbsPath ... -ExtraRoots 'D:\Desktop'
#
#   -VbsPath     required (or set env AGY_LAUNCHER_VBS). The launcher that injects env + CDP.
#   -ExtraRoots  optional extra directories to scan for *.lnk (e.g. a relocated Desktop).
#   -ExePath     optional override for Antigravity.exe (default: %LOCALAPPDATA%\Programs\antigravity)
#   -DryRun      report what would change without writing.
#
# Exit: 0 = done (changed may be 0), 3 = launcher vbs missing, 4 = exe missing.

[CmdletBinding()]
param(
  [string]$VbsPath = $env:AGY_LAUNCHER_VBS,
  [string[]]$ExtraRoots = @(),
  [string]$ExePath,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'

if ([string]::IsNullOrWhiteSpace($VbsPath)) {
  Write-Output 'FAIL -VbsPath not given (or set env AGY_LAUNCHER_VBS)'
  exit 3
}
if ([string]::IsNullOrWhiteSpace($ExePath)) {
  $ExePath = Join-Path $env:LOCALAPPDATA 'Programs\antigravity\Antigravity.exe'
}
$newTarget = Join-Path $env:WINDIR 'System32\wscript.exe'
$newArgs = '//nologo //B "' + $VbsPath + '"'

if (-not (Test-Path -LiteralPath $VbsPath)) { Write-Output ('FAIL missing launcher: ' + $VbsPath); exit 3 }
if (-not (Test-Path -LiteralPath $ExePath)) { Write-Output ('FAIL missing exe: ' + $ExePath); exit 4 }

$roots = @(
  (Join-Path $env:USERPROFILE 'Desktop'),
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'),
  (Join-Path $env:APPDATA 'Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar'),
  (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs')
) + $ExtraRoots

$sh = New-Object -ComObject WScript.Shell
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$changed = 0
$ok = 0
$seen = @{}

foreach ($root in $roots) {
  if ([string]::IsNullOrWhiteSpace($root)) { continue }
  if (-not (Test-Path -LiteralPath $root)) { continue }
  $files = Get-ChildItem -LiteralPath $root -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue |
           Where-Object { $_.Name -like '*Antigravity*' }
  foreach ($f in $files) {
    if ($seen.ContainsKey($f.FullName)) { continue }
    $seen[$f.FullName] = $true
    $lnk = $sh.CreateShortcut($f.FullName)
    $argsNow = [string]$lnk.Arguments
    $targetNow = [string]$lnk.TargetPath
    # Match by resolved target, never by filename: "Antigravity Tools" is a different product.
    $isOurExe = $targetNow -like '*\Programs\antigravity\Antigravity.exe'
    $isOurVbs = ($targetNow -like '*\wscript.exe') -and ($argsNow -like '*start-antigravity.vbs*')
    if (-not ($isOurExe -or $isOurVbs)) {
      Write-Output ('SKIP  ' + $f.FullName + ' -> ' + $targetNow)
      continue
    }
    if ($isOurVbs) {
      $ok++
      Write-Output ('OK    ' + $f.FullName)
      continue
    }
    if ($DryRun) {
      Write-Output ('DRY   ' + $f.FullName)
      $changed++
      continue
    }
    Copy-Item -LiteralPath $f.FullName -Destination ($f.FullName + '.bak-' + $stamp) -Force
    $lnk.TargetPath = $newTarget
    $lnk.Arguments = $newArgs
    $lnk.WorkingDirectory = Split-Path -Path $ExePath -Parent
    $lnk.IconLocation = $ExePath + ',0'
    if ([string]::IsNullOrWhiteSpace([string]$lnk.Description)) {
      $lnk.Description = 'Antigravity (proxy-injected launcher)'
    }
    $lnk.Save()
    $changed++
    Write-Output ('FIX   ' + $f.FullName)
  }
}

Write-Output ('RESULT changed=' + $changed + ' ok=' + $ok + ' stamp=' + $stamp)
exit 0
