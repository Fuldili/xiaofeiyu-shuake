import fs from 'node:fs';
import type { AppInfo, Catalog, PlatformId, PlatformState, UpdateAsset, UpdateInfo } from '@cp/shared';
import { EV, PLATFORMS } from '@cp/shared';
import { ADAPTERS } from './registry';
import { CoreError } from './errors';
import { info, warn } from './log';
import { DATA_ROOT, catalogFile, legacyCatalogFile, ensureDirs } from './paths';
import * as pool from './sessionPool';
import * as authStore from './authStore';
import { isTaskBusy } from './task';
import type { BrowserSession } from './browser/session';
import type { Page } from 'playwright-core';
import { callHost, logHostFailure } from './hostBridge';
import { enqueueOp, bumpEpoch, epochOf, opKey, queueIdle } from './platformOps';

// 事件总线挪到 events.ts，这里保留同名导出，老调用方不用改
import { emit } from './events';
export { emit, onEvent } from './events';
// 任务控制器
export {
  startTask, stopTask, pauseTask, resumeTask, jumpTask, retryManualSkipped, getTaskState, estimateTask, isTaskBusy,
} from './task';
export type { StartOptions, EstimateCourse } from './task';

export const VERSION = process.env.CP_APP_VERSION || '1.0.18';

const catalogs = new Map<string, Catalog>();
const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const LOGIN_AUTH_COOKIES: Record<PlatformId, string[]> = {
  chaoxing: ['_uid', 'SESSID', 'UID'],
  yuketang: ['sessionid'],
};

/** 登录前清掉可能残留的旧认证 Cookie，避免把过期登录误判成刚登录成功。 */
async function clearStaleAuthCookies(session: BrowserSession, platform: PlatformId, page: Page): Promise<void> {
  const names = LOGIN_AUTH_COOKIES[platform] || [];
  if (!names.length) return;
  const removed = await session.deleteCookiesByName(names, page).catch(() => 0);
  if (removed) info('login', platform + ' 清理旧登录 Cookie ' + removed + ' 个');
}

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
  const id = ensurePlatform(platform);
  const account = authStore.activeAccount(id);
  const opK = opKey(id, account);
  bumpEpoch(opK);
  await queueIdle(opK);
  await pool.release(id, account);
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
  // 登录中：内置引擎只有一个宿主页面，这时候去拉课表会把扫码页顶掉
  if (loginInFlight.has(id)) {
    const cached = getCachedCatalog(id, opts.account || authStore.activeAccount(id));
    if (cached) return cached;
    throw new CoreError('BUSY', '正在登录，稍等几秒再刷新课表', '等扫码完成后再点刷新');
  }
  const account = opts.account || authStore.activeAccount(id);
  const opK = opKey(id, account);
  bumpEpoch(opK);
  return enqueueOp(opK, async () => {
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
  });
}

export function getCachedCatalog(platform: string, account?: string): Catalog | null {
  const id = ensurePlatform(platform);
  const acc = account || authStore.activeAccount(id);
  return catalogs.get(cacheKey(id, acc)) || readCache(id, acc);
}

/* ---------------- 登录 ---------------- */

/** 正在登录的平台：这段时间内其它操作不能去导航同一个页面（内置引擎只有一个宿主页） */
const loginInFlight = new Set<PlatformId>();
const loginCancelled = new Set<PlatformId>();

export function isLoggingIn(platform: string): boolean {
  return loginInFlight.has(platform as PlatformId);
}

/** 用户关闭登录窗口或在主界面点取消时调用；不传平台表示取消全部正在登录的平台。 */
export function cancelLogin(platform?: string): boolean {
  if (platform) {
    const id = ensurePlatform(platform);
    if (!loginInFlight.has(id)) return false;
    loginCancelled.add(id);
    return true;
  }
  let any = false;
  for (const id of loginInFlight) { loginCancelled.add(id); any = true; }
  return any;
}

