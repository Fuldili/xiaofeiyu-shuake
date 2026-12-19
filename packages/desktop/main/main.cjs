'use strict';
/**
 * Electron 主进程只做三件事：开窗、管 core 子进程、转发 IPC。
 * 任何平台逻辑都不许写在这里 —— 出问题时要能脱离 Electron 用 CLI 复现。
 */
const { app, BrowserWindow, BaseWindow, WebContentsView, ipcMain, shell, Notification, dialog, Tray, Menu, nativeImage, clipboard, powerSaveBlocker, net, session, screen } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { spawn, execFileSync } = require('node:child_process');
const readline = require('node:readline');
const { registerUpdateHandlers } = require('./update-main.cjs');
const { launchUninstallHelper } = require('./uninstall-main.cjs');

const DEV_URL = process.env.CP_DEV_URL || '';
const isDev = !!DEV_URL;

// 产品名英文（决定 exe / 安装目录），界面文案才是中文
app.setName('XiaoFeiYu');

// 数据目录：%APPDATA%\xiaofeiyu
// 老版本叫 course-pilot，首次启动直接改名搬过来，登录态和课表缓存都还在
const DATA_DIR = path.join(app.getPath('appData'), 'xiaofeiyu');
const LEGACY_DIR = path.join(app.getPath('appData'), 'course-pilot');
try {
  if (!fs.existsSync(DATA_DIR) && fs.existsSync(LEGACY_DIR)) {
    fs.renameSync(LEGACY_DIR, DATA_DIR);
  }
} catch { /* 搬不动就新建，最多重新登录一次 */ }
app.setPath('userData', DATA_DIR);
// Windows 上不设这个，Notification 不会显示
app.setAppUserModelId('com.xiaofeiyu.shuake');

// 一个 CDP 端口两用：既给自动化测试接管界面，也给 core 接管内置浏览器。
// 线上默认让 Chromium 自选空闲端口（写 userData/DevToolsActivePort），避免 9333 被其它软件占用；
// 自动化测试仍可用 CP_REMOTE_DEBUG=9333 固定端口。
const CDP_PORT_ENV = Number(process.env.CP_REMOTE_DEBUG || process.env.CP_CDP_PORT || 0);
let CDP_PORT = CDP_PORT_ENV > 0 ? CDP_PORT_ENV : 0;
const CDP_PORT_FILE = path.join(DATA_DIR, 'DevToolsActivePort');
if (!(CDP_PORT_ENV > 0)) { try { fs.unlinkSync(CDP_PORT_FILE); } catch { /* 首次启动没有这个文件 */ } }
app.commandLine.appendSwitch('remote-debugging-port', CDP_PORT > 0 ? String(CDP_PORT) : '0');

let win = null;
let core = null;
let tray = null;
let forceQuit = false;
let seq = 1;
const pending = new Map();

/* ---------------- 设置（存 userData/settings.json） ---------------- */

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const DEFAULT_SETTINGS = {
  closeAction: 'ask',     // ask | quit | tray
  logoAnimated: true,     // 侧边栏动图
  notifyOnDone: true,
  clearCacheOnStop: true,
  autoResumeAfterUse: true, // 检测到用户正在使用时自动等待重试；false = 只暂停，等用户点继续
  sidebarCollapsed: false,
  faceCapture: 'skip',
  rateMode: 2,       // 新装默认 2x（可在设置/课程页修改）
  nodeGapSec: 3,
  preventSleep: true,
  autoUpdate: true,
  conflictWarning: true,
  showDisclaimer: true,
  videoPane: true,
  cacheCleanDays: 7,     // 自动清理缓存间隔（天）；0 = 关闭
  lastCacheCleanAt: 0,   // 上次清理缓存的时间戳（毫秒）
};
let settings = { ...DEFAULT_SETTINGS };

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    settings = { ...DEFAULT_SETTINGS, ...raw };
    // 旧版本遗留的系统浏览器选项，全部丢掉（现在只有内置浏览器）
    delete settings.browserEngine;
    delete settings.browserProxy;
  } catch { /* 第一次跑没有文件 */ }
}

function saveSettings() {
  try {
    fs.mkdirSync(path.dirname(SETTINGS_FILE), { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), 'utf8');
  } catch (e) {
    console.error('[settings] 写入失败', e);
  }
}

/** 主进程自己的日志：GUI 应用没有控制台，出问题只能靠这个文件（也会被打进诊断包） */
function mlog(msg) {
  try {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(path.join(dir, 'main.log'), new Date().toISOString() + ' ' + msg + '\n', 'utf8');
  } catch { /* ignore */ }
}

/* ---------------- 缓存清理 ---------------- */

// 只清浏览器缓存类目录；logs、runtime、catalog、cookies、settings、theme 都不在清理范围。
const PARTITIONS_DIR = path.join(DATA_DIR, 'Partitions');
const ROOT_CACHE_DIRS = ['Cache', 'Code Cache'];
const TASK_SKIP_CACHE_FILE = path.join(DATA_DIR, 'runtime', 'task-skip-cache.json');
const TASK_SKIP_CACHE_TTL_MS = 7 * 24 * 3600 * 1000;
const activeTaskStates = new Map();
let cacheCleanRunning = false;

function dirBytesSync(dir) {
  let total = 0;
  try {
    const stack = [dir];
    while (stack.length) {
      const cur = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        const p = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.isFile()) { try { total += fs.statSync(p).size; } catch { /* ignore */ } }
      }
    }
  } catch { /* ignore */ }
  return total;
}

function cacheSizeBytes() {
  let total = dirBytesSync(PARTITIONS_DIR);
  for (const name of ROOT_CACHE_DIRS) total += dirBytesSync(path.join(DATA_DIR, name));
  return total;
}

function cacheBusyReason() {
  for (const [, st] of activeTaskStates) {
    if (st === 'running' || st === 'paused' || st === 'stopping') return '刷课任务进行中，稍后再清理缓存';
  }
  for (const [, entry] of hosts) {
    if (entry && (entry.mode === 'login' || entry.loginWin)) return '登录窗口打开中，稍后再清理缓存';
  }
  return null;
}

/** 只清理“任务点跳过缓存”里超过 7 天的过期项；仍有效的记录和运行时文件都不删除。 */
function pruneTaskSkipCache(now = Date.now()) {
  try {
    if (!fs.existsSync(TASK_SKIP_CACHE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(TASK_SKIP_CACHE_FILE, 'utf8'));
    const entries = Array.isArray(raw.entries) ? raw.entries : [];
    const kept = entries.filter(e => e && typeof e.key === 'string' && now - Number(e.savedAt || 0) < TASK_SKIP_CACHE_TTL_MS);
    if (kept.length === entries.length) return;
    const text = JSON.stringify({ version: 1, entries: kept }, null, 2);
    const tmp = TASK_SKIP_CACHE_FILE + '.prune.tmp';
    fs.mkdirSync(path.dirname(TASK_SKIP_CACHE_FILE), { recursive: true });
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, TASK_SKIP_CACHE_FILE);
  } catch { /* 缓存记录损坏时忽略，刷课时会自行重建 */ }
}

