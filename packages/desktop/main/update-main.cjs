'use strict';
/** 更新下载、校验与自替换（只在 Electron 主进程里跑）。 */
const { app, ipcMain, net } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { execFile, execFileSync } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const ALLOWED_HOSTS = ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'];
const MAX_DOWNLOAD = 600 * 1024 * 1024;

function isAllowedUpdateUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (u.protocol === 'https:' && ALLOWED_HOSTS.includes(u.hostname)) return true;
    // 本地夹具测试用，仅当显式设置环境变量且目标为回环地址时放行
    if (process.env.CP_UPDATE_ALLOW_LOCAL === '1' && u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) return true;
    return false;
  } catch { return false; }
}

function updateDir() {
  const dir = path.join(app.getPath('temp'), 'xiaofeiyu-update');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function sendProgress(getWindow, payload) {
  const w = getWindow();
  if (!w || w.isDestroyed()) return;
  try { w.webContents.send('cp:updateProgress', payload); } catch { /* ignore */ }
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}

function hasMzHeader(file) {
  const fd = fs.openSync(file, 'r');
  try {
    const b = Buffer.alloc(2);
    if (fs.readSync(fd, b, 0, 2, 0) < 2) return false;
    return b[0] === 0x4d && b[1] === 0x5a;
  } finally { fs.closeSync(fd); }
}

/** 交替换脚本必须彻底脱离 Electron 进程树：先起一个同步的小启动器，再用 Start-Process 拉起真正脚本。 */
function launchDetachedHelper(helper, helperArgs) {
  const quote = (s) => (/[\s"]/.test(String(s)) ? '"' + String(s).replace(/"/g, '\\"') + '"' : String(s));
  const argLine = helperArgs.map(quote).join(' ');
  const psLiteral = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const script = 'Start-Process -FilePath ' + psLiteral('powershell.exe') +
    ' -ArgumentList ' + psLiteral(argLine) + ' -WindowStyle Hidden';
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    windowsHide: true, timeout: 20000, stdio: 'ignore',
  });
}

function findLargestExe(dir) {
  let best = null;
  const stack = [dir];
  while (stack.length) {
    const d = stack.pop();
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) { stack.push(p); continue; }
      if (!e.isFile() || !/\.exe$/i.test(e.name) || /unins/i.test(e.name)) continue;
      let size = 0;
      try { size = fs.statSync(p).size; } catch { continue; }
      if (!best || size > best.size) best = { path: p, size };
    }
  }
  return best;
}

async function downloadUpdateAsset(asset, onProgress) {
  if (!asset || typeof asset.url !== 'string') throw new Error('缺少更新文件地址');
  if (!isAllowedUpdateUrl(asset.url)) throw new Error('更新地址不在受信任范围内');
  const sourceName = path.basename(String(asset.name || 'XiaoFeiYu-update.exe')).replace(/[^A-Za-z0-9._-]/g, '_');
  if (!/\.(exe|zip)$/i.test(sourceName)) throw new Error('只支持 exe 或 zip 更新包');
  const expectedSize = Number(asset.size) || 0;
  if (expectedSize > MAX_DOWNLOAD) throw new Error('更新包体积异常');
  const dir = updateDir();
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, sourceName);
  onProgress({ phase: 'downloading', received: 0, total: expectedSize, percent: expectedSize ? 0 : null });

  const res = await net.fetch(asset.url, { headers: { 'user-agent': 'XiaoFeiYu-updater' }, redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error('下载更新失败（HTTP ' + res.status + '）');
  const total = Number(res.headers.get('content-length')) || expectedSize || 0;
  if (total > MAX_DOWNLOAD) throw new Error('更新包体积异常');
  const reader = res.body.getReader();
  const ws = fs.createWriteStream(dest);
  let received = 0;
  let lastAt = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_DOWNLOAD) throw new Error('更新包超过大小上限');
      await new Promise((resolve, reject) => ws.write(Buffer.from(value), (err) => err ? reject(err) : resolve()));
      const now = Date.now();
      if (now - lastAt > 200) {
        lastAt = now;
        onProgress({ phase: 'downloading', received, total, percent: total ? Math.min(100, Math.round(received / total * 100)) : null });
      }
    }
    await new Promise((resolve, reject) => ws.end((err) => err ? reject(err) : resolve()));
  } catch (e) {
    try { ws.destroy(); } catch { /* ignore */ }
    throw e;
  }
  if (expectedSize && received !== expectedSize) throw new Error('更新包大小不一致（' + received + ' / ' + expectedSize + '）');

  onProgress({ phase: 'verifying', received, total, percent: 100 });
  const sha256 = await sha256File(dest);
  if (asset.digest) {
    const m = /^sha256:([0-9a-f]{64})$/i.exec(String(asset.digest).trim());
    if (!m) throw new Error('发布页的校验摘要格式无法识别');
    if (m[1].toLowerCase() !== sha256) throw new Error('SHA256 校验失败，下载内容可能不完整或被篡改');
  }

  let exePath = dest;
  if (/\.zip$/i.test(sourceName)) {
    onProgress({ phase: 'extracting', received, total, percent: 100 });
    const extractDir = path.join(dir, 'extract');
    fs.mkdirSync(extractDir, { recursive: true });
    const q = (s) => s.replace(/'/g, "''");
    await execFileAsync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Expand-Archive -LiteralPath '" + q(dest) + "' -DestinationPath '" + q(extractDir) + "' -Force"],
      { windowsHide: true, timeout: 180000, maxBuffer: 1024 * 1024 });
    const found = findLargestExe(extractDir);
    if (!found) throw new Error('压缩包中没找到可执行文件');
    exePath = path.join(dir, sourceName.replace(/\.zip$/i, '.exe'));
    fs.copyFileSync(found.path, exePath);
  }
  if (!hasMzHeader(exePath)) throw new Error('更新文件不是有效的 Windows 可执行文件');
  const stat = fs.statSync(exePath);
  return { ok: true, filePath: exePath, sourceName, size: stat.size, sha256 };
}

