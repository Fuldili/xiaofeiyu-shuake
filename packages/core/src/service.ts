import fs from 'node:fs';
import type { AppInfo, Catalog, PlatformId, PlatformState } from '@cp/shared';
import { EV, PLATFORMS } from '@cp/shared';
import { locateBrowser } from './browser/locate';
import { ADAPTERS } from './registry';
import { CoreError } from './errors';
import { info, warn } from './log';
import path from 'node:path';
import { DATA_ROOT, catalogFile, legacyCatalogFile, ensureDirs, profileDir } from './paths';
import * as pool from './sessionPool';
import * as authStore from './authStore';
import { isTaskBusy } from './task';
import type { BrowserSession } from './browser/session';

// 事件总线挪到 events.ts，这里保留同名导出，老调用方不用改
import { emit } from './events';
export { emit, onEvent } from './events';
// 任务控制器
export {
  startTask, stopTask, pauseTask, resumeTask, getTaskState, estimateTask, isTaskBusy,
} from './task';
export type { StartOptions, EstimateCourse } from './task';

export const VERSION = '1.0.0';

const catalogs = new Map<string, Catalog>();
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function ensurePlatform(p: string): PlatformId {
  if (p === 'chaoxing' || p === 'yuketang') return p;
  throw new CoreError('PLATFORM', '未知平台: ' + p);
}

/* ---------------- 会话 ---------------- */

export async function openSessionFor(platform: PlatformId, visible = false, headless = false, account?: string): Promise<BrowserSession> {
  return pool.acquire(platform, { visible, headless, account: account || authStore.activeAccount(platform) });
}

/** 打开一个可见窗口（让用户过验证码 / 自己看页面），不等待登录 */
export async function openVisible(platform: string, url?: string): Promise<boolean> {
  const id = ensurePlatform(platform);
  const account = authStore.activeAccount(id);
  const session = await pool.acquire(id, { visible: true, headless: false, account });
  const target = url || (id === 'chaoxing' ? 'https://i.chaoxing.com' : 'https://www.yuketang.cn/v2/web/index');
  try {
    const page = await session.newPage();
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => { });
  } catch { /* 打不开就算了，用户自己能点登录 */ }
  emit(EV.browserState, { platform: id, running: true });
  return true;
}

export async function closePlatform(platform: string): Promise<boolean> {
  await pool.release(ensurePlatform(platform));
  emit(EV.browserState, { platform, running: false });
  return true;
}

export async function closeAll(): Promise<void> {
  await pool.releaseAll();
}

/* ---------------- 课表 ---------------- */

function readCache(platform: PlatformId, account?: string): Catalog | null {
  const acc = account || authStore.activeAccount(platform);
  const candidates = [catalogFile(platform, acc)];
  if (acc === 'default') candidates.push(legacyCatalogFile(platform));
  for (const file of candidates) {
    try {
      const raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
      const cat = JSON.parse(raw) as Catalog;
      if (cat && Array.isArray(cat.courses)) return cat;
    } catch { /* 试下一个 */ }
  }
  return null;
}

function writeCache(platform: PlatformId, cat: Catalog, account?: string): void {
  const acc = account || authStore.activeAccount(platform);
  try {
    ensureDirs();
    fs.writeFileSync(catalogFile(platform, acc), JSON.stringify(cat, null, 2), 'utf8');
  } catch (e) {
    warn('catalog', '缓存写入失败: ' + (e instanceof Error ? e.message : String(e)));
  }
}

const cacheKey = (platform: PlatformId, account: string) => platform + '::' + account;

