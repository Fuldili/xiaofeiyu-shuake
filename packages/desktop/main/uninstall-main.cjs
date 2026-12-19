'use strict';
/** 卸载辅助：主进程退出后由独立 PowerShell 删除程序本体、用户数据与桌面快捷方式。 */
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

function psQuote(value) {
  return "'" + String(value).replace(/'/g, "''") + "'";
}

function buildUninstallScript(opts) {
  const waitMs = Number(opts.waitMs) > 0 ? Math.floor(Number(opts.waitMs)) : 20000;
  const showPopup = opts.showPopup ? '$true' : '$false';
  const programIsDir = opts.programIsDir ? '1' : '0';
  return [
    "$ErrorActionPreference = 'SilentlyContinue'",
    '$logFile = ' + psQuote(opts.logFile),
    '$failed = @()',
    'function Log([string]$m) { try { Add-Content -LiteralPath $logFile -Value ((Get-Date).ToString("yyyy-MM-dd HH:mm:ss") + " " + $m) -Encoding UTF8 } catch {} }',
    'function RemoveTarget([string]$p, [string]$label) {',
    '  for ($i = 0; $i -lt 8; $i++) {',
    "    if (-not (Test-Path -LiteralPath $p)) { Log ($label + ' already gone'); return $true }",
    "    try { Remove-Item -LiteralPath $p -Recurse -Force -ErrorAction Stop; Log ($label + ' removed: ' + $p); return $true } catch { Start-Sleep -Milliseconds 400 }",
    '  }',
    "  Log ($label + ' FAILED: ' + $p); $script:failed += $label; return $false",
    '}',
    "Log 'uninstall helper started'",
    '$deadline = (Get-Date).AddMilliseconds(' + waitMs + ')',
    'while ((Get-Process -Id ' + Math.floor(Number(opts.pid)) + ' -ErrorAction SilentlyContinue) -and ((Get-Date) -lt $deadline)) { Start-Sleep -Milliseconds 200 }',
    'if (Get-Process -Id ' + Math.floor(Number(opts.pid)) + ' -ErrorAction SilentlyContinue) {',
    "  Log 'old process still running; abort'",
    "  if (" + showPopup + ") { try { $ws = New-Object -ComObject WScript.Shell; [void]$ws.Popup('卸载未完成：程序仍在运行，请稍后重试。', 0, '小肥鱼刷课', 48) } catch {} }",
    '  exit 1',
    '}',
    'Start-Sleep -Milliseconds 600',
    'if (' + psQuote(programIsDir) + " -eq '1') { [void](RemoveTarget " + psQuote(opts.programPath) + " 'program directory') } else { [void](RemoveTarget " + psQuote(opts.programPath) + " 'program file') }",
    '[void](RemoveTarget ' + psQuote(opts.dataDir) + " 'user data')",
    '$shortcut = ' + psQuote(opts.shortcutPath),
    'if (Test-Path -LiteralPath $shortcut) {',
    '  try {',
    '    $ws = New-Object -ComObject WScript.Shell',
    '    $sc = $ws.CreateShortcut($shortcut)',
    '    $leaf = [IO.Path]::GetFileName([string]$sc.TargetPath)',
    "    if ($leaf -ieq 'XiaoFeiYu.exe') { [void](RemoveTarget $shortcut 'desktop shortcut') } else { Log ('shortcut target mismatch: ' + $leaf) }",
    "  } catch { Log ('shortcut check failed: ' + $_.Exception.Message) }",
    '}',
    'if ($failed.Count -eq 0) {',
    "  Log 'DONE'",
    '  if (' + showPopup + ") { try { $ws = New-Object -ComObject WScript.Shell; [void]$ws.Popup('小肥鱼刷课已卸载完成。', 5, '小肥鱼刷课', 64) } catch {} }",
    '  exit 0',
    '}',
    "Log ('FAILED: ' + ($failed -join ','))",
    'if (' + showPopup + ") { try { $ws = New-Object -ComObject WScript.Shell; [void]$ws.Popup('部分文件未能删除，日志：' + $logFile, 0, '小肥鱼刷课', 48) } catch {} }",
    'exit 2',
  ].join('\r\n');
}

/** 按本机验证过的路径启动：同步小启动器 -> Start-Process 脱离 Electron 进程树。 */
function launchUninstallHelper(opts) {
  const helper = buildUninstallScript(opts);
  // 写到带 BOM 的临时 .ps1，避免超长 -EncodedCommand 在 Start-Process 参数里丢失/截断
  const helperPath = path.join(os.tmpdir(), 'xiaofeiyu-uninstall-' + process.pid + '-' + Date.now().toString(36) + '.ps1');
  fs.writeFileSync(helperPath, '\uFEFF' + helper, 'utf8');
  const argLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + helperPath.replace(/"/g, '') + '"';
  const starter = "Start-Process -FilePath 'powershell.exe' -ArgumentList '" + argLine.replace(/'/g, "''") + "' -WindowStyle Hidden";
  const starterEncoded = Buffer.from(starter, 'utf16le').toString('base64');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', starterEncoded], {
    windowsHide: true, timeout: 20000, stdio: 'ignore',
  });
}

module.exports = { buildUninstallScript, launchUninstallHelper };