function installUpdate(payload, getWindow, hardQuit, mlog) {
  if (!app.isPackaged) throw new Error('开发模式不执行自替换；请直接运行新构建或使用打包版');
  const filePath = path.resolve(String(payload && payload.filePath || ''));
  const dir = updateDir() + path.sep;
  if (!filePath.startsWith(dir) || !/\.exe$/i.test(filePath)) throw new Error('更新文件路径不合法');
  if (!fs.existsSync(filePath)) throw new Error('更新文件不存在，请重新下载');
  if (!hasMzHeader(filePath)) throw new Error('更新文件已损坏');
  const portable = process.env.PORTABLE_EXECUTABLE_FILE;
  const target = portable || process.execPath;
  if (!target || !/\.exe$/i.test(target) || !fs.existsSync(target)) throw new Error('找不到当前程序所在文件');
  const targetDir = path.dirname(target);
  const testFile = path.join(targetDir, '.cp-update-write-test-' + process.pid);
  try { fs.writeFileSync(testFile, 'ok'); fs.rmSync(testFile, { force: true }); } catch {
    throw new Error('当前程序目录没有写入权限，请用管理员权限运行或手动下载到可写目录');
  }
  const helper = path.join(__dirname, 'update-install.ps1');
  if (!fs.existsSync(helper)) throw new Error('缺少更新替换脚本');
  const backup = target + '.bak';
  const logPath = path.join(dir, 'update.log');
  const parentPid = portable ? String(process.ppid || 0) : '0';
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper,
    '-OldPid', String(process.pid), '-ParentPid', parentPid, '-NewFile', filePath, '-Target', target, '-Backup', backup, '-LogPath', logPath];
  // 不能直接 spawn detached 后让 Electron 退出；这里由同步启动器走 Start-Process，脚本才能真正存活。
  launchDetachedHelper(helper, args);
  mlog('update install scheduled: target=' + target + ' backup=' + backup + ' log=' + logPath);
  try { const w = getWindow(); if (w && !w.isDestroyed()) w.webContents.send('cp:updateProgress', { phase: 'installing' }); } catch { /* ignore */ }
  setTimeout(() => { try { hardQuit('update install'); } catch (e) { mlog('hardQuit after update failed: ' + e); } }, 500);
  return { ok: true, restarting: true, target };
}

function registerUpdateHandlers({ getWindow, hardQuit, mlog }) {
  ipcMain.handle('cp:update.download', async (_e, asset) => {
    try {
      const result = await downloadUpdateAsset(asset, (p) => sendProgress(getWindow, p));
      sendProgress(getWindow, { phase: 'ready', percent: 100 });
      return result;
    } catch (e) {
      mlog('update download failed: ' + (e && e.message ? e.message : e));
      sendProgress(getWindow, { phase: 'error', error: String((e && e.message) || e) });
      return { ok: false, error: String((e && e.message) || e) };
    }
  });
  ipcMain.handle('cp:update.install', async (_e, payload) => {
    try { return installUpdate(payload, getWindow, hardQuit, mlog); }
    catch (e) { mlog('update install failed: ' + (e && e.message ? e.message : e)); return { ok: false, error: String((e && e.message) || e) }; }
  });
}

module.exports = { registerUpdateHandlers, _test: { isAllowedUpdateUrl, findLargestExe, hasMzHeader, launchDetachedHelper } };