async function clearBrowserCaches() {
  const beforeBytes = cacheSizeBytes();
  const keys = new Set([...hosts.keys(), ...cookieWatchKeys]);
  try {
    for (const ent of fs.readdirSync(PARTITIONS_DIR, { withFileTypes: true })) {
      if (ent.isDirectory()) keys.add(ent.name);
    }
  } catch { /* 还没有分区目录 */ }
  const sessions = [session.defaultSession];
  for (const key of keys) {
    if (!key || /[\\/]/.test(key)) continue;
    try { sessions.push(session.fromPartition('persist:' + key)); } catch { /* ignore */ }
  }
  for (const ses of sessions) {
    // clearCache 清 HTTP/视频缓存；clearCodeCaches 清 V8 Code Cache；shadercache/cachestorage 与字典缓存都可重建
    try { await ses.clearCache(); } catch { /* ignore */ }
    try { await ses.clearCodeCaches({}); } catch { /* ignore */ }
    try { await ses.clearStorageData({ storages: ['shadercache', 'cachestorage'] }); } catch { /* ignore */ }
    try { await ses.clearSharedDictionaryCache(); } catch { /* ignore */ }
    try { await ses.clearHostResolverCache(); } catch { /* ignore */ }
  }
  const afterBytes = cacheSizeBytes();
  return { ok: true, freedBytes: Math.max(0, beforeBytes - afterBytes), beforeBytes, afterBytes };
}

async function runCacheClean(reason) {
  if (cacheCleanRunning) return { ok: false, busy: true, error: '缓存正在清理中' };
  const busy = cacheBusyReason();
  if (busy) return { ok: false, busy: true, error: busy };
  cacheCleanRunning = true;
  try {
    const r = await clearBrowserCaches();
    pruneTaskSkipCache();
    settings.lastCacheCleanAt = Date.now();
    saveSettings();
    mlog('cache clean (' + reason + ') freedBytes=' + r.freedBytes + ' before=' + r.beforeBytes + ' after=' + r.afterBytes);
    return r;
  } catch (e) {
    mlog('cache clean failed (' + reason + '): ' + e);
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    cacheCleanRunning = false;
  }
}

async function maybeAutoCleanCaches() {
  const days = Number(settings.cacheCleanDays) || 0;
  if (days <= 0 || cacheCleanRunning) return;
  const last = Number(settings.lastCacheCleanAt) || 0;
  if (last > 0 && Date.now() - last < days * 24 * 3600 * 1000) return;
  if (cacheBusyReason()) return;
  await runCacheClean('auto');
}

/* ---------------- core 子进程 ---------------- */

/** Chromium 使用临时端口时，等它把实际端口写入 userData/DevToolsActivePort 后再启动 core。 */
async function resolveActiveCdpPort() {
  if (CDP_PORT_ENV > 0) return CDP_PORT_ENV;
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    try {
      const first = fs.readFileSync(CDP_PORT_FILE, 'utf8').trim().split(/\r?\n/)[0];
      const port = Number(first);
      if (Number.isInteger(port) && port > 0) return port;
    } catch { /* Chromium 还没写完 */ }
    await new Promise(r => setTimeout(r, 100));
  }
  mlog('cdp port file not ready: ' + CDP_PORT_FILE);
  return 0;
}

