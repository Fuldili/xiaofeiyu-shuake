'use strict';
/**
 * Electron 主进程只做三件事：开窗、管 core 子进程、转发 IPC。
 * 任何平台逻辑都不许写在这里 —— 出问题时要能脱离 Electron 用 CLI 复现。
 */
const { app, BrowserWindow, ipcMain, shell, Notification, dialog, Tray, Menu, nativeImage, clipboard, powerSaveBlocker } = require('electron');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { spawn, execFileSync } = require('node:child_process');
const readline = require('node:readline');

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

// 一个 CDP 端口两用：既给自动化测试接管界面，也给 core 接管内置浏览器
const CDP_PORT = Number(process.env.CP_REMOTE_DEBUG || process.env.CP_CDP_PORT || 9333);
app.commandLine.appendSwitch('remote-debugging-port', String(CDP_PORT));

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
  sidebarCollapsed: false,
  faceCapture: 'skip',
  rateMode: 'auto',
  nodeGapSec: 3,
  browserProxy: 'direct',
  // 默认内置引擎：别人的电脑不用另装浏览器
  browserEngine: 'electron',
  preventSleep: true,
  autoUpdate: false,
  conflictWarning: true,
  showDisclaimer: false,
  videoPane: true,
};
let settings = { ...DEFAULT_SETTINGS };

function loadSettings() {
  try {
    const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
    settings = { ...DEFAULT_SETTINGS, ...raw };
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

/* ---------------- core 子进程 ---------------- */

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
      // 内置浏览器开关（改完需要重启应用）
      CP_BROWSER_ENGINE: settings.browserEngine === 'electron' ? 'electron' : 'chrome',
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
      try {
        if (msg.action === 'ensure') ensureHostWindow(msg.platform, msg.account, msg.visible);
        else if (msg.action === 'visible') setHostVisible(msg.platform, msg.account, msg.visible);
        else if (msg.action === 'destroy') destroyHosts();
        core.stdin.write(JSON.stringify({ id: msg.id, ok: true, result: { port: CDP_PORT } }) + '\n');
      } catch (e) {
        core.stdin.write(JSON.stringify({ id: msg.id, ok: false, error: String(e) }) + '\n');
      }
      return;
    }
    if (msg.type === 'event') {
      if (msg.event === 'task.state') {
        const st = msg.data && msg.data.state;
        // 内置引擎：暂停时把窗口亮出来让人手动点，继续刷时再藏回去
        if (settings.browserEngine === 'electron' && msg.data && msg.data.platform) {
          const showHost = st === 'paused';
          for (const key of hosts.keys()) {
            if (key.startsWith(String(msg.data.platform) + '-')) {
              const w = hosts.get(key);
              try { if (showHost) { w.show(); w.focus(); } else { w.hide(); } } catch { /* ignore */ }
            }
          }
        }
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

  win.once('ready-to-show', () => win.show());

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
      ensureTray();
      win.hide();
      return;
    }
    e.preventDefault();
    // 不用原生对话框：在 close 事件里弹模态框，Windows 上返回值不可靠（-1），
    // 上一版甚至会把界面卡住、连托盘都不建。改成问渲染进程要答案。
    mlog('close requested, action=' + action);
    askCloseViaRenderer();
  });

  win.on('closed', () => { win = null; });

  // Windows 任务栏对运行时的 PNG 支持不稳，显式再设一次 ICO
  try {
    const icoPath = app.isPackaged
      ? path.join(process.resourcesPath, 'build', 'icon.ico')
      : path.join(__dirname, '..', 'build', 'icon.ico');
    if (fs.existsSync(icoPath)) {
      win.setIcon(nativeImage.createFromPath(icoPath));
      mlog('setIcon ok: ' + icoPath);
    } else {
      mlog('icon.ico missing at ' + icoPath);
    }
  } catch (e) { mlog('setIcon failed: ' + e); }
}

