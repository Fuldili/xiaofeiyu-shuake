param(
  [Parameter(Mandatory=$true)][int]$OldPid,
  [int]$ParentPid = 0,
  [Parameter(Mandatory=$true)][string]$NewFile,
  [Parameter(Mandatory=$true)][string]$Target,
  [Parameter(Mandatory=$true)][string]$Backup,
  [Parameter(Mandatory=$true)][string]$LogPath
)
$ErrorActionPreference = 'Stop'
function Write-Log([string]$msg) {
  try { Add-Content -LiteralPath $LogPath -Encoding UTF8 -Value ((Get-Date).ToString('o') + ' ' + $msg) } catch { }
}
try {
  Write-Log ('start old=' + $OldPid + ' parent=' + $ParentPid + ' target=' + $Target)
  if ($ParentPid -gt 0) {
    $deadline = (Get-Date).AddSeconds(60)
    while ((Get-Process -Id $ParentPid -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
  }
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Process -Id $OldPid -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 250 }
  Start-Sleep -Milliseconds 800
  if (Test-Path -LiteralPath $Target) { Copy-Item -LiteralPath $Target -Destination $Backup -Force }
  $copied = $false
  for ($i = 0; $i -lt 80 -and -not $copied; $i++) {
    try { Copy-Item -LiteralPath $NewFile -Destination $Target -Force -ErrorAction Stop; $copied = $true }
    catch { Start-Sleep -Milliseconds 500 }
  }
  if (-not $copied) { throw 'target exe is still locked after 40s' }
  Write-Log 'files replaced; launching new version'
  $p = Start-Process -FilePath $Target -PassThru
  Start-Sleep -Seconds 8
  if ($p.HasExited -and $p.ExitCode -ne 0) { throw ('new version exited with code ' + $p.ExitCode) }
  Write-Log 'update installed'
  try { Remove-Item -LiteralPath $NewFile -Force -ErrorAction SilentlyContinue } catch { }
} catch {
  Write-Log ('update failed: ' + $_.Exception.Message)
  if (Test-Path -LiteralPath $Backup) {
    try {
      Copy-Item -LiteralPath $Backup -Destination $Target -Force -ErrorAction Stop
      Start-Process -FilePath $Target | Out-Null
      Write-Log 'rolled back and relaunched previous version'
    } catch {
      Write-Log ('rollback failed: ' + $_.Exception.Message)
    }
  }
}