function coreEntry() {
  // 两种布局都要能跑：
  //   打包后      <app>/main/main.cjs      → <app>/core/server.js
  //   仓库开发时  packages/desktop/main/…  → packages/core/dist/server.js
  const candidates = [
    path.join(__dirname, '..', 'core', 'server.js'),
    path.join(__dirname, '..', '..', 'core', 'dist', 'server.js'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  try {
    return require.resolve('@cp/core');
  } catch {
    /* 最后再试 workspace 链接 */
  }
  return candidates[0];
}

function startCore() {
  const entry = coreEntry();
  mlog('spawn core: ' + process.execPath + ' ' + entry);
  core = spawn(process.execPath, [entry], {
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      CP_DATA_DIR: app.getPath('userData'),
      CP_CDP_PORT: String(CDP_PORT),
      CP_APP_VERSION: app.getVersion(),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  core.on('error', (e) => { console.error('[core spawn]', e); mlog('core spawn error: ' + e); });
  core.on('exit', (code, signal) => {
    console.log('[core exit]', code, signal);
    mlog('core exit code=' + code + ' signal=' + signal);
    core = null;
    for (const [, p] of pending) p.reject(Object.assign(new Error('core 进程已退出'), { code: 'INTERNAL' }));
    pending.clear();
  });

  readline.createInterface({ input: core.stdout }).on('line', (line) => {
    const text = line.trim();
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (msg.type === 'host') {
      if (msg.action === 'clearPartition') {
        void (async () => {
          const requestId = msg.requestId;
          const reply = (obj) => { try { core && core.stdin.write(JSON.stringify({ type: 'hostResult', requestId, ...obj }) + '\n'); } catch { /* ignore */ } };
          try {
            const { session } = require('electron');
            const key = String(msg.platform) + '-' + String(msg.account || 'default');
            const ses = session.fromPartition('persist:' + key);
            if (msg.scope === 'cache') {
              await ses.clearCache();
            } else {
              await ses.clearStorageData();
              await ses.clearCache();
            }
            mlog('cleared partition ' + key + ' scope=' + (msg.scope || 'all'));
            reply({ ok: true, result: true });
          } catch (e) {
            mlog('clearPartition failed: ' + e);
            reply({ ok: false, error: String(e) });
          }
        })();
        return;
      }
      try {
        if (msg.action === 'ensure') ensureHostWindow(msg.platform, msg.account, msg.visible, msg.embedded);
        else if (msg.action === 'visible') setHostVisible(msg.platform, msg.account, msg.visible, msg.embedded);
        else if (msg.action === 'destroy') destroyHosts();
      } catch (e) { mlog('host action failed: ' + e); }
      return;
    }
    if (msg.type === 'event') {
      if (msg.event === 'task.state') {
        const st = msg.data && msg.data.state;
        if (msg.data && msg.data.platform) activeTaskStates.set(msg.data.platform, st);
        updateSleepBlocker(st === 'running' || st === 'paused' || st === 'stopping');
        if (st === 'done' && settings.notifyOnDone !== false) {
          try {
            if (Notification.isSupported()) {
              new Notification({ title: '小肥鱼刷课 · 完成', body: '选中的课程已处理完，点开看看结果。' }).show();
            }
          } catch { /* ignore */ }
        }
      }
      if (win && !win.isDestroyed()) win.webContents.send('cp:event', msg);
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(Object.assign(new Error(msg.error), { code: msg.code }));
  });

  readline.createInterface({ input: core.stderr }).on('line', (l) => {
    if (!l.trim()) return;
    console.log('[core] ' + l);
    mlog('[core] ' + l);
  });
}

function callCore(method, params) {
  return new Promise((resolve, reject) => {
    if (!core || !core.stdin.writable) {
      reject(Object.assign(new Error('core 进程没起来'), { code: 'INTERNAL' }));
      return;
    }
    const id = seq++;
    pending.set(id, { resolve, reject });
    core.stdin.write(JSON.stringify({ id, method, params: params || {} }) + '\n');
    // 拉课表可能要等登录，给足 10 分钟
    const timer = setTimeout(() => {
      if (!pending.has(id)) return;
      pending.delete(id);
      reject(Object.assign(new Error('core 响应超时'), { code: 'TIMEOUT' }));
    }, 10 * 60 * 1000);
    const wrap = pending.get(id);
    pending.set(id, {
      resolve: (v) => { clearTimeout(timer); wrap.resolve(v); },
      reject: (e) => { clearTimeout(timer); wrap.reject(e); },
    });
  });
}

/* ---------------- 窗口 ---------------- */

/** Windows 任务栏/固定图标：setIcon + setAppDetails 都设，并在首次显示后再套一次。 */
function applyTaskbarIdentity(w) {
  if (!w || w.isDestroyed()) return;
  try {
    const icoPath = app.isPackaged
      ? path.join(process.resourcesPath, 'build', 'icon.ico')
      : path.join(__dirname, '..', 'build', 'icon.ico');
    if (!fs.existsSync(icoPath)) { mlog('icon.ico missing at ' + icoPath); return; }
    w.setIcon(nativeImage.createFromPath(icoPath));
    mlog('setIcon ok: ' + icoPath);
    // 开发态 process.execPath 是 electron.exe，调用 setAppDetails 可能让 Windows 记住
    // 一个指向 electron.exe 的「Electron」快捷方式，任务栏就会继续显示 Electron 默认图标。
    // 只在打包版绑定 AppID/relaunchCommand。
    if (!app.isPackaged) return;
    w.setAppDetails({
      appId: 'com.xiaofeiyu.shuake',
      appIconPath: icoPath,
      appIconIndex: 0,
      relaunchCommand: process.env.PORTABLE_EXECUTABLE_FILE || process.execPath,
      relaunchDisplayName: '小肥鱼刷课',
    });
    mlog('setAppDetails ok: ' + icoPath);
  } catch (e) { mlog('applyTaskbarIdentity failed: ' + e); }
}

function createWindow() {
  win = new BrowserWindow({
    width: 1200,
    height: 780,
    minWidth: 960,
    minHeight: 620,
    backgroundColor: '#101317',
    // 不设的话任务栏会显示 Electron 默认图标
    icon: (() => {
      const p = windowIconPath();
      mlog('window icon: ' + (p || 'NOT FOUND'));
      return p;
    })(),
    title: '小肥鱼刷课',
    autoHideMenuBar: true,
    show: false,
    // 标题栏和内容一体化：保留系统的 最小化/最大化/关闭，但颜色跟内部一致
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0f1720',
      symbolColor: '#c8d4e0',
      height: 44,
    },
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  });

  win.once('ready-to-show', () => {
    win.show();
    // 首次显示后任务栏按钮才真正创建；此时再绑一次 AUMID/图标，解决部分机器显示 Electron 默认图标的问题
    applyTaskbarIdentity(win);
  });

  if (isDev) {
    win.loadURL(DEV_URL);
    win.webContents.openDevTools({ mode: 'detach' });
  } else {
    win.loadFile(path.join(__dirname, '..', 'renderer', 'dist', 'index.html'));
  }

  // 外链一律丢系统浏览器
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('close', (e) => {
    if (forceQuit) return;
    const action = settings.closeAction;
    if (action === 'quit') {
      // 以前直接 app.quit()：在 close 回调里调用会被吞，进程留在托盘里
      hardQuit('closeAction=quit');
      return;
    }
    if (action === 'tray') {
      e.preventDefault();
      loginUiSuppressed = true;
      cancelAndHideLogins();
      ensureTray();
      win.hide();
      return;
    }
    e.preventDefault();
    // 不用原生对话框：在 close 事件里弹模态框，Windows 上返回值不可靠（-1），
    // 上一版甚至会把界面卡住、连托盘都不建。改成问渲染进程要答案。
    // 窗口隐藏/最小化时从任务栏关闭：先恢复并聚焦，再在窗口里弹关闭方式选择框。
    if (!win.isVisible() || win.isMinimized()) {
      try {
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      } catch { /* ignore */ }
      mlog('close requested while hidden/minimized; restoring window for close dialog');
    }
    mlog('close requested, action=' + action);
    askCloseViaRenderer();
  });

  win.on('closed', () => { win = null; });
  // 嵌入式宿主视图是主窗口的子视图：主窗口隐藏/最小化时它们会一起隐藏，不再需要单独 show/hide。

  // Windows 任务栏对运行时的 PNG 支持不稳，显式设置 ICO + AUMID
  applyTaskbarIdentity(win);
}

/** 真正退出：延迟到当前事件循环之后，并用 app.exit 兜底（在 close 回调里直接 quit 会被吞） */
/** 退出前把各个 partition 的 Cookie 刷到磁盘，否则下次启动要重新登录 */
async function flushSessions() {
  try {
    const { session } = require('electron');
    const keys = Array.from(new Set([...hosts.keys(), ...cookieWatchKeys]));
    try { await session.defaultSession.flushStorageData(); } catch { /* ignore */ }
    for (const key of keys) {
      try {
        // 先把 session cookie 改成持久 cookie，再刷盘；否则学习通登录态过不了下次启动。
        await persistSessionCookiesForKey(key);
        const ses = session.fromPartition('persist:' + key);
        await ses.flushStorageData();
        try { await ses.cookies.flushStore(); } catch { /* ignore */ }
      } catch { /* ignore */ }
    }
    mlog('flushed sessions: ' + keys.join(','));
  } catch (e) { mlog('flushSessions failed: ' + e); }
}

function hardQuit(reason) {
  forceQuit = true;
  mlog('hardQuit: ' + reason);
  // 先藏窗口 + 刷盘，再退出；顺序反了会导致内置浏览器的登录态丢在内存里
  void (async () => {
    try { if (tray) { tray.destroy(); tray = null; } } catch { /* ignore */ }
    try { if (win && !win.isDestroyed()) win.hide(); } catch { /* ignore */ }
    await flushSessions();
    try { destroyHosts(); } catch { /* ignore */ }
    try { if (win && !win.isDestroyed()) win.destroy(); } catch { /* ignore */ }
    try { if (core) { core.kill(); core = null; } } catch { /* ignore */ }
    setTimeout(() => {
      try { app.exit(0); } catch (e) { mlog('app.exit failed: ' + e); }
      setTimeout(() => { try { process.exit(0); } catch { /* ignore */ } }, 800);
    }, 150);
  })();
}

let closeAskTimer = null;

/** 让渲染进程弹自己的对话框，15 秒没回应按退出处理，避免卡死关不掉 */
function askCloseViaRenderer() {
  if (!win || win.isDestroyed()) { hardQuit('no window for close ask'); return; }
  // 在途登录请求可能稍后才发 ensure/visible；先抑制登录窗，避免它盖住关闭确认框。
  loginUiSuppressed = true;
  cancelAndHideLogins();
  // 关闭确认框属于渲染层 DOM；先把内嵌视图藏起来，避免视频片盖住弹窗。
  setHostsSuppressedForModal(true);
  try { win.webContents.send('cp:closeAsk', {}); } catch { /* ignore */ }
  if (closeAskTimer) clearTimeout(closeAskTimer);
  closeAskTimer = setTimeout(() => hardQuit('close ask timeout'), 15000);
}

ipcMain.handle('cp:closeAnswer', (_e, choice) => {
  if (closeAskTimer) { clearTimeout(closeAskTimer); closeAskTimer = null; }
  mlog('close answer: ' + choice);
  if (choice === 'cancel') loginUiSuppressed = false;
  if (choice === 'quit') { hardQuit('renderer=quit'); return true; }
  if (choice === 'tray') { ensureTray(); if (win && !win.isDestroyed()) win.hide(); return true; }
  return false;
});

/** 关窗三选一：退出 / 隐藏到托盘 / 取消。任务在跑时换成「继续后台运行」 */
async function askBeforeClose() {
  if (!win) return;
  let running = false;
  let detailText = '';
  try {
    const st = await callCore('task.state', {});
    if (st && st.state === 'running') {
      running = true;
      const p = st.progress;
      detailText = p ? (p.courseName || '') + ' · ' + p.done + '/' + p.total : '任务运行中';
    }
  } catch { /* core 没起来就按空闲处理 */ }

  const buttons = running
    ? ['继续后台运行', '中断并退出', '取消']
    : ['退出程序', '隐藏到托盘', '取消'];

  const res = dialog.showMessageBoxSync(win, {
    type: 'question',
    buttons,
    defaultId: 0,
    cancelId: 2,
    title: '小肥鱼刷课',
    message: running ? '当前有任务正在运行' : '要退出还是隐藏到托盘？',
    detail: running
      ? detailText + '\n退出会中断任务（已完成的不会丢，下次可以接着刷）。'
      : '隐藏到托盘后程序继续在后台运行，点托盘图标可以再打开。',
    checkboxLabel: '记住我的选择（可在设置里改）',
    checkboxChecked: false,
  });

  mlog('close dialog response=' + res.response + ' checkbox=' + res.checkboxChecked);
  if (res.response < 0) {
    // 对话框异常（窗口正在关闭等情况）：什么都不做，别悄悄缩到托盘
    mlog('close dialog returned <0, ignore');
    return;
  }
  if (res.checkboxChecked) {
    const picked = res.response === 2 ? null : (running ? (res.response === 0 ? 'tray' : 'quit') : (res.response === 0 ? 'quit' : 'tray'));
    if (picked) {
      settings.closeAction = picked;
      saveSettings();
    }
  }

  if (res.response === 2) return; // 取消

  if (running) {
    if (res.response === 0) { ensureTray(); win.hide(); return; }
    try { await callCore('task.stop', {}); } catch { /* ignore */ }
    hardQuit('dialog=中断并退出');
    return;
  }

  if (res.response === 0) { hardQuit('dialog=退出程序'); return; }
  if (res.response === 1) { ensureTray(); win.hide(); return; }
  // 其它编号（取消/关闭对话框）什么都不做
}

/* ---------------- IPC ---------------- */

ipcMain.handle('cp:call', async (_e, method, params) => {
  try {
    return { ok: true, result: await callCore(method, params) };
  } catch (e) {
    return { ok: false, error: e.message, code: e.code || 'INTERNAL' };
  }
});

ipcMain.handle('cp:notify', (_e, { title, body }) => {
  if (!Notification.isSupported()) return false;
  new Notification({ title: String(title || '小肥鱼刷课'), body: String(body || '') }).show();
  return true;
});

ipcMain.handle('cp:openExternal', (_e, url) => shell.openExternal(String(url)));

registerUpdateHandlers({ getWindow: () => win, hardQuit, mlog });

// 渲染层告诉主进程当前页面是不是某个平台的刷课台；人工验证时用它决定“内嵌全屏”还是弹 BaseWindow。
ipcMain.on('cp:activePlatform', (_e, platform) => {
  uiActivePlatform = (platform === 'chaoxing' || platform === 'yuketang') ? platform : null;
});
// 渲染层弹出任意模态框时通知主进程暂时收起内嵌视图，避免原生 WebContentsView 盖在弹窗上。
ipcMain.on('cp:setHostsSuppressed', (_e, suppressed) => setHostsSuppressedForModal(suppressed));

/* ---------------- 内置浏览器宿主视图 ----------------
 * 每个 platform-account 是一个 WebContentsView，不再是一个独立 BrowserWindow。
 * 登录/人工验证时把它临时挂到一个 1000×720 的 BaseWindow；刷课时挂进主窗口的
 * contentView，并贴到渲染层给出的“视频片”矩形。这样视频片是真正内嵌在刷课台里，
 * 不会出现独立窗口拖动/DPI 偏移、只露浏览器左上角、切平台后窗口滞留的问题。
 */

const hosts = new Map(); // key -> { view, loginWin, mode: 'hidden'|'login'|'embed', attached: 'main'|'login'|null }
let uiActivePlatform = null;
let hostsSuppressedForModal = false;
let loginUiSuppressed = false; // 关闭确认框/托盘隐藏期间，禁止在途登录请求重新弹出登录窗
const cookieWatchKeys = new Set();
const cookieSaveTimers = new Map();
const COOKIE_SESSION_EXTEND_SEC = 30 * 24 * 60 * 60;

/** 渲染层有模态弹窗（关闭确认、账号、完成提示等）时，先把内嵌浏览器视图藏起来，
 *  否则原生子视图会盖在弹窗上面；弹窗从 DOM 移除后由渲染层通知恢复。 */
function setHostsSuppressedForModal(suppressed) {
  hostsSuppressedForModal = !!suppressed;
  if (!hostsSuppressedForModal) return;
  for (const [, entry] of hosts) {
    if (!entry || !entry.view) continue;
    if (entry.mode === 'embed' && entry.attached === 'main') {
      try { entry.view.setVisible(false); } catch { /* ignore */ }
    }
  }
}

function cookieUrlFor(cookie) {
  const host = String(cookie.domain || '').replace(/^\./, '');
  const p = cookie.path || '/';
  return (cookie.secure ? 'https://' : 'http://') + host + p;
}

/** 学习通的关键登录 Cookie 是 session cookie，Chromium 重启后不会保留；
 *  退出/登录变化时把 session cookie 改存为 30 天持久 Cookie，保证下次打开仍登录。
 *  不记录 cookie 值，只记录数量和分区名。 */
async function persistSessionCookiesForKey(key) {
  try {
    const ses = session.fromPartition('persist:' + key);
    const all = await ses.cookies.get({});
    const sessionCookies = all.filter(c => c && c.session && c.name && c.domain);
    if (!sessionCookies.length) return 0;
    let ok = 0;
    for (const c of sessionCookies) {
      try {
        const details = {
          url: cookieUrlFor(c),
          name: c.name,
          value: c.value || '',
          path: c.path || '/',
          secure: !!c.secure,
          httpOnly: !!c.httpOnly,
          sameSite: c.sameSite || 'unspecified',
          expirationDate: Math.floor(Date.now() / 1000) + COOKIE_SESSION_EXTEND_SEC,
        };
        if (!c.hostOnly) details.domain = c.domain;
        await ses.cookies.set(details);
        ok++;
      } catch (e) { mlog('persist cookie failed ' + key + ' ' + c.name + ': ' + String(e).slice(0, 120)); }
    }
    if (ok > 0) {
      try { await ses.cookies.flushStore(); } catch { /* ignore */ }
      mlog('persisted session cookies: ' + key + ' (' + ok + ')');
    }
    return ok;
  } catch (e) {
    mlog('persistSessionCookies failed ' + key + ': ' + e);
    return 0;
  }
}

function watchSessionCookies(key) {
  if (cookieWatchKeys.has(key)) return;
  cookieWatchKeys.add(key);
  try {
    const ses = session.fromPartition('persist:' + key);
    ses.cookies.on('changed', (_event, cookie, _cause, removed) => {
      if (removed || !cookie || !cookie.session) return;
      const old = cookieSaveTimers.get(key);
      if (old) clearTimeout(old);
      cookieSaveTimers.set(key, setTimeout(() => {
        cookieSaveTimers.delete(key);
        void persistSessionCookiesForKey(key);
      }, 1200));
    });
  } catch (e) { mlog('watchSessionCookies failed ' + key + ': ' + e); }
}

/** 只有主窗口可见、没最小化，且当前刷课台就是该平台时，人工验证才留在刷课台里全屏显示 */
function canEmbedHuman(platform) {
  return !!platform && uiActivePlatform === platform
    && win && !win.isDestroyed() && win.isVisible() && !win.isMinimized();
}
// 内嵌视频片按桌面逻辑视口缩放：站点按 1280 CSS 像素宽排版，再整体缩到视频片尺寸，
// 避免小程序式重排导致只看到页面左上角。
const HOST_LOGICAL_WIDTH = 1280;

function applyHostZoom(entry, zoom) {
  if (!entry || !entry.view || !entry.view.webContents) return;
  try {
    const z = Math.max(0.1, Math.min(3, zoom));
    if (Math.abs(entry.view.webContents.getZoomFactor() - z) > 0.001) entry.view.webContents.setZoomFactor(z);
  } catch { /* ignore */ }
}

function embedZoomFor(entry) {
  try { return Math.max(0.1, entry.view.getBounds().width / HOST_LOGICAL_WIDTH); } catch { return 1; }
}

function hostKey(platform, account) {
  return String(platform) + '-' + String(account || 'default');
}

/** 宿主占位页：深色底 + 提示，避免出现纯白闪烁 */
function hostBootUrl(key) {
  const html = '<!doctype html><html><head><meta charset="utf-8"><title>小肥鱼 · ' + key + '</title></head>' +
    '<body style="margin:0;height:100vh;display:flex;align-items:center;justify-content:center;background:#101720;color:#9aa9bd;font:14px Segoe UI,sans-serif">正在准备内置浏览器…</body></html>';
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

function detachHostView(entry) {
  const view = entry.view;
  if (!view) return;
  try {
    if (entry.attached === 'main' && win && !win.isDestroyed()) win.contentView.removeChildView(view);
    else if (entry.attached === 'login' && entry.loginWin && !entry.loginWin.isDestroyed()) entry.loginWin.contentView.removeChildView(view);
  } catch (e) { mlog('detach host view failed: ' + e); }
  entry.attached = null;
}

function destroyLoginWindow(entry) {
  const lw = entry.loginWin;
  entry.loginWin = null;
  if (entry.attached === 'login') {
    try { if (lw && !lw.isDestroyed()) lw.contentView.removeChildView(entry.view); } catch { /* ignore */ }
    entry.attached = null;
  }
  if (lw && !lw.isDestroyed()) {
    try { lw.destroy(); } catch { /* ignore */ }
  }
}

/** 把宿主视图挂到主窗口 contentView；bringToFront 时提到最上层。不改变可见性。 */
function ensureHostInMain(entry, bringToFront) {
  if (!win || win.isDestroyed() || !entry.view) return false;
  if (entry.attached === 'login' || entry.loginWin) destroyLoginWindow(entry);
  if (entry.attached !== 'main') {
    detachHostView(entry);
    win.contentView.addChildView(entry.view); // 已在父视图时会自动提到最上层
    entry.attached = 'main';
  } else if (bringToFront) {
    try { win.contentView.addChildView(entry.view); } catch { /* ignore */ }
  }
  return true;
}

function attachHostToMain(entry, visible, bringToFront) {
  if (!ensureHostInMain(entry, !!bringToFront)) return false;
  try { entry.view.setVisible(!!visible); } catch { /* ignore */ }
  return true;
}

function createHostEntry(key, platform, account) {
  const view = new WebContentsView({
    webPreferences: {
      partition: 'persist:' + key,
      preload: path.join(__dirname, 'host-preload.cjs'),
      additionalArguments: ['--cp-host-key=' + key],
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  watchSessionCookies(key);
  try { view.setBackgroundColor('#101720'); } catch { /* ignore */ }
  try { view.setBorderRadius(10); } catch { /* ignore */ }
  try { view.webContents.setUserAgent(CHROME_UA); } catch { /* ignore */ }
  // 站点 window.open 出的第二窗口一律不另开，改成在当前宿主页里打开
  try {
    view.webContents.setWindowOpenHandler(({ url }) => {
      mlog('host popup ' + key + ': ' + url);
      if (/^https?:/i.test(url)) {
        try { view.webContents.loadURL(url).catch(() => { }); } catch { /* ignore */ }
      }
      return { action: 'deny' };
    });
  } catch { /* ignore */ }
  const entry = { view, loginWin: null, mode: 'hidden', attached: null, platform, account };
  try {
    view.webContents.on('did-navigate', () => {
      if (entry.mode === 'embed') applyHostZoom(entry, embedZoomFor(entry));
      else if (entry.mode === 'login') applyHostZoom(entry, 1);
    });
  } catch { /* ignore */ }
  view.webContents.loadURL(hostBootUrl(key)).catch(() => { });
  attachHostToMain(entry, false);
  return entry;
}

/** 通知 core 取消这个账号的登录等待；用户手动关掉登录窗时走这里。 */
function cancelLoginForEntry(entry) {
  try { void callCore('session.cancelLogin', { platform: entry.platform, account: entry.account }).catch(() => { /* core 已退出 */ }); } catch { /* ignore */ }
}

/** 按当前显示器工作区选一个完整的登录窗内容尺寸，避免小屏幕下窗口超出屏幕。 */
function loginContentSize() {
  try {
    const wa = screen.getPrimaryDisplay().workArea;
    return {
      width: Math.min(1000, Math.max(720, wa.width - 40)),
      height: Math.min(720, Math.max(520, wa.height - 64)),
    };
  } catch { return { width: 1000, height: 720 }; }
}

/** 登录窗在工作区居中并夹紧，保证标题栏关闭按钮一定在屏幕内。 */
function centerLoginWindow(lw) {
  try {
    const wa = screen.getDisplayMatching(win && !win.isDestroyed() ? win.getBounds() : lw.getBounds()).workArea;
    const b = lw.getBounds();
    const x = Math.max(wa.x, Math.min(wa.x + wa.width - b.width, Math.round(wa.x + (wa.width - b.width) / 2)));
    const y = Math.max(wa.y, Math.min(wa.y + wa.height - b.height, Math.round(wa.y + (wa.height - b.height) / 2)));
    lw.setPosition(x, y);
  } catch { /* ignore */ }
}

function showHostLogin(entry) {
  if (loginUiSuppressed) {
    try { attachHostToMain(entry, false); } catch { /* ignore */ }
    return;
  }
  if (!entry.loginWin || entry.loginWin.isDestroyed()) {
    const size = loginContentSize();
    const lw = new BaseWindow({
      width: size.width,
      height: size.height,
      useContentSize: true,
      show: false,
      // 用系统标题栏：右上角有关闭按钮，用户随时可以取消登录，不会再出现关不掉的登录框
      frame: true,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      movable: true,
      skipTaskbar: true,
      focusable: true,
      backgroundColor: '#101720',
      icon: windowIconPath(),
      title: (entry.platform === 'yuketang' ? '雨课堂' : '学习通') + ' · 登录',
      parent: win && !win.isDestroyed() ? win : undefined,
    });
    entry.loginWin = lw;
    entry.loginSize = { width: size.width, height: size.height };
    try { lw.setSkipTaskbar(true); } catch { /* ignore */ }
    lw.on('close', (e) => {
      if (entry.loginWin !== lw) return;
      // 先阻止销毁，把宿主视图摘回主窗口隐藏区，再真正销毁这个登录窗
      try { e.preventDefault(); } catch { /* ignore */ }
      entry.loginWin = null;
      if (entry.attached === 'login') {
        try { lw.contentView.removeChildView(entry.view); } catch { /* ignore */ }
        entry.attached = null;
      }
      if (entry.mode === 'login') entry.mode = 'hidden';
      try { attachHostToMain(entry, false); } catch { /* ignore */ }
      cancelLoginForEntry(entry);
      setImmediate(() => { try { if (!lw.isDestroyed()) lw.destroy(); } catch { /* ignore */ } });
    });
    lw.on('closed', () => {
      if (entry.loginWin !== lw) return;
      entry.loginWin = null;
      if (entry.attached === 'login') entry.attached = null;
      if (entry.mode === 'login') entry.mode = 'hidden';
      try { if (entry.view && !entry.view.webContents.isDestroyed()) attachHostToMain(entry, false); } catch { /* ignore */ }
    });
  }
  if (entry.attached !== 'login') {
    detachHostView(entry);
    entry.loginWin.contentView.addChildView(entry.view);
    entry.attached = 'login';
  }
  entry.mode = 'login';
  applyHostZoom(entry, 1);
  try { entry.view.setVisible(true); } catch { /* ignore */ }
  if (entry.loginSize) {
    try { entry.view.setBounds({ x: 0, y: 0, width: entry.loginSize.width, height: entry.loginSize.height }); } catch { /* ignore */ }
  }
  if (!entry.loginWin.isVisible()) centerLoginWindow(entry.loginWin);
  try { entry.loginWin.show(); entry.loginWin.focus(); } catch { /* ignore */ }
}

/** 按 platform-account 建/取宿主视图；visible=true 表示要切到可交互的登录/人工验证窗口 */
function showEmbeddedHuman(entry) {
  entry.mode = 'embed';
  try { attachHostToMain(entry, true, true); } catch { /* ignore */ }
  try { win.focus(); } catch { /* ignore */ }
}

function ensureHostWindow(platform, account, visible, embedded) {
  const key = hostKey(platform, account);
  let entry = hosts.get(key);
  if (!entry) {
    entry = createHostEntry(key, String(platform), String(account || 'default'));
    hosts.set(key, entry);
    mlog('host view created: ' + key + ' visible=' + !!visible);
  }
  if (visible && !loginUiSuppressed) {
    if (embedded && canEmbedHuman(platform)) showEmbeddedHuman(entry);
    else showHostLogin(entry);
  }
  // visible=false 只保证视图存在；正在登录的窗口不会被后台 acquire 抢走
  return entry.view;
}

function setHostVisible(platform, account, visible, embedded) {
  const key = hostKey(platform, account);
  const entry = hosts.get(key);
  if (!entry) return false;
  if (visible) {
    if (loginUiSuppressed) return false;
    if (embedded && canEmbedHuman(platform)) showEmbeddedHuman(entry);
    else showHostLogin(entry);
    return true;
  }
  entry.mode = 'hidden';
  applyHostZoom(entry, 1);
  destroyLoginWindow(entry);
  attachHostToMain(entry, false);
  return true;
}

/** 关闭/托盘隐藏/关闭确认框出现前：藏掉并取消所有登录窗，别让子窗口盖住主窗口弹窗。 */
function cancelAndHideLogins() {
  for (const [, entry] of hosts) {
    if (!entry || (entry.mode !== 'login' && !entry.loginWin)) continue;
    entry.mode = 'hidden';
    try { destroyLoginWindow(entry); } catch { /* ignore */ }
    try { attachHostToMain(entry, false); } catch { /* ignore */ }
  }
  try { void callCore('session.cancelLogin', {}).catch(() => { /* core 未就绪 */ }); } catch { /* ignore */ }
}

function destroyHosts() {
  for (const entry of hosts.values()) {
    try { destroyLoginWindow(entry); } catch { /* ignore */ }
    try { detachHostView(entry); } catch { /* ignore */ }
    try {
      const wc = entry.view && entry.view.webContents;
      if (wc && !wc.isDestroyed()) wc.close();
    } catch { /* ignore */ }
  }
  hosts.clear();
}

/* ---------------- 托盘 ---------------- */

function trayIconPath() {
  const devPath = path.join(__dirname, '..', 'build', 'tray.png');
  if (fs.existsSync(devPath)) return devPath;
  return path.join(process.resourcesPath || '', 'build', 'tray.png');
}

/** 打包后资源和源码不在一起，和托盘图标用同一套查找逻辑 */
function windowIconPath() {
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'build', 'icon.png'), path.join(process.resourcesPath, 'build', 'icon.ico')]
    : [path.join(__dirname, '..', 'build', 'icon.png'), path.join(__dirname, '..', 'build', 'icon.ico')];
  for (const p of candidates) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return undefined;
}

/** 用到才建：不隐藏到托盘就不创建，退出时也就不会在通知区域留影子 */
function ensureTray() {
  if (tray) return tray;
  try { createTray(); } catch (e) { mlog('tray failed: ' + e); }
  return tray;
}

function createTray() {
  if (tray) return;
  const iconPath = trayIconPath();
  let img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) {
    mlog('tray icon missing: ' + iconPath);
    img = nativeImage.createEmpty();
  } else {
    img = img.resize({ width: 16, height: 16 });
  }
  tray = new Tray(img);
  tray.setToolTip('小肥鱼刷课');
  const menu = Menu.buildFromTemplate([
    { label: '显示主窗口', click: () => { loginUiSuppressed = false; if (win) { win.show(); win.focus(); } } },
    { type: 'separator' },
    { label: '退出小肥鱼刷课', click: () => hardQuit('tray menu') },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => { loginUiSuppressed = false; if (win) { win.show(); win.focus(); } });
}

/* ---------------- 外观主题 ---------------- */

const THEME_FILE = path.join(DATA_DIR, 'theme.json');
const THEME_CSS = path.join(DATA_DIR, 'theme.css');

const DEFAULT_THEME = {
  sidebarWidth: 278,
  sidebarCollapsedWidth: 64,
  logoSize: 64,
  logoRadius: 12,
  titlebarHeight: 44,
  brandFontSize: 21,
  brandLetterSpacing: 1,
  accent: '#1e3e76',
  accentSoft: 'rgba(30, 62, 118, .15)',
  bgTop: '#262f40',
  bgBottom: '#262f40',
  sidebarBg: 'rgba(8, 13, 19, .6)',
  cardBg: 'rgba(255, 255, 255, .035)',
  radius: 12,
  fontSize: 13,
  whaleAnimation: true,
  whaleSize: 26,
};

function ensureThemeFiles() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    if (!fs.existsSync(THEME_FILE)) {
      fs.writeFileSync(THEME_FILE, JSON.stringify(DEFAULT_THEME, null, 2) + '\n', 'utf8');
    }
    if (!fs.existsSync(THEME_CSS)) {
      fs.writeFileSync(THEME_CSS, [
        '/* 小肥鱼刷课 · 自定义外观（这里写的 CSS 会直接注入界面） */',
        '/* 例：*/',
        '/* .sidebar { border-right: none; } */',
        '/* .brand__logo { transform: rotate(-3deg); } */',
        '',
      ].join('\n'), 'utf8');
    }
  } catch (e) {
    mlog('ensureThemeFiles failed: ' + e);
  }
}

function readTheme() {
  try {
    // 记事本另存为 UTF-8 会带 BOM，JSON.parse 直接炸
    const text = fs.readFileSync(THEME_FILE, 'utf8').replace(/^\uFEFF/, '');
    const raw = JSON.parse(text);
    return { theme: raw, css: fs.existsSync(THEME_CSS) ? fs.readFileSync(THEME_CSS, 'utf8') : '' };
  } catch (e) {
    return { theme: {}, css: '', error: String((e && e.message) || e) };
  }
}

ipcMain.handle('cp:theme.get', () => { ensureThemeFiles(); return readTheme(); });
ipcMain.handle('cp:theme.set', (_e, patch) => {
  try {
    ensureThemeFiles();
    const text = fs.readFileSync(THEME_FILE, 'utf8').replace(/^\uFEFF/, '');
    const cur = JSON.parse(text);
    const next = { ...cur, ...(patch || {}) };
    fs.writeFileSync(THEME_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
    return readTheme();
  } catch (e) {
    return { theme: {}, css: '', error: String((e && e.message) || e) };
  }
});
ipcMain.handle('cp:theme.openFile', () => { ensureThemeFiles(); shell.openPath(THEME_FILE); return THEME_FILE; });
ipcMain.handle('cp:theme.openCss', () => { ensureThemeFiles(); shell.openPath(THEME_CSS); return THEME_CSS; });
ipcMain.handle('cp:theme.openDir', () => { ensureThemeFiles(); shell.openPath(DATA_DIR); return DATA_DIR; });
ipcMain.handle('cp:theme.reset', () => {
  try {
    fs.writeFileSync(THEME_FILE, JSON.stringify(DEFAULT_THEME, null, 2) + '\n', 'utf8');
    fs.writeFileSync(THEME_CSS, '/* 小肥鱼刷课 · 自定义外观 */\n', 'utf8');
    return readTheme();
  } catch (e) {
    return { theme: {}, css: '', error: String((e && e.message) || e) };
  }
});

/* ---------------- 设置 IPC ---------------- */

ipcMain.handle('cp:settings.get', () => ({ ...settings }));
ipcMain.handle('cp:settings.set', (_e, patch) => {
  settings = { ...settings, ...(patch || {}) };
  saveSettings();
  return { ...settings };
});

ipcMain.handle('cp:openPath', (_e, p) => shell.openPath(String(p)));
ipcMain.handle('cp:copyText', (_e, text) => { clipboard.writeText(String(text || '')); return true; });

/** 设置页手动创建桌面快捷方式；不自动创建，便携版必须指向原始 exe，而不是临时解包目录。 */
ipcMain.handle('cp:createDesktopShortcut', () => {
  try {
    const desktopDir = app.getPath('desktop');
    const shortcutPath = path.join(desktopDir, '小肥鱼刷课.lnk');
    const existed = fs.existsSync(shortcutPath);
    const portable = process.env.PORTABLE_EXECUTABLE_FILE;
    const target = portable && fs.existsSync(portable) ? portable : process.execPath;
    const args = app.isPackaged ? '' : '"' + app.getAppPath() + '"';
    const cwd = app.isPackaged ? path.dirname(target) : app.getAppPath();
    const icoPath = app.isPackaged
      ? path.join(process.resourcesPath, 'build', 'icon.ico')
      : path.join(__dirname, '..', 'build', 'icon.ico');
    const details = {
      target,
      cwd,
      args,
      description: '小肥鱼刷课 - 学习通 · 雨课堂，只刷视频不刷题',
      appUserModelId: 'com.xiaofeiyu.shuake',
    };
    if (fs.existsSync(icoPath)) {
      details.icon = icoPath;
      details.iconIndex = 0;
    }
    const ok = shell.writeShortcutLink(shortcutPath, existed ? 'replace' : 'create', details);
    if (!ok || !fs.existsSync(shortcutPath)) {
      return { ok: false, error: '写入桌面快捷方式失败' };
    }
    mlog('desktop shortcut ' + (existed ? 'updated' : 'created') + ': ' + shortcutPath + ' -> ' + target);
    return { ok: true, path: shortcutPath, target, replaced: existed };
  } catch (e) {
    mlog('desktop shortcut failed: ' + e);
    return { ok: false, error: String((e && e.message) || e) };
  }
});

/** 手动清理可重建的网页/代码缓存；不删除登录态、账号、课表、设置、主题和日志。 */
ipcMain.handle('cp:clearCaches', async () => runCacheClean('manual'));

let uninstallStarted = false;
/** 一键卸载：启动独立清理脚本，等主进程退出后删除程序、用户数据与桌面快捷方式。 */
ipcMain.handle('cp:uninstall', () => {
  if (uninstallStarted) return { ok: false, error: '卸载已在进行中' };
  if (!app.isPackaged) return { ok: false, error: '开发模式不执行卸载' };
  try {
    const portable = process.env.PORTABLE_EXECUTABLE_FILE && fs.existsSync(process.env.PORTABLE_EXECUTABLE_FILE)
      ? process.env.PORTABLE_EXECUTABLE_FILE : '';
    const programPath = portable || process.execPath;
    const targetDir = path.dirname(programPath);
    let programIsDir = false;
    try {
      // 只有目标目录确实是一份完整的小肥鱼应用目录时才删整个目录；普通便携 exe 只删 exe 本身。
      const pkg = JSON.parse(fs.readFileSync(path.join(targetDir, 'resources', 'app', 'package.json'), 'utf8'));
      programIsDir = pkg && pkg.name === 'xiaofeiyu';
    } catch { /* 旁边没有应用的 resources 目录，只删 exe */ }
    uninstallStarted = true;
    launchUninstallHelper({
      pid: process.pid,
      dataDir: DATA_DIR,
      programPath,
      programIsDir,
      shortcutPath: path.join(app.getPath('desktop'), '小肥鱼刷课.lnk'),
      logFile: path.join(os.tmpdir(), 'xiaofeiyu-uninstall.log'),
      showPopup: true,
      waitMs: 30000,
    });
    mlog('uninstall helper launched: program=' + programPath + ' dir=' + programIsDir + ' data=' + DATA_DIR);
    setTimeout(() => hardQuit('uninstall'), 600);
    return { ok: true };
  } catch (e) {
    uninstallStarted = false;
    mlog('uninstall helper launch failed: ' + e);
    return { ok: false, error: String((e && e.message) || e) };
  }
});

/** 诊断用：看看内置浏览器宿主的模式与矩形（embed 时是主窗口内坐标） */
ipcMain.handle('cp:hostInfo', () => {
  const out = [];
  for (const [key, entry] of hosts) {
    const view = entry && entry.view;
    if (!view || !view.webContents || view.webContents.isDestroyed()) continue;
    let visible = false;
    let bounds = { x: 0, y: 0, width: 0, height: 0 };
    try { visible = view.getVisible(); } catch { /* ignore */ }
    try { bounds = view.getBounds(); } catch { /* ignore */ }
    out.push({
      key, visible, bounds, mode: entry.mode, attached: entry.attached,
      loginVisible: entry.loginWin ? entry.loginWin.isVisible() : false,
    });
  }
  return out;
});

/** 把宿主视图嵌到主窗口里的视频片位置；rect 是相对主窗口内容区的 CSS 像素矩形，null 表示隐藏 */
ipcMain.handle('cp:hostBounds', (_e, { platform, account, rect }) => {
  const entry = hosts.get(hostKey(platform, account));
  if (!entry || !entry.view) return false;
  // 需要人工验证/重新登录时，登录窗口优先；渲染进程的轮询不能把视图抢回视频片
  if (entry.mode === 'login') return true;
  // 模态弹窗打开期间，即使渲染层还在轮询视频片矩形，也不能把内嵌视图重新显示出来。
  if (hostsSuppressedForModal && rect) return true;
  if (!win || win.isDestroyed()) return false;
  if (!rect || !rect.width || !rect.height) {
    entry.mode = 'hidden';
    applyHostZoom(entry, 1);
    destroyLoginWindow(entry);
    attachHostToMain(entry, false);
    return true;
  }
  try {
    const bringToFront = entry.attached !== 'main' || !entry.view.getVisible();
    if (!ensureHostInMain(entry, bringToFront)) return false;
    entry.mode = 'embed';
    let x = Math.max(0, Math.round(rect.x));
    let y = Math.max(0, Math.round(rect.y));
    let width = Math.max(2, Math.round(rect.width));
    let height = Math.max(2, Math.round(rect.height));
    // 子视图超出父窗口的坐标不会带来额外画面，限制在内容区内可以避免黑边/残影。
    try {
      const [cw, ch] = win.getContentSize();
      if (cw > 0 && ch > 0) {
        x = Math.min(x, Math.max(0, cw - 2));
        y = Math.min(y, Math.max(0, ch - 2));
        width = Math.min(width, Math.max(2, cw - x));
        height = Math.min(height, Math.max(2, ch - y));
      }
    } catch { /* ignore */ }
    entry.view.setBounds({ x, y, width, height });
    applyHostZoom(entry, width / HOST_LOGICAL_WIDTH);
    entry.view.setVisible(true);
    return true;
  } catch (e) { mlog('hostBounds failed: ' + e); return false; }
});

// 窗口右上角那三个系统按钮的配色，跟着主题走
ipcMain.handle('cp:titlebar', (_e, opts) => {
  if (!win || win.isDestroyed()) return false;
  try {
    win.setTitleBarOverlay({
      color: String((opts && opts.color) || '#223b68'),
      symbolColor: String((opts && opts.symbolColor) || '#c8d4e0'),
      height: Number((opts && opts.height) || 44),
    });
    return true;
  } catch { return false; }
});

/* ---------------- 刷课时阻止系统休眠 ---------------- */

let sleepBlockerId = null;

function updateSleepBlocker(running) {
  try {
    if (running && settings.preventSleep !== false) {
      if (sleepBlockerId === null || !powerSaveBlocker.isStarted(sleepBlockerId)) {
        sleepBlockerId = powerSaveBlocker.start('prevent-display-sleep');
        mlog('powerSaveBlocker started');
      }
    } else if (sleepBlockerId !== null) {
      try { powerSaveBlocker.stop(sleepBlockerId); } catch { /* ignore */ }
      sleepBlockerId = null;
      mlog('powerSaveBlocker stopped');
    }
  } catch (e) { mlog('powerSaveBlocker error: ' + e); }
}

/* ---------------- 诊断信息导出 ---------------- */

ipcMain.handle('cp:exportLogs', async () => {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const tmpRoot = path.join(os.tmpdir(), 'cp-diag-' + Date.now());
  const pkgDir = path.join(tmpRoot, 'XiaoFeiYu-diag-' + stamp);
  try {
    const userData = app.getPath('userData');
    fs.mkdirSync(path.join(pkgDir, 'logs'), { recursive: true });

    const logDir = path.join(userData, 'logs');
    if (fs.existsSync(logDir)) {
      for (const f of fs.readdirSync(logDir)) {
        if (f.endsWith('.log')) fs.copyFileSync(path.join(logDir, f), path.join(pkgDir, 'logs', f));
      }
    }

    let info = null;
    let taskState = null;
    try { info = await callCore('app.info', {}); } catch { /* core 没起来也要能导出 */ }
    try { taskState = await callCore('task.state', {}); } catch { /* ignore */ }

    const system = {
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      browser: 'electron-builtin',
      dataDir: userData,
      taskState: taskState ? taskState.state : null,
      lastError: taskState ? (taskState.error || null) : null,
      exportedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(pkgDir, 'system.json'), JSON.stringify(system, null, 2), 'utf8');

    // auth.json 必须脱敏：只留「有没有登录态 + 账号前两个字」，绝不带 cookie
    const authFile = path.join(userData, 'runtime', 'auth.json');
    if (fs.existsSync(authFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(authFile, 'utf8'));
        const safe = {};
        for (const key of Object.keys(raw)) {
          const v = raw[key] || {};
          safe[key] = {
            loggedIn: true,
            accountInitial: v.account ? String(v.account).slice(0, 2) : null,
            at: v.at || null,
          };
        }
        fs.writeFileSync(path.join(pkgDir, 'auth.sanitized.json'), JSON.stringify(safe, null, 2), 'utf8');
      } catch { /* 脱敏失败就不写 */ }
    }

    const zipPath = path.join(tmpRoot, 'diag.zip');
    const ps = "Compress-Archive -Path '" + path.join(pkgDir, '*') + "' -DestinationPath '" + zipPath + "' -Force";
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
      windowsHide: true, timeout: 60000,
    });

    // 测试/自动化：CP_EXPORT_DIR 指定目录时直接落盘，不弹对话框
    const forced = process.env.CP_EXPORT_DIR;
    if (forced) {
      fs.mkdirSync(forced, { recursive: true });
      const target = path.join(forced, 'XiaoFeiYu-diag-' + stamp + '.zip');
      fs.copyFileSync(zipPath, target);
      return { ok: true, path: target };
    }

    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: '保存诊断信息',
      defaultPath: path.join(app.getPath('desktop'), 'XiaoFeiYu-diag-' + stamp + '.zip'),
      filters: [{ name: 'Zip 压缩包', extensions: ['zip'] }],
    });
    if (canceled || !filePath) return { ok: false, canceled: true };
    fs.copyFileSync(zipPath, filePath);
    return { ok: true, path: filePath };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

/* ---------------- 生命周期 ---------------- */

// 单实例：不然每次双击快捷方式都多开一套进程 + 多一个托盘图标，
// 关掉一个还剩一个，看起来就是"关了还在托盘里"。
// 内置浏览器必须有正常的浏览器 UA：Electron 默认带 "Electron/x.y"，
// 很多站点（含雨课堂）会直接回 404 或空白页。
const CHROME_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36';
app.userAgentFallback = CHROME_UA;

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    loginUiSuppressed = false;
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else {
      createWindow();
    }
  });
}