/** 真正退出：延迟到当前事件循环之后，并用 app.exit 兜底（在 close 回调里直接 quit 会被吞） */
/** 退出前把各个 partition 的 Cookie 刷到磁盘，否则下次启动要重新登录 */
async function flushSessions() {
  try {
    const { session } = require('electron');
    const keys = Array.from(hosts.keys());
    try { await session.defaultSession.flushStorageData(); } catch { /* ignore */ }
    for (const key of keys) {
      try { await session.fromPartition('persist:' + key).flushStorageData(); } catch { /* ignore */ }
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
  try { win.webContents.send('cp:closeAsk', {}); } catch { /* ignore */ }
  if (closeAskTimer) clearTimeout(closeAskTimer);
  closeAskTimer = setTimeout(() => hardQuit('close ask timeout'), 15000);
}

ipcMain.handle('cp:closeAnswer', (_e, choice) => {
  if (closeAskTimer) { clearTimeout(closeAskTimer); closeAskTimer = null; }
  mlog('close answer: ' + choice);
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

/* ---------------- 内置浏览器宿主窗口 ---------------- */

const hosts = new Map();

/** 按 platform-account 建一个独立 partition 的窗口，core 通过 CDP 接管它 */
function ensureHostWindow(platform, account, visible) {
  const key = String(platform) + '-' + String(account || 'default');
  let w = hosts.get(key);
  if (w && !w.isDestroyed()) {
    if (visible) { w.show(); w.focus(); }
    return w;
  }
  w = new BrowserWindow({
    width: 1280,
    height: 860,
    show: !!visible,
    title: '小肥鱼刷课 · ' + key,
    webPreferences: {
      partition: 'persist:' + key,
      contextIsolation: true,
      backgroundThrottling: false,
    },
  });
  try { w.webContents.setUserAgent(CHROME_UA); } catch { /* ignore */ }
  w.loadURL('about:blank').catch(() => { });
  hosts.set(key, w);
  mlog('host window created: ' + key + ' visible=' + !!visible);
  return w;
}

/** 把系统浏览器的 Cookie 写进内置浏览器的 partition（免扫码） */
async function importCookies(platform, account, list) {
  const { session } = require('electron');
  const part = 'persist:' + String(platform) + '-' + String(account || 'default');
  const ses = session.fromPartition(part);
  let ok = 0;
  for (const c of list || []) {
    try {
      const host = String(c.domain || '').replace(/^\./, '');
      if (!host || !c.name) continue;
      const url = (c.secure ? 'https://' : 'http://') + host + (c.path || '/');
      await ses.cookies.set({
        url,
        name: String(c.name),
        value: String(c.value ?? ''),
        domain: c.domain,
        path: c.path || '/',
        secure: !!c.secure,
        httpOnly: !!c.httpOnly,
        // 会话 Cookie（expires=-1）导入后如果不给过期时间，重启就没了；
        // 统一给 30 天，保证"导一次就能一直用"
        expirationDate: c.expires && c.expires > 0 ? Math.round(c.expires) : Math.round(Date.now() / 1000 + 30 * 86400),
      });
      ok++;
    } catch (e) { mlog('cookie set failed: ' + (e && e.message)); }
  }
  try { await ses.flushStorageData(); } catch { /* ignore */ }
  mlog('imported cookies: ' + ok + '/' + (list || []).length + ' -> ' + part);
  return ok;
}

function setHostVisible(platform, account, visible) {
  const w = hosts.get(String(platform) + '-' + String(account || 'default'));
  if (!w || w.isDestroyed()) return false;
  if (visible) { w.show(); w.focus(); } else { w.hide(); }
  return true;
}

function destroyHosts() {
  for (const w of hosts.values()) {
    try { if (!w.isDestroyed()) w.destroy(); } catch { /* ignore */ }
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
    { label: '显示主窗口', click: () => { if (win) { win.show(); win.focus(); } } },
    { type: 'separator' },
    { label: '退出小肥鱼刷课', click: () => hardQuit('tray menu') },
  ]);
  tray.setContextMenu(menu);
  tray.on('click', () => { if (win) { win.show(); win.focus(); } });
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

ipcMain.handle('cp:importCookies', (_e, { platform, account, cookies }) => importCookies(platform, account, cookies));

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

function chromeVersionOf(exe) {
  if (!exe) return null;
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "(Get-Item '" + String(exe).replace(/'/g, "''") + "').VersionInfo.ProductVersion"], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
    });
    return out.trim() || null;
  } catch {
    return null;
  }
}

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

    const browser = info && info.browser ? info.browser : null;
    const system = {
      appVersion: app.getVersion(),
      electron: process.versions.electron,
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      chromePath: browser ? browser.path : null,
      chromeVersion: chromeVersionOf(browser ? browser.path : null),
      browserSource: browser ? browser.source : null,
      bundled: browser ? !!browser.bundled : null,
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
    if (win && !win.isDestroyed()) {
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
    } else {
      createWindow();
    }
  });
}

app.whenReady().then(() => {
  loadSettings();
  startCore();
  createWindow();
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