export async function login(platform: string, opts: { timeoutMs?: number; account?: string } = {}): Promise<{ loggedIn: boolean; account?: string; accountId?: string }> {
  const id = ensurePlatform(platform);
  const accountId = opts.account || (authStore.isLoggedIn(id) ? authStore.activeAccount(id) : 'default');
  const opK = opKey(id, accountId);
  loginCancelled.delete(id);
  loginInFlight.add(id);
  bumpEpoch(opK);
  try {
    return await enqueueOp(opK, () => loginInner(id, opts));
  } catch (e) {
    // 任何登录异常都要把可见宿主窗口藏起来，别留下关不掉的空白窗口
    await pool.release(id, accountId).catch(() => { });
    try {
      process.stdout.write(JSON.stringify({ type: 'host', id: Math.floor(Math.random() * 1e6), action: 'visible', platform: id, account: accountId, visible: false }) + '\n');
    } catch { /* ignore */ }
    emit(EV.browserState, { platform: id, running: false });
    throw e;
  } finally {
    loginCancelled.delete(id);
    loginInFlight.delete(id);
  }
}

/** 登录页最多重试一次；失败时给出可读错误，而不是留一个白框让用户干等。 */
async function openLoginPage(page: import('playwright-core').Page, url: string): Promise<void> {
  let last: unknown;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      return;
    } catch (e) {
      last = e;
      if (attempt === 0) await sleep(1000);
    }
  }
  warn('login', '登录页加载失败：' + String((last as Error)?.message || last).slice(0, 180));
  throw new CoreError('PLATFORM', '登录页加载失败，请检查网络后重试');
}

async function loginInner(id: PlatformId, opts: { timeoutMs?: number; account?: string }): Promise<{ loggedIn: boolean; account?: string; accountId?: string }> {
  // 只挡同平台：学习通在刷课的时候，雨课堂照样可以登录
  if (isTaskBusy(id)) throw new CoreError('BUSY', '这个平台正在刷课，先停止再登录');
  const adapter = ADAPTERS[id];
  const accountId = opts.account || (authStore.isLoggedIn(id) ? authStore.activeAccount(id) : 'default');
  // 登录必须 headed：用户要扫码
  const session = await pool.acquire(id, { visible: true, headless: false, account: accountId });
  emit(EV.browserState, { platform: id, running: true });

  if (loginCancelled.has(id)) throw new CoreError('LOGIN_CANCELLED', '已取消登录');
  const page = await session.page();
  await clearStaleAuthCookies(session, id, page);
  if (loginCancelled.has(id)) throw new CoreError('LOGIN_CANCELLED', '已取消登录');
  await openLoginPage(page, adapter.meta.loginUrl);
  info('login', id + ' 等待登录…');

  const deadline = Date.now() + (opts.timeoutMs ?? 300000);
  while (Date.now() < deadline) {
    await sleep(1500);
    if (loginCancelled.has(id)) throw new CoreError('LOGIN_CANCELLED', '已取消登录');
    const state = await adapter.auth(session, { navigate: false, page }).catch(() => ({ loggedIn: false } as any));
    if (state.loggedIn) {
      if (loginCancelled.has(id)) throw new CoreError('LOGIN_CANCELLED', '已取消登录');
      info('login', id + ' 检测到登录，正在复核…');
      // 多等一会再关，确保 cookie 落盘
      await sleep(2000);
      await pool.release(id, accountId);
      emit(EV.browserState, { platform: id, running: false });

      // 关掉可见窗口后，用同一个 partition 重新打开复核一遍：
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
      if (loginCancelled.has(id)) throw new CoreError('LOGIN_CANCELLED', '已取消登录');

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

/** 读 GitHub 最新 release，和本地版本比一下 */
export async function checkUpdate(): Promise<UpdateInfo> {
  const url = process.env.CP_UPDATE_API || ('https://api.github.com/repos/' + REPO_OWNER + '/' + REPO_NAME + '/releases/latest');
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 12000);
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { 'user-agent': 'xiaofeiyu', accept: 'application/vnd.github+json' },
      signal: ac.signal,
    });
  } catch {
    clearTimeout(timer);
    throw new CoreError('INTERNAL', '连不上 GitHub（12 秒超时）', '国内网络通常访问不了 api.github.com，开代理再试，或直接去 Releases 页手动下载');
  }
  clearTimeout(timer);
  if (!res.ok) {
    // 403 多半是共享 IP 撞了接口限流，或者被网络中间层挡了
    const hint = res.status === 403
      ? 'GitHub 接口限流或被网络拦截（403），直接用浏览器打开 Releases 页下载即可'
      : '如果一直失败，直接去 Releases 页手动下载新版本';
    throw new CoreError('INTERNAL', '检查更新失败（HTTP ' + res.status + '）', hint);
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
  const assets: UpdateAsset[] = (Array.isArray(j.assets) ? j.assets : [])
    .filter((a: any) => a && typeof a.browser_download_url === 'string' && /\.(exe|zip)$/i.test(String(a.name || '')))
    .map((a: any) => ({
      name: String(a.name || ''), size: Number(a.size) || 0, url: String(a.browser_download_url),
      digest: typeof a.digest === 'string' ? a.digest : undefined,
    }));
  const score = (name: string) => {
    let s = 0;
    if (/\.exe$/i.test(name)) s += 100;
    if (/xiaofeiyu/i.test(name)) s += 20;
    if (/win|x64|portable/i.test(name)) s += 10;
    return s;
  };
  assets.sort((a, b) => score(b.name) - score(a.name));
  return {
    current: VERSION,
    latest: latest || VERSION,
    hasUpdate: !!latest && cmp(latest, VERSION) > 0,
    url: String(j.html_url || 'https://github.com/' + REPO_OWNER + '/' + REPO_NAME + '/releases'),
    notes: String(j.body || '').slice(0, 2000),
    assets,
    asset: assets[0] || null,
  };
}

