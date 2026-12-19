const test = require('node:test');
const assert = require('node:assert/strict');
const { buildUninstallScript } = require('../main/uninstall-main.cjs');

test('uninstall helper script embeds paths, pid and shortcut target guard', () => {
  const s = buildUninstallScript({
    pid: 4321,
    dataDir: "D:\\Profiles\\O'Brien\\AppData\\Roaming\\xiaofeiyu",
    programPath: 'C:\\Program Files\\XiaoFeiYu\\XiaoFeiYu.exe',
    programIsDir: false,
    shortcutPath: "D:\\Profiles\\O'Brien\\Desktop\\小肥鱼刷课.lnk",
    logFile: 'C:\\Temp\\xiaofeiyu-uninstall.log',
    showPopup: true,
    waitMs: 1234,
  });
  assert.match(s, /Get-Process -Id 4321/);
  assert.match(s, /AddMilliseconds\(1234\)/);
  assert.ok(s.includes("'D:\\Profiles\\O''Brien\\AppData\\Roaming\\xiaofeiyu'"));
  assert.ok(s.includes("'C:\\Program Files\\XiaoFeiYu\\XiaoFeiYu.exe'"));
  assert.ok(s.includes("'program file'"));
  assert.ok(s.includes("$leaf -ieq 'XiaoFeiYu.exe'"));
  assert.ok(s.includes("Log 'DONE'"));
  const dirScript = buildUninstallScript({ ...{ pid: 1, dataDir: 'D:\\d', programPath: 'D:\\p', shortcutPath: 'D:\\s.lnk', logFile: 'D:\\l.txt', showPopup: false }, programIsDir: true });
  assert.ok(dirScript.includes("if ('1' -eq '1')"));
  assert.ok(dirScript.includes("'program directory'"));
  assert.ok(s.includes("if ('0' -eq '1')"));
});