export async function listCatalog(platform: string, opts: { keepOpen?: boolean; visible?: boolean; account?: string } = {}): Promise<Catalog> {
  const id = ensurePlatform(platform);
  if (isTaskBusy(id)) throw new CoreError('BUSY', '这个平台正在刷课，先停止再刷新课表');
  const account = opts.account || authStore.activeAccount(id);
  const adapter = ADAPTERS[id];
  // 读课表不需要窗口：headless 才不会闪任务栏
  const session = await pool.acquire(id, { visible: !!opts.visible, headless: !opts.visible, account });
  emit(EV.browserState, { platform: id, running: true });
  try {
    const started = Date.now();
    const catalog = await adapter.listCourses(session);
    // 刷新会把雨课堂的课程名打回班级名（列表接口只给班级名）。
    // 用上次缓存里的课程名/进度兜一层：新名字像班级名、旧名字不像，就保留旧的。
    try {
      const prev = readCache(id, account);
      if (prev) {
        const classLike = (n: string) => /^\d{4}秋/.test(n) || /班$|\[\d/.test(n);
        for (const c of catalog.courses) {
          const old = prev.courses.find(o => o.id === c.id);
          if (!old) continue;
          if (old.name && !classLike(old.name) && classLike(c.name)) c.name = old.name;
          if (!c.progress && old.progress) c.progress = old.progress;
        }
      }
    } catch { /* 合并失败不影响主流程 */ }
    if (catalog && catalog.platform !== id) {
      // 串台保护：适配器返回的课表平台跟请求的不一致，宁可报错也不要把别的平台课程刷到界面上
      throw new CoreError('PLATFORM', '课表平台不匹配：' + catalog.platform + ' ≠ ' + id);
    }
    catalogs.set(cacheKey(id, account), catalog);
    writeCache(id, catalog, account);
    authStore.markLoggedIn(id, catalog.account, account);
    emit(EV.catalogUpdated, catalog);
    info('catalog', id + '/' + account + ' ' + catalog.courses.length + ' 门课，用时 ' + (Date.now() - started) + 'ms');
    return catalog;
  } catch (e) {
    // 以前这里会直接 markLoggedOut：一次网络抖动 / 一次判定失败就把账号记录删了，
    // 结果就是"明明还能刷、但账号没了"。现在只报错，不动账号表。
    if ((e as CoreError).code === 'NEED_LOGIN') warn('catalog', id + '/' + account + ' 读取课表时判定未登录（不改账号表）');
    throw e;
  } finally {
    if (!opts.keepOpen) {
      await pool.release(id, account);
      emit(EV.browserState, { platform: id, running: false });
    }
  }
}

export function getCachedCatalog(platform: string, account?: string): Catalog | null {
  const id = ensurePlatform(platform);
  const acc = account || authStore.activeAccount(id);
  return catalogs.get(cacheKey(id, acc)) || readCache(id, acc);
}

/* ---------------- 登录 ---------------- */

export async function login(platform: string, opts: { timeoutMs?: number; account?: string } = {}): Promise<{ loggedIn: boolean; account?: string; accountId?: string }> {
  const id = ensurePlatform(platform);
  // 只挡同平台：学习通在刷课的时候，雨课堂照样可以登录
  if (isTaskBusy(id)) throw new CoreError('BUSY', '这个平台正在刷课，先停止再登录');
  const adapter = ADAPTERS[id];
  const accountId = opts.account || (authStore.isLoggedIn(id) ? authStore.activeAccount(id) : 'default');
  // 登录必须 headed：用户要扫码
  const session = await pool.acquire(id, { visible: true, headless: false, account: accountId });
  emit(EV.browserState, { platform: id, running: true });

  const page = await session.page();
  await page.goto(adapter.meta.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
  info('login', id + ' 等待登录…');

  const deadline = Date.now() + (opts.timeoutMs ?? 300000);
  while (Date.now() < deadline) {
    await sleep(2500);
    if (adapter.isLoginUrl(page.url())) continue;
    const state = await adapter.auth(session, { navigate: false }).catch(() => ({ loggedIn: false } as any));
    if (state.loggedIn) {
      info('login', id + ' 检测到登录，正在复核…');
      // 多等一会再关，确保 cookie 落盘
      await sleep(2500);
      await pool.release(id, accountId);
      emit(EV.browserState, { platform: id, running: false });

      // 关掉可见窗口后，用 headless 重新打开同一个 profile 复核一遍：
      // 这一步能挡住"看起来登上了、其实 cookie 没写进磁盘"的情况。
      let verified: { loggedIn: boolean; account?: string } = { loggedIn: false };
      for (let attempt = 0; attempt < 3 && !verified.loggedIn; attempt++) {
        if (attempt) await sleep(1500);
        try {
          const s2 = await pool.acquire(id, { headless: true, account: accountId });
          try {
            verified = await adapter.auth(s2, { navigate: true });
          } finally {
            await pool.release(id, accountId).catch(() => { });
          }
        } catch { /* 这一轮失败，下一轮再试 */ }
      }

      if (!verified.loggedIn) {
        warn('login', id + ' 复核失败：登录态没落盘');
        throw new CoreError('NEED_LOGIN', '登录没有生效', '可能是浏览器没把登录态写进磁盘，再登一次试试');
      }

      const label = verified.account || state.account;
      info('login', id + '/' + accountId + ' 登录成功 ' + (label || ''));
      authStore.markLoggedIn(id, label, accountId);
      emit(EV.authDone, { platform: id, account: label, accountId });
      return { loggedIn: true, account: label, accountId };
    }
  }
  await pool.release(id, accountId).catch(() => { });
  throw new CoreError('TIMEOUT', '登录超时', '在弹出的窗口里完成登录后重试');
}

/* ---------------- 检查更新 ---------------- */

const REPO_OWNER = 'Fuldili';
const REPO_NAME = 'xiaofeiyu-shuake';

export interface UpdateInfo {
  current: string;
  latest: string;
  hasUpdate: boolean;
  url: string;
  notes: string;
}

/** 读 GitHub 最新 release，和本地版本比一下 */
export async function checkUpdate(): Promise<UpdateInfo> {
  const url = 'https://api.github.com/repos/' + REPO_OWNER + '/' + REPO_NAME + '/releases/latest';
  const res = await fetch(url, { headers: { 'user-agent': 'xiaofeiyu', accept: 'application/vnd.github+json' } });
  if (!res.ok) {
    throw new CoreError('INTERNAL', '检查更新失败（HTTP ' + res.status + '）', '网络不通或被限流，稍后再试');
  }
  const j: any = await res.json();
  const latest = String(j.tag_name || '').replace(/^v/i, '');
  const cmp = (a: string, b: string) => {
    const pa = a.split('.').map(n => parseInt(n, 10) || 0);
    const pb = b.split('.').map(n => parseInt(n, 10) || 0);
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
    }
    return 0;
  };
  return {
    current: VERSION,
    latest: latest || VERSION,
    hasUpdate: !!latest && cmp(latest, VERSION) > 0,
    url: String(j.html_url || 'https://github.com/' + REPO_OWNER + '/' + REPO_NAME + '/releases'),
    notes: String(j.body || '').slice(0, 800),
  };
}

/* ---------------- 登录态迁移（系统浏览器 → 内置浏览器） ---------------- */

/**
 * 用系统 Chrome 的 profile 起一次无窗口会话，把 Cookie 读出来。
 * 内置浏览器是独立 partition，靠这份 Cookie 就能免扫码。
 */
export async function exportCookies(platform: string): Promise<{ platform: string; account: string; cookies: any[] }> {
  const id = ensurePlatform(platform);
  const account = authStore.activeAccount(id);
  // 必须读系统 Chrome 的 profile，不能走内置引擎
  const session = await pool.acquire(id, { headless: true, account, forceChrome: true });
  try {
    const cookies = await session.ctx.cookies();
    info('auth', id + ' 导出 Cookie ' + cookies.length + ' 条');
    return { platform: id, account, cookies };
  } finally {
    await pool.release(id, account).catch(() => { });
  }
}

/* ---------------- 章节 / 知识点列表 ---------------- */

/** 列出某门课的章节（学习通用章节树，雨课堂用 leaf 列表），供"人工指定章节"用 */
export async function listChapters(platform: string, opts: { courseId?: string } = {}): Promise<Array<{ key: string; title: string; done: boolean }>> {
  const id = ensurePlatform(platform);
  const account = authStore.activeAccount(id);
  const session = await pool.acquire(id, { headless: true, account });
  try {
    if (id === 'chaoxing') {
      const cat = readCache(id, account);
      const course = opts.courseId ? cat?.courses.find(c => c.id === opts.courseId || String(c.ref.courseid) === opts.courseId) : cat?.courses[0];
      if (!course) throw new CoreError('NOT_FOUND', '找不到这门课');
      const { fetchChapterHtml, parseNodes } = await import('./adapters/chaoxing/runner');
      const page = await session.newPage();
      const html = await fetchChapterHtml(page, {
        courseid: String(course.ref.courseid), clazzid: String(course.ref.clazzid), cpi: String(course.ref.cpi), name: course.name,
      }, String(course.ref.cpi), () => { });
      await page.close().catch(() => { });
      return parseNodes(html).map(n => ({ key: n.knowledgeId, title: n.title || n.knowledgeId, done: !!n.done }));
    }
    const { fetchChapter } = await import('./adapters/yuketang/runner');
    const cat = readCache(id, account);
    const course = opts.courseId ? cat?.courses.find(c => c.id === opts.courseId || String(c.ref.classroomId) === opts.courseId) : cat?.courses[0];
    if (!course) throw new CoreError('NOT_FOUND', '找不到这门课');
    const ch = await fetchChapter(session, { classroomId: String(course.ref.classroomId), name: course.name });
    return ch.leaves.map(l => ({ key: l.id, title: l.name, done: l.progress >= 0.9 }));
  } finally {
    await pool.release(id, account).catch(() => { });
  }
}

/* ---------------- 课表进度同步 ---------------- */

/**
 * 学习通新版课表页不再给任务点进度（只有开课时间），只能进课程页读。
 * 这里按需逐门拉一次：一门约 10~15 秒，所以默认只同步前 limit 门。
 */
export async function syncProgress(platform: string, opts: { limit?: number; courseIds?: string[] } = {}): Promise<{ scanned: number; updated: number }> {
  const id = ensurePlatform(platform);
  if (isTaskBusy(id)) return { scanned: 0, updated: 0 };
  const account = authStore.activeAccount(id);
  const cat = catalogs.get(cacheKey(id, account)) || readCache(id, account);
  if (!cat) return { scanned: 0, updated: 0 };

  const limit = opts.limit && opts.limit > 0 ? opts.limit : 12;
  const targets = opts.courseIds && opts.courseIds.length
    ? cat.courses.filter(c => opts.courseIds!.includes(c.id) || opts.courseIds!.includes(String(c.ref.courseid)) || opts.courseIds!.includes(String(c.ref.classroomId)))
    : cat.courses;

  let scanned = 0;
  let updated = 0;
  const session = await pool.acquire(id, { headless: true, account });
  let page: import('playwright-core').Page | null = null;
  try {
    for (const course of targets) {
      if (scanned >= limit || isTaskBusy(id)) break;
      scanned++;
      try {
        let prog: { done: number; total: number } | null = null;
        let renamed = false;
        if (id === 'chaoxing') {
          const { fetchChapterHtml, parseCourseProgress } = await import('./adapters/chaoxing/runner');
          if (!page) page = await session.newPage();
          const html = await fetchChapterHtml(page, {
            courseid: String(course.ref.courseid), clazzid: String(course.ref.clazzid), cpi: String(course.ref.cpi), name: course.name,
          }, String(course.ref.cpi), () => { });
          prog = parseCourseProgress(html);
        } else {
          const { fetchChapter } = await import('./adapters/yuketang/runner');
          const ch = await fetchChapter(session, { classroomId: String(course.ref.classroomId), name: course.name });
          // 雨课堂课表只给班级名，真正的课程名在章节接口里
          if (ch.courseName && ch.courseName !== course.name) { course.name = ch.courseName; renamed = true; }
          if (ch.leaves.length) prog = { done: ch.doneCount, total: ch.leaves.length };
        }
        if (prog && prog.total > 0) {
          course.progress = { done: prog.done, total: prog.total, pct: Math.round((prog.done / prog.total) * 1000) / 10 };
        }
        if (renamed || (prog && prog.total > 0)) {
          // 名字变了也算一次更新，否则雨课堂那种没视频的课永远不落盘
          updated++;
          // 带 __sync 标记：界面收到后只更新数字/名字，不重置勾选
          emit(EV.catalogUpdated, { ...cat, courses: [...cat.courses], __sync: true });
        }
      } catch { /* 单门失败跳过 */ }
    }
    if (updated) writeCache(id, cat, account);
    info('catalog', id + '/' + account + ' 进度同步：扫描 ' + scanned + ' 门，更新 ' + updated + ' 门');
  } finally {
    if (page) await page.close().catch(() => { });
    await pool.release(id, account).catch(() => { });
  }
  return { scanned, updated };
}

/* ---------------- 退出登录 / 切换账号 ---------------- */

/**
 * 只清登录态，不删整个 profile：删掉 Cookies 文件 + auth.json，
 * 缓存（Local Storage 之外的东西）还能让下次登录快一点。
 */
export async function logout(platform: string, accountId?: string): Promise<boolean> {
  const id = ensurePlatform(platform);
  const acc = accountId || authStore.activeAccount(id);
  await pool.release(id, acc).catch(() => { });

  const dir = profileDir(id, acc);
  const cookies = path.join(dir, 'Default', 'Network', 'Cookies');
  for (const f of [cookies, cookies + '-journal', path.join(dir, 'Default', 'Cookies')]) {
    try { fs.rmSync(f, { force: true }); } catch { /* 不存在就算了 */ }
  }

  authStore.markLoggedOut(id, acc);
  catalogs.delete(cacheKey(id, acc));
  try { fs.rmSync(catalogFile(id, acc), { force: true }); } catch { /* ignore */ }
  emit(EV.browserState, { platform: id, running: false });
  emit(EV.authDone, { platform: id, account: undefined, accountId: acc, loggedOut: true });
  info('auth', id + '/' + acc + ' 已退出登录');
  return true;
}

/* ---------------- 清缓存（保留登录） ---------------- */

/** 只删缓存目录，不碰 Cookies / Local Storage / 登录态 */
export async function clearCache(platform: string): Promise<boolean> {
  const id = ensurePlatform(platform);
  const acc = authStore.activeAccount(id);
  await pool.release(id, acc).catch(() => { });
  const dir = profileDir(id, acc);
  const subs = [
    'Default/Cache', 'Default/Code Cache', 'Default/GPUCache', 'Default/ShaderCache',
    'Default/DawnGraphiteCache', 'Default/DawnWebGPUCache', 'Default/Service Worker/CacheStorage',
    'GrShaderCache', 'ShaderCache', 'GPUCache',
  ];
  let removed = 0;
  for (const sub of subs) {
    try {
      const p = path.join(dir, sub);
      if (fs.existsSync(p)) { fs.rmSync(p, { recursive: true, force: true }); removed++; }
    } catch { /* 文件被占用就跳过 */ }
  }
  info('cache', id + ' 清理了 ' + removed + ' 个缓存目录');
  return true;
}

/** 切换当前账号：只改 active，不动 profile */
export async function switchAccount(platform: string, accountId: string): Promise<{ ok: boolean; account?: string; activeAccount?: string }> {
  const id = ensurePlatform(platform);
  if (isTaskBusy(id)) throw new CoreError('BUSY', '这个平台正在刷课，先停止再切换账号');
  const ok = authStore.switchAccount(id, accountId);
  if (!ok) throw new CoreError('NOT_FOUND', '没有这个账号: ' + accountId);
  // 关掉旧会话，避免两个账号的浏览器同时开着抢 profile
  for (const acc of authStore.listAccounts(id).map(a => a.id)) {
    if (acc !== accountId) await pool.release(id, acc).catch(() => { });
  }
  emit(EV.authDone, { platform: id, account: authStore.accountOf(id), accountId });
  info('auth', id + ' 切换到 ' + accountId);
  return { ok: true, account: authStore.accountOf(id), activeAccount: accountId };
}

/* ---------------- 状态 ---------------- */

export async function getStates(): Promise<PlatformState[]> {
  return PLATFORMS.map(p => {
    const account = authStore.activeAccount(p.id);
    const cat = catalogs.get(cacheKey(p.id, account)) || readCache(p.id, account);
    return {
      platform: p.id,
      loggedIn: authStore.isLoggedIn(p.id),
      // 登录时拿不到显示名（登录页没这个元素），退回课表里的账号字段
      account: authStore.accountOf(p.id) || (cat ? cat.account : undefined),
      accounts: authStore.listAccounts(p.id).map(a => ({
        id: a.id,
        // 登录时抓不到显示名时，用课表里的账号字段兜底，别在界面上只显示 "default"
        label: a.label || (a.id === account && cat ? cat.account : undefined),
      })),
      activeAccount: account,
      catalog: cat || undefined,
      catalogAt: cat ? cat.fetchedAt : undefined,
    };
  });
}

export async function getInfo(): Promise<AppInfo> {
  const browser = locateBrowser();
  return {
    version: VERSION,
    node: process.version,
    dataDir: DATA_ROOT,
    browser: browser || null,
    platforms: PLATFORMS.map(p => p.id),
  };
}

export async function shutdown(): Promise<void> {
  await closeAll();
}