app.whenReady().then(async () => {
  // 第二个实例没有拿到单实例锁：直接退出，不创建 core，也不创建窗口
  if (!gotLock) return;
  loadSettings();
  if (!(CDP_PORT_ENV > 0)) {
    const activePort = await resolveActiveCdpPort();
    if (activePort > 0) { CDP_PORT = activePort; mlog('cdp port ' + CDP_PORT); }
  }
  startCore();
  createWindow();
  if (process.env.CP_DISABLE_CACHE_AUTO !== '1') {
    // 启动 60 秒后检查一次是否到期；运行期间每小时再检查一次；任务/登录进行中会自动跳过，等下一轮。
    setTimeout(() => { void maybeAutoCleanCaches(); }, 60000);
    setInterval(() => { void maybeAutoCleanCaches(); }, 60 * 60 * 1000);
  }
  // 注意：这里**不建托盘**。只有真的要"隐藏到托盘"时才建（ensureTray）。
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  // 用户明确选了"退出"时不要在托盘里赖着
  if (!tray || forceQuit) app.quit();
});

app.on('will-quit', () => {
  // 再兜一次：某些路径下 before-quit 没跑到，托盘图标会留在通知区域
  try { if (tray) { tray.destroy(); tray = null; } } catch { /* ignore */ }
});

app.on('before-quit', () => {
  forceQuit = true;
  // 不主动销毁的话，托盘图标会在通知区域留一个"幽灵"，直到鼠标划过
  try { if (tray) { tray.destroy(); tray = null; } } catch { /* ignore */ }
  if (core) {
    try { core.stdin.write(JSON.stringify({ id: 0, method: 'app.shutdown' }) + '\n'); } catch { /* ignore */ }
    setTimeout(() => { try { core && core.kill(); } catch { /* ignore */ } }, 400);
  }
});