/* ---------------- 章节 / 知识点列表 ---------------- */

/** 列出某门课的章节（学习通用章节树，雨课堂用 leaf 列表），供"人工指定章节"用 */
export async function listChapters(platform: string, opts: { courseId?: string } = {}): Promise<Array<{ key: string; title: string; done: boolean }>> {
  const id = ensurePlatform(platform);
  const account = authStore.activeAccount(id);
  return enqueueOp(opKey(id, account), async () => {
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
      await session.releasePage(page);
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
  });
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
  const opK = opKey(id, account);
  const myEpoch = epochOf(opK);
  return enqueueOp(opK, async () => {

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
      if (scanned >= limit || isTaskBusy(id) || epochOf(opK) !== myEpoch) break;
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
    if (page) await session.releasePage(page);
    await pool.release(id, account).catch(() => { });
  }
  return { scanned, updated };
  });
}

/* ---------------- 退出登录 / 切换账号 ---------------- */

/** 退出账号：清掉这个账号的内置浏览器 partition（Cookie / LocalStorage / 缓存），再删账号记录。 */
export async function logout(platform: string, accountId?: string): Promise<boolean> {
  const id = ensurePlatform(platform);
  const acc = accountId || authStore.activeAccount(id);
  const opK = opKey(id, acc);
  bumpEpoch(opK);
  await queueIdle(opK);
  await pool.release(id, acc).catch(() => { });
  try {
    await callHost('clearPartition', { platform: id, account: acc, scope: 'all' });
  } catch (e) {
    logHostFailure('clearPartition', e);
    throw new CoreError('INTERNAL', '清理内置浏览器登录态失败', '关掉软件重试；Cookie 还留在本机，账号记录没有删除');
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
  const opK = opKey(id, acc);
  bumpEpoch(opK);
  await queueIdle(opK);
  await pool.release(id, acc).catch(() => { });
  await callHost('clearPartition', { platform: id, account: acc, scope: 'cache' }).catch(e => logHostFailure('clearCache', e));
  info('cache', id + ' 已清理内置浏览器缓存');
  return true;
}

/** 切换当前账号：只改 active 指向，不动其它账号的登录态 */
export async function switchAccount(platform: string, accountId: string): Promise<{ ok: boolean; account?: string; activeAccount?: string }> {
  const id = ensurePlatform(platform);
  if (isTaskBusy(id)) throw new CoreError('BUSY', '这个平台正在刷课，先停止再切换账号');
  const accounts = authStore.listAccounts(id).map(a => a.id);
  for (const acc of new Set([...accounts, accountId, authStore.activeAccount(id)])) {
    const opK = opKey(id, acc);
    bumpEpoch(opK);
    await queueIdle(opK);
  }
  const ok = authStore.switchAccount(id, accountId);
  if (!ok) throw new CoreError('NOT_FOUND', '没有这个账号: ' + accountId);
  // 关掉旧会话，当前只保留一个活动账号的会话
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
  return {
    version: VERSION,
    node: process.version,
    dataDir: DATA_ROOT,
    platforms: PLATFORMS.map(p => p.id),
  };
}

export async function shutdown(): Promise<void> {
  await closeAll();
}
