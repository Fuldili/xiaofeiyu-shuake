import fs from 'node:fs';
import type { PlatformId, RunState, TaskProgressEvent } from '@cp/shared';
import { EV } from '@cp/shared';
import { CoreError, asCoreError } from './errors';
import { emit } from './events';
import { info, warn } from './log';
import { catalogFile, legacyCatalogFile } from './paths';
import * as pool from './sessionPool';
import * as authStore from './authStore';
import { ADAPTERS } from './registry';
import type { BrowserSession } from './browser/session';
import type { Page } from 'playwright-core';
import { mapLimit } from './util/concurrency';
import { enqueueOp, bumpEpoch, epochOf, opKey, queueIdle } from './platformOps';
import {
  estimateRateKey, liveRemainingSec, planItemSec, planTotalSec,
  type EstimateRateMode,
} from './estimate';
import {
  runCourse as runChaoxing,
  parseNodes, parseCourseProgress, fetchChapterHtml,
  type ChaoxingCourse, type RawNode, type NodeResult,
} from './adapters/chaoxing/runner';
import {
  runCourse as runYuketang,
  fetchChapter as fetchYuketangChapter,
  estimateSeconds as yuketangEstimate,
  type YuketangCourse, type YuketangLeaf,
} from './adapters/yuketang/runner';

/* ============================ 常量 ============================ */

/** cards 接口的版本参数。平台改版时这里会 404，代码里有不带 v 的兜底。 */
const CARDS_VERSION = '2025-0424-1038-3';
const SKIP_TITLE = /测验|测试|考试|作业|问卷|投票/;
/** 每个知识点的页面加载/切换开销（实测 15~20 秒） */
const NODE_OVERHEAD_SEC = 18;
/** 首次选课时逐知识点取 cards 的并发数；4 路足够快，也不会把平台接口打急 */
const SCAN_CONCURRENCY = 4;
/** 文档/PPT 不走上报接口，滚动阅读的固定估计 */
const DOC_TASK_SEC = 25;
/** 扫描结果缓存时间 */
const SCAN_TTL_MS = 5 * 60 * 1000;
/** 一次最多估几门课 */
const ESTIMATE_MAX_COURSES = 3;

/* ============================ 类型 ============================ */

export interface TaskPrefs {
  faceCapture?: 'skip' | 'pause';
  rateMode?: 'auto' | number;
  nodeGapSec?: number;
}

export interface StartOptions {
  platform: PlatformId;
  courseIds: string[];
  maxPerCourse?: number;
  prefs?: TaskPrefs;
  /** 只刷这些知识点（人工指定章节用） */
  onlyKeys?: string[];
}

interface AttachmentInfo {
  type: string;
  dur: number;
  played: number;
  rt?: string;
  fastforward?: string | boolean;
  face: number;
}

interface PlanItem {
  /** chaoxing=knowledgeId，yuketang=leafId */
  key: string;
  title: string;
  remainingSec: number;
  /** 学习通：1x 下未看的视频秒数（雨课堂不填） */
  videoSec?: number;
  /** 学习通：该知识点允许的最高倍速，受 rt / 禁拖动限制（2 或 16） */
  videoCap?: number;
  /** 文档、PPT 等不随倍速变化的固定耗时 */
  fixedSec?: number;
}

interface CourseScan {
  platform: PlatformId;
  courseId: string;
  courseName: string;
  plan: PlanItem[];
  remainingSec: number;
  done: number;
  total: number;
  at: number;
  cx?: ChaoxingCourse;
  yk?: YuketangCourse;
}

/** 一次任务中某门课的实时进度（课时切换、节点完成时更新） */
interface CourseLiveStats {
  done: number;
  total: number;
  planDone: number;
  planTotal: number;
}

/* ============================ 状态 ============================ */

/** 每个平台一个任务槽：学习通刷课的同时，雨课堂也能刷 */
interface Slot {
  controller: AbortController | null;
  paused: boolean;
  state: RunState;
  lastError?: string;
  progress: TaskProgressEvent | null;
  lastOptions: StartOptions | null;
  loopPromise: Promise<void> | null;
  allDone?: boolean;
  remaining?: number;
  humanNotified?: boolean;
  /** 刷课台实时倒计时；任务结束时在 startTask finally 里清理 */
  remainingTimer?: ReturnType<typeof setInterval> | null;
}

const slots = new Map<PlatformId, Slot>();

function slotOf(platform: PlatformId): Slot {
  let s = slots.get(platform);
  if (!s) {
    s = { controller: null, paused: false, state: 'idle', progress: null, lastOptions: null, loopPromise: null };
    slots.set(platform, s);
  }
  return s;
}

/** 兼容旧代码的默认槽（只在没传 platform 时用） */
const legacy = slotOf('chaoxing');

const scans = new Map<string, CourseScan>();
function scanKey(platform: string, account: string, courseId: string): string {
  return platform + '::' + (account || 'default') + '::' + courseId;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

export function getTaskState(platform?: PlatformId): { state: RunState; progress: TaskProgressEvent | null; error?: string } {
  const s = platform ? slotOf(platform) : legacy;
  return { state: s.state, progress: s.progress, error: s.lastError };
}

/** 哪个平台有任务在占浏览器；传 platform 就只看那一个 */
export function isTaskBusy(platform?: PlatformId): boolean {
  if (platform) {
    const s = slots.get(platform);
    return !!s && (s.state === 'running' || s.state === 'paused' || s.state === 'stopping');
  }
  for (const s of slots.values()) {
    if (s.state === 'running' || s.state === 'paused' || s.state === 'stopping') return true;
  }
  return false;
}

/* ============================ 课程定位 ============================ */

function loadCatalog(platform: PlatformId): any {
  const account = authStore.activeAccount(platform);
  const files = [catalogFile(platform, account)];
  if (account === 'default') files.push(legacyCatalogFile(platform));
  for (const f of files) {
    try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '')); } catch { /* 下一个 */ }
  }
  return null;
}

function resolveCourse(platform: PlatformId, courseId: string): CourseScan {
  const cat = loadCatalog(platform);
  const list: any[] = (cat && cat.courses) || [];
  const hit = list.find((c: any) =>
    (c.ref && (String(c.ref.courseid) === String(courseId) || String(c.ref.classroomId) === String(courseId))) ||
    c.id === courseId);

  if (!hit || !hit.ref) {
    throw new CoreError('NOT_FOUND', '课表里找不到课程 ' + courseId, '先在对应平台页刷新一次课表');
  }

  if (platform === 'chaoxing') {
    const cx: ChaoxingCourse = {
      courseid: hit.ref.courseid, clazzid: hit.ref.clazzid, cpi: hit.ref.cpi, name: hit.name,
    };
    return {
      platform, courseId: cx.courseid, courseName: cx.name || '', plan: [], remainingSec: 0,
      done: 0, total: 0, at: 0, cx,
    };
  }

  const yk: YuketangCourse = { classroomId: String(hit.ref.classroomId), name: hit.name };
  return {
    platform, courseId: yk.classroomId, courseName: yk.name || '', plan: [], remainingSec: 0,
    done: 0, total: 0, at: 0, yk,
  };
}

/* ============================ 学习通：预扫描 ============================ */

function cardsUrl(course: ChaoxingCourse, knowledgeId: string, version: string): string {
  let u = 'https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?clazzid=' + course.clazzid +
    '&courseid=' + course.courseid + '&knowledgeid=' + knowledgeId + '&num=0&ut=s&cpi=' + (course.cpi || '');
  if (version) u += '&v=' + version;
  return u + '&mooc2=1&isMicroCourse=false&editorPreview=0';
}

function parseMarg(text: string): AttachmentInfo[] {
  const m = /mArg\s*=\s*(\{[\s\S]*?\});/.exec(text);
  if (!m) return [];
  try {
    const j = JSON.parse(m[1]);
    const list = Array.isArray(j.attachments) ? j.attachments : [];
    return list.map((a: any) => ({
      type: String(a.type || ''),
      dur: Number(a.attDuration) || 0,
      played: Math.round((Number(a.playTime) || 0) / 1000),
      rt: a.property ? a.property.rt : undefined,
      fastforward: a.property ? a.property.fastforward : undefined,
      face: Array.isArray(a.randomFaceCaptureTimeList) ? a.randomFaceCaptureTimeList.length : 0,
    }));
  } catch {
    return [];
  }
}

/** 直接打 cards 接口拿任务点信息，比进页面快 100 倍（实测 50~200ms 一个） */
async function fetchAttachments(session: BrowserSession, page: Page, course: ChaoxingCourse, knowledgeId: string): Promise<AttachmentInfo[]> {
  const headers = { referer: 'https://mooc1.chaoxing.com/mycourse/studentstudy' };
  for (const version of [CARDS_VERSION, '']) {
    const res = await session.requestGet(cardsUrl(course, knowledgeId, version), { headers, timeout: 20000, page });
    if (!res || res.status !== 200) continue;
    const atts = parseMarg(res.text);
    if (atts.length) return atts;
  }
  return [];
}

async function scanChaoxing(session: BrowserSession, base: CourseScan): Promise<CourseScan> {
  const course = base.cx as ChaoxingCourse;
  const page = await session.newPage();
  try {
    const html = await fetchChapterHtml(page, course, course.cpi as string, (level, msg) => {
      if (level !== 'debug') info('scan', msg);
    });
    const nodes = parseNodes(html);
    const prog = parseCourseProgress(html);
    const todo = nodes.filter((n: RawNode) => n.todo && !SKIP_TITLE.test(n.title));

    const plan = await mapLimit(todo, SCAN_CONCURRENCY, async (n): Promise<PlanItem> => {
      const atts = await fetchAttachments(session, page, course, n.knowledgeId);
      let videoSec = 0;
      let docSec = 0;
      for (const a of atts) {
        if (a.type === 'video') {
          videoSec += Math.max(0, a.dur - a.played);
        } else {
          docSec += DOC_TASK_SEC;
        }
      }
      // 与 runner 的 hardCap 保持一致：rt 或禁拖动 → 2x，否则 16x；最终速度取所选倍率与之较小值
      const rtLocked = atts.some(a => a.rt !== undefined && a.rt !== '' && a.rt !== null);
      const noDrag = atts.some(a => a.fastforward === 'false' || a.fastforward === false);
      const item: PlanItem = {
        key: n.knowledgeId,
        title: n.title,
        remainingSec: 0,
        videoSec,
        videoCap: rtLocked || noDrag ? 2 : 16,
        fixedSec: docSec + NODE_OVERHEAD_SEC,
      };
      item.remainingSec = planItemSec(item, 'auto');
      return item;
    });

    const scan: CourseScan = {
      ...base,
      plan,
      remainingSec: planTotalSec(plan, 'auto'),
      done: prog ? prog.done : 0,
      total: prog ? prog.total : nodes.length,
      at: Date.now(),
    };
    scans.set(scanKey(base.platform, session.account, scan.courseId), scan);
    info('scan', base.courseName + ' 待完成 ' + plan.length + ' 个，预计 ' + Math.round(scan.remainingSec / 60) + ' 分钟');
    return scan;
  } finally {
    await session.releasePage(page);
  }
}

async function scanYuketang(session: BrowserSession, base: CourseScan): Promise<CourseScan> {
  const course = base.yk as YuketangCourse;
  const chapter = await fetchYuketangChapter(session, course);
  const plan: PlanItem[] = chapter.pending.map((l: YuketangLeaf) => ({
    key: l.id,
    title: l.name,
    remainingSec: yuketangEstimate(1),
  }));
  const scan: CourseScan = {
    ...base,
    courseName: chapter.courseName || base.courseName,
    plan,
    remainingSec: yuketangEstimate(plan.length),
    done: chapter.doneCount,
    total: chapter.leaves.length,
    at: Date.now(),
  };
    scans.set(scanKey(base.platform, session.account, scan.courseId), scan);
  info('scan', base.courseName + ' 视频 ' + chapter.leaves.length + ' 个，待完成 ' + plan.length + ' 个');
  return scan;
}

async function getScan(session: BrowserSession, base: CourseScan, force = false): Promise<CourseScan> {
  const hit = scans.get(scanKey(base.platform, session.account, base.courseId));
  if (!force && hit && Date.now() - hit.at < SCAN_TTL_MS) return hit;
  return base.platform === 'chaoxing' ? scanChaoxing(session, base) : scanYuketang(session, base);
}

/* ============================ 预估 ============================ */

export interface EstimateCourse {
  courseId: string;
  name: string;
  done: number;
  total: number;
  todo: number;
  remainingSec: number;
}

/** 估算结果缓存与去重：切平台/反复勾选不要在后台重复扫同一批课程 */
const ESTIMATE_RESULT_TTL_MS = 20_000;
const estimateCache = new Map<string, { at: number; result: EstimateResult }>();
const estimateInflight = new Map<string, Promise<EstimateResult>>();
interface EstimateResult { totalSec: number; courses: EstimateCourse[]; skipped?: boolean }
interface EstimateOptions {
  platform: PlatformId;
  courseIds: string[];
  rateMode?: EstimateRateMode;
}

function estimateKey(platform: PlatformId, account: string, courseIds: string[], rateMode?: EstimateRateMode): string {
  const rateKey = platform === 'chaoxing' ? estimateRateKey(rateMode) : '';
  return platform + '|' + account + '|' + rateKey + '|' + [...courseIds].sort().join(',');
}

export function estimateTask(opts: EstimateOptions): Promise<EstimateResult> {
  if (!opts.courseIds || !opts.courseIds.length) return Promise.resolve({ totalSec: 0, courses: [] });
  const account = authStore.activeAccount(opts.platform);
  const rateMode = opts.platform === 'chaoxing' ? opts.rateMode : undefined;
  const key = estimateKey(opts.platform, account, opts.courseIds, rateMode);
  const hit = estimateCache.get(key);
  if (hit && Date.now() - hit.at < ESTIMATE_RESULT_TTL_MS) return Promise.resolve(hit.result);
  const running = estimateInflight.get(key);
  if (running) return running;
  const opK = opKey(opts.platform, account);
  // 用户来选课了，让后台进度同步让位；同平台操作排队，但另一平台完全并行
  bumpEpoch(opK);
  const p = enqueueOp(opK, () => doEstimate({ ...opts, rateMode })).then((result) => {
    estimateCache.set(key, { at: Date.now(), result });
    return result;
  }).finally(() => { estimateInflight.delete(key); });
  estimateInflight.set(key, p);
  return p;
}

async function doEstimate(opts: EstimateOptions): Promise<{ totalSec: number; courses: EstimateCourse[]; skipped?: boolean }> {
  if (!opts.courseIds || !opts.courseIds.length) return { totalSec: 0, courses: [] };
  if (opts.courseIds.length > ESTIMATE_MAX_COURSES) {
    return { totalSec: 0, courses: [], skipped: true };
  }
  const estSlot = slotOf(opts.platform);
  if (estSlot.state === 'running' || estSlot.state === 'stopping') {
    // 同平台在刷课时别再开一个浏览器抢 profile；别的平台可以并行算
    return { totalSec: estSlot.progress ? estSlot.progress.remainingSec : 0, courses: [] };
  }
  info('estimate', opts.platform + ' 开始后台分析 ' + opts.courseIds.length + ' 门课');
  const account = authStore.activeAccount(opts.platform);
  const opK = opKey(opts.platform, account);
  const myEpoch = epochOf(opK);

  const session = await pool.acquire(opts.platform, { headless: true, account });
  try {
    const courses: EstimateCourse[] = [];
    for (const id of opts.courseIds) {
      if (epochOf(opK) !== myEpoch) {
        info('estimate', opts.platform + ' 分析被新的用户操作打断，先让位');
        return { totalSec: 0, courses: [], skipped: true };
      }
      const base = resolveCourse(opts.platform, id);
      const scan = await getScan(session, base);
      const remainingSec = planTotalSec(scan.plan, opts.platform === 'chaoxing' ? opts.rateMode : undefined);
      courses.push({
        courseId: scan.courseId, name: scan.courseName,
        done: scan.done, total: scan.total, todo: scan.plan.length, remainingSec,
      });
    }
    return { totalSec: courses.reduce((s, x) => s + x.remainingSec, 0), courses };
  } catch (e) {
    const err = asCoreError(e);
    const auth = await ADAPTERS[opts.platform].auth(session, { navigate: true }).catch(() => ({ loggedIn: false } as any));
    if (!auth.loggedIn) {
      // 不动账号表：判定失败可能只是这一次没读到，删了账号用户还得重新扫码
      throw new CoreError('NEED_LOGIN', '未登录，请先点「登录」');
    }
    throw err;
  } finally {
    await pool.release(opts.platform, account).catch(() => { });
  }
}

/* ============================ 任务 ============================ */

/** 页面是否停在登录页 / 人机验证页 / 风控提示上，需要用户操作内置浏览器。 */
async function pageNeedsHuman(platform: PlatformId, page: import('playwright-core').Page): Promise<string | null> {
  let url = '';
  try { url = page.url(); } catch { /* ignore */ }
  if (platform === 'chaoxing' && /passport2?\.chaoxing|antispider|showverify|verifycode|captcha|\/login/i.test(url)) {
    return '学习通需要重新登录或完成人机验证';
  }
  if (platform === 'yuketang' && /\/web\?|passport|sso\.yuketang|\/login/i.test(url)) {
    return '雨课堂需要重新扫码登录';
  }
  try {
    const text = await page.evaluate(() => (document.body && document.body.innerText ? document.body.innerText.slice(0, 3000) : ''));
    if (/拖动滑块|滑块验证|安全验证|请完成验证|人机验证|操作异常|请输入验证码/.test(text)) {
      return platform === 'chaoxing' ? '学习通需要完成页面验证' : '雨课堂需要人工确认页面提示';
    }
  } catch { /* 页面可能在导航或已关闭 */ }
  return null;
}

async function detectHumanRequired(session: BrowserSession, platform: PlatformId): Promise<string | null> {
  try {
    for (const page of await session.ownedPages()) {
      const hit = await pageNeedsHuman(platform, page);
      if (hit) return hit;
    }
  } catch { /* ignore */ }
  return null;
}

/** 等到用户在内置浏览器里处理完登录/验证后，页面离开风控/登录状态。 */
async function waitForHumanResolved(session: BrowserSession, platform: PlatformId, signal: AbortSignal): Promise<boolean> {
  const deadline = Date.now() + 15 * 60 * 1000;
  while (!signal.aborted && Date.now() < deadline) {
    if (!(await detectHumanRequired(session, platform))) return true;
    await sleep(2000);
  }
  return false;
}

async function runLoop(sessionRef: { current: BrowserSession }, opts: StartOptions, ctrl: AbortController): Promise<void> {
  const st = slotOf(opts.platform);
  const list: CourseScan[] = [];
  for (const id of opts.courseIds) {
    if (ctrl.signal.aborted) return;
    const base = resolveCourse(opts.platform, id);
    let loaded = false;
    for (let attempt = 0; attempt < 4 && !loaded; attempt++) {
      try {
        list.push(await getScan(sessionRef.current, base));
        loaded = true;
      } catch (e) {
        if (ctrl.signal.aborted) return;
        const msg = asCoreError(e).message;
        let humanMsg: string | null = /验证码|captcha|antispider|人机|滑块|登录态|未登录/i.test(msg) ? msg : null;
        if (!humanMsg) humanMsg = await detectHumanRequired(sessionRef.current, opts.platform).catch(() => null);
        if (humanMsg) {
          st.humanNotified = true;
          emit(EV.taskHuman, { platform: opts.platform, reason: humanMsg });
          emit(EV.taskLog, {
            platform: opts.platform, level: 'warn', at: Date.now(),
            msg: '读取任务点前需要人工处理（' + humanMsg.slice(0, 40) + '），已打开内置浏览器，处理完会自动继续',
          });
          const acc = authStore.activeAccount(opts.platform);
          await pool.release(opts.platform, acc).catch(() => { });
          sessionRef.current = await pool.acquire(opts.platform, { visible: true, headless: false, embedded: true, account: acc });
          const resolved = await waitForHumanResolved(sessionRef.current, opts.platform, ctrl.signal);
          if (!resolved) throw new CoreError('CAPTCHA', '等待人工处理超时：' + humanMsg, '请在浏览器窗口里完成登录/验证后重新开始');
          await sleep(1000);
          await pool.release(opts.platform, acc).catch(() => { });
          sessionRef.current = await pool.acquire(opts.platform, { headless: true, account: acc });
          continue;
        }
        if (attempt >= 2) throw e;
        emit(EV.taskLog, {
          platform: opts.platform, level: 'warn', at: Date.now(),
          msg: '读取任务点中断（' + msg + '），正在重建浏览器后重试 ' + (attempt + 1) + '/3',
        });
        await sleep(1500);
        const acc = authStore.activeAccount(opts.platform);
        await pool.release(opts.platform, acc).catch(() => { });
        sessionRef.current = await pool.acquire(opts.platform, { headless: true, account: acc });
      }
    }
    if (!loaded) return;
  }

  const total = list.reduce((s, x) => s + x.plan.length, 0);
  let done = 0;
  const estimateRateMode = opts.prefs?.rateMode;
  let remaining = list.reduce((s, sc) => s + planTotalSec(sc.plan, estimateRateMode), 0);
  // 当前知识点的预计剩余和开始时间；每秒从总剩余里扣实际流逝的时间
  let activeNodeEstimate = 0;
  let activeNodeStartedAt = 0;
  const currentRemainingSec = (): number => activeNodeStartedAt > 0
    ? liveRemainingSec(remaining, activeNodeEstimate, (Date.now() - activeNodeStartedAt) / 1000)
    : remaining;

  st.progress = {
    platform: opts.platform,
    courseId: list[0] ? list[0].courseId : '',
    courseName: list[0] ? list[0].courseName : '',
    done: 0,
    total,
    current: '准备中',
    remainingSec: Math.round(remaining),
    courseDone: list[0] ? list[0].done : 0,
    courseTotal: list[0] ? list[0].total : 0,
    coursePlanDone: 0,
    coursePlanTotal: list[0] ? list[0].plan.length : 0,
    courseIndex: list.length ? 0 : undefined,
    courseCount: list.length,
  };
  emit(EV.taskProgress, st.progress);

  emit(EV.taskLog, {
    platform: opts.platform, level: 'info', at: Date.now(),
    msg: '开始：' + list.length + ' 门课，' + total + ' 个待完成知识点，预计 ' + Math.round(remaining / 60) + ' 分钟',
  });

  // 一次性把计划列表发给界面：刷课台左边那一列就是它
  emit(EV.taskPlan, {
    platform: opts.platform,
    courseId: list[0] ? list[0].courseId : '',
    courseName: list[0] ? list[0].courseName : '',
    nodes: list.flatMap(s => s.plan.map(p => ({ key: p.key, title: p.title }))),
  });

  if (st.remainingTimer) clearInterval(st.remainingTimer);
  st.remainingTimer = setInterval(() => {
    if (ctrl.signal.aborted || !st.progress) return;
    const next = Math.round(currentRemainingSec());
    if (next === st.progress.remainingSec) return;
    st.progress = { ...st.progress, remainingSec: next };
    emit(EV.taskProgress, st.progress);
  }, 1000);

  let consecutiveFail = 0;
  const courseStats = new Map<string, CourseLiveStats>();
  let currentCourseIndex = 0;

  const finishNode = (scan: CourseScan, key: string, title: string, ok: boolean, reason?: string, points = 0) => {
    if (ok) {
      consecutiveFail = 0;
      if (st.humanNotified) {
        st.humanNotified = false;
        emit(EV.taskHuman, { platform: opts.platform, reason: '' });
      }
    }
    else if (reason !== 'aborted') consecutiveFail++;

    activeNodeEstimate = 0;
    activeNodeStartedAt = 0;
    const p = scan.plan.find(x => x.key === key);
    if (p) remaining = Math.max(0, remaining - planItemSec(p, estimateRateMode));
    done++;
    const live = courseStats.get(scan.courseId) || { done: scan.done, total: scan.total, planDone: 0, planTotal: scan.plan.length };
    if (reason !== 'aborted') live.planDone = Math.min(live.planTotal, live.planDone + 1);
    if (ok && points > 0) live.done = live.total > 0 ? Math.min(live.total, live.done + points) : live.done + points;
    courseStats.set(scan.courseId, live);
    st.progress = {
      platform: opts.platform,
      courseId: scan.courseId,
      courseName: scan.courseName,
      done,
      total,
      current: title,
      remainingSec: Math.round(currentRemainingSec()),
      courseDone: live.done,
      courseTotal: live.total,
      coursePlanDone: live.planDone,
      coursePlanTotal: live.planTotal,
      courseIndex: currentCourseIndex,
      courseCount: list.length,
    };
    emit(EV.taskProgress, st.progress);
    emit(EV.taskNode, { platform: opts.platform, key, title, ok, reason: reason || '' });
    if (ok) scan.plan = scan.plan.filter(x => x.key !== key);

    if (consecutiveFail >= 3 && !ctrl.signal.aborted) {
      st.lastError = '连续 ' + consecutiveFail + ' 个知识点失败，已暂停任务。请检查网络或登录态后重新开始。';
      emit(EV.taskLog, { platform: opts.platform, level: 'error', msg: st.lastError, at: Date.now() });
      ctrl.signal.throwIfAborted?.();
      ctrl.abort();
    }
  };

  let totalScrubbed = 0;
  let finalRemaining = 0;

  for (let courseIndex = 0; courseIndex < list.length; courseIndex++) {
    const scan = list[courseIndex];
    if (ctrl.signal.aborted) break;

    currentCourseIndex = courseIndex;
    const live = courseStats.get(scan.courseId) || { done: scan.done, total: scan.total, planDone: 0, planTotal: scan.plan.length };
    courseStats.set(scan.courseId, live);
    // 进入新课程立刻同步顶部/底部/本门课进度；不能等第一个节点完成才换课程名。
    st.progress = {
      ...(st.progress as TaskProgressEvent),
      platform: opts.platform,
      courseId: scan.courseId,
      courseName: scan.courseName,
      done,
      total,
      current: live.planTotal > 0 ? '准备中' : '本门课待完成任务点已处理完',
      remainingSec: Math.round(currentRemainingSec()),
      video: undefined,
      courseDone: live.done,
      courseTotal: live.total,
      coursePlanDone: live.planDone,
      coursePlanTotal: live.planTotal,
      courseIndex,
      courseCount: list.length,
    };
    emit(EV.taskProgress, st.progress);

    for (let attempt = 0; ; attempt++) {
      if (ctrl.signal.aborted) break;
      try {
        if (scan.platform === 'chaoxing') {
          const res = await runChaoxing(sessionRef.current, scan.cx as ChaoxingCourse, {
            max: opts.maxPerCourse,
            signal: ctrl.signal,
            onLog: (level, msg) => emit(EV.taskLog, { platform: opts.platform, level, msg, at: Date.now() }),
            onNodeStart: (node) => {
              const p = scan.plan.find(x => x.key === node.knowledgeId);
              activeNodeEstimate = p ? planItemSec(p, estimateRateMode) : 0;
              activeNodeStartedAt = p ? Date.now() : 0;
              if (!st.progress) return;
              st.progress = {
                ...st.progress, current: node.title || node.knowledgeId, video: undefined,
                remainingSec: Math.round(currentRemainingSec()),
              };
              emit(EV.taskProgress, st.progress);
            },
            onVideoTick: (v) => {
              if (!st.progress) return;
              st.progress = { ...st.progress, video: v, remainingSec: Math.round(currentRemainingSec()) };
              emit(EV.taskProgress, st.progress);
            },
            rateMode: opts.prefs?.rateMode,
            onlyKeys: opts.onlyKeys,
            nodeGapMs: opts.prefs?.nodeGapSec ? [opts.prefs.nodeGapSec * 1000, opts.prefs.nodeGapSec * 1000 + 1000] : undefined,
            onNodeFinished: (node: RawNode, result: NodeResult) => {
              const credited = result.ok
                ? (result.detail || []).filter(v => v.ok && v.reason !== 'already').length + (result.docs || 0)
                : 0;
              finishNode(scan, node.knowledgeId, node.title || node.knowledgeId, result.ok, result.reason, credited);
              if (result.reason === 'face-capture' && opts.prefs?.faceCapture === 'pause' && !ctrl.signal.aborted) {
                st.lastError = '遇到人脸抓拍任务点，已暂停。处理完再点继续。';
                st.paused = true;
                ctrl.abort();
                emit(EV.taskLog, { platform: opts.platform, level: 'error', msg: st.lastError, at: Date.now() });
              }
            },
          });

        } else {
          await runYuketang(sessionRef.current, scan.yk as YuketangCourse, {
            max: opts.maxPerCourse,
            signal: ctrl.signal,
            onLog: (level, msg) => emit(EV.taskLog, { platform: opts.platform, level, msg, at: Date.now() }),
            onNodeStart: (n) => {
              const p = scan.plan.find(x => x.key === n.leafId);
              activeNodeEstimate = p ? planItemSec(p, estimateRateMode) : 0;
              activeNodeStartedAt = p ? Date.now() : 0;
              if (!st.progress) return;
              st.progress = {
                ...st.progress, current: n.title || n.leafId, video: undefined,
                remainingSec: Math.round(currentRemainingSec()),
              };
              emit(EV.taskProgress, st.progress);
            },
            onVideoTick: (v) => {
              if (!st.progress) return;
              st.progress = { ...st.progress, video: v, remainingSec: Math.round(currentRemainingSec()) };
              emit(EV.taskProgress, st.progress);
            },
            nodeGapMs: opts.prefs?.nodeGapSec ? [opts.prefs.nodeGapSec * 1000, opts.prefs.nodeGapSec * 1000 + 1000] : undefined,
            onNodeFinished: (leaf, ok, reason) => {
              finishNode(scan, leaf.id, leaf.name || leaf.id, ok, reason, ok ? 1 : 0);
            },
          });
        }
        break;
      } catch (e) {
        if (ctrl.signal.aborted) break;
        const msg = asCoreError(e).message;
        if (attempt >= 3) throw e;

        // 验证码 / 登录态失效 / 风控页：切到可见的内置浏览器，等用户处理完再接着刷
        let humanMsg: string | null = /验证码|captcha|antispider|人机|滑块|登录态|未登录/i.test(msg) ? msg : null;
        if (!humanMsg) humanMsg = await detectHumanRequired(sessionRef.current, opts.platform).catch(() => null);
        if (humanMsg) {
          st.humanNotified = true;
          emit(EV.taskHuman, { platform: opts.platform, reason: humanMsg });
          emit(EV.taskLog, {
            platform: opts.platform, level: 'warn', at: Date.now(),
            msg: '检测到需要人工处理（' + humanMsg.slice(0, 40) + '），已打开内置浏览器，处理完会自动继续',
          });
          try {
            const acc = authStore.activeAccount(opts.platform);
            await pool.release(opts.platform, acc).catch(() => { });
            sessionRef.current = await pool.acquire(opts.platform, { visible: true, headless: false, embedded: true, account: acc });
            const resolved = await waitForHumanResolved(sessionRef.current, opts.platform, ctrl.signal);
            if (!resolved) throw new CoreError('CAPTCHA', '等待人工处理超时：' + humanMsg, '请在浏览器窗口里完成登录/验证后重新开始');
            await sleep(1000);
            await pool.release(opts.platform, acc).catch(() => { });
            sessionRef.current = await pool.acquire(opts.platform, { headless: true, account: acc });
            emit(EV.taskLog, { platform: opts.platform, level: 'info', at: Date.now(), msg: '人工处理已完成，继续刷课' });
            continue;
          } catch (he) {
            if (ctrl.signal.aborted) break;
            emit(EV.taskLog, { platform: opts.platform, level: 'error', msg: '处理人工验证失败：' + asCoreError(he).message, at: Date.now() });
            throw he;
          }
        }

        emit(EV.taskLog, {
          platform: opts.platform, level: 'warn', at: Date.now(),
          msg: '课程任务中断（' + msg + '），正在重建浏览器后重试 ' + (attempt + 1) + '/3',
        });
        await sleep(2000);
        const account = authStore.activeAccount(opts.platform);
        await pool.release(opts.platform, account).catch(() => { });
        sessionRef.current = await pool.acquire(opts.platform, { headless: true, account });
      }
    }
  }

  // ===== 收尾自检：把"还有没刷到的视频任务点"找出来补刷 =====
  if (!ctrl.signal.aborted && opts.platform === 'chaoxing') {
    emit(EV.taskLog, { platform: opts.platform, level: 'info', at: Date.now(), msg: '全部课程跑完，开始自检任务点…' });
    try {
      const { listPendingVideoNodes } = await import('./adapters/chaoxing/runner');
      for (let ci = 0; ci < list.length; ci++) {
        const sc = list[ci];
        if (ctrl.signal.aborted) break;
        const cpi = String((sc.cx as any)?.cpi || '');
        const pending = await listPendingVideoNodes(sessionRef.current, sc.cx as ChaoxingCourse, cpi, (level, msg) => emit(EV.taskLog, { platform: opts.platform, level, msg, at: Date.now() }));
        if (!pending.length) {
          emit(EV.taskLog, { platform: opts.platform, level: 'info', at: Date.now(), msg: '自检：' + sc.courseName + ' 视频任务点都已完成' });
          continue;
        }
        emit(EV.taskLog, {
          platform: opts.platform, level: 'warn', at: Date.now(),
          msg: '自检：' + sc.courseName + ' 还有 ' + pending.length + ' 个知识点的视频没刷到，补刷一遍',
        });
        totalScrubbed += pending.length;
        const live = courseStats.get(sc.courseId) || { done: sc.done, total: sc.total, planDone: 0, planTotal: sc.plan.length };
        const selfTotal = opts.maxPerCourse ? Math.min(pending.length, opts.maxPerCourse) : pending.length;
        let selfDone = 0;
        currentCourseIndex = ci;
        st.progress = {
          ...(st.progress as TaskProgressEvent),
          platform: opts.platform, courseId: sc.courseId, courseName: sc.courseName,
          current: '自检补刷', video: undefined,
          courseDone: live.done, courseTotal: live.total,
          coursePlanDone: 0, coursePlanTotal: selfTotal,
          courseIndex: ci, courseCount: list.length,
          remainingSec: Math.round(currentRemainingSec()),
        };
        emit(EV.taskProgress, st.progress);
        await runChaoxing(sessionRef.current, sc.cx as ChaoxingCourse, {
          signal: ctrl.signal,
          max: opts.maxPerCourse,
          onlyKeys: pending,
          onLog: (level, msg) => emit(EV.taskLog, { platform: opts.platform, level, msg, at: Date.now() }),
          onNodeFinished: (node, result) => {
            if (result.reason !== 'aborted') selfDone++;
            if (result.ok) {
              const credited = (result.detail || []).filter(v => v.ok && v.reason !== 'already').length + (result.docs || 0);
              live.done = live.total > 0 ? Math.min(live.total, live.done + credited) : live.done + credited;
            }
            if (st.progress && st.progress.courseId === sc.courseId) {
              st.progress = {
                ...st.progress,
                courseDone: live.done, coursePlanDone: Math.min(selfTotal, selfDone),
                current: node.title || node.knowledgeId, video: undefined,
              };
              emit(EV.taskProgress, st.progress);
            }
          },
          rateMode: 2,
        }).catch(() => { });
        const again = await listPendingVideoNodes(sessionRef.current, sc.cx as ChaoxingCourse, cpi, () => { }).catch(() => [] as string[]);
        finalRemaining += again.length;
        emit(EV.taskLog, {
          platform: opts.platform, level: again.length ? 'warn' : 'info', at: Date.now(),
          msg: '自检：补刷后仍未完成 ' + again.length + ' 个视频知识点' + (again.length ? '（可能被限制或要人工处理）' : '，全部搞定'),
        });
      }
    } catch (e) {
      emit(EV.taskLog, { platform: opts.platform, level: 'warn', at: Date.now(), msg: '自检失败：' + asCoreError(e).message });
    }
    emit(EV.taskLog, {
      platform: opts.platform, level: 'info', at: Date.now(),
      msg: finalRemaining === 0 ? '刷课完成，所有视频任务点都已确认' : '刷课结束，仍有 ' + finalRemaining + ' 个视频知识点未完成',
    });
    st.allDone = finalRemaining === 0;
    st.remaining = finalRemaining;
  }

  // 雨课堂：同样做一遍收尾自检（按 leaf 进度补刷）
  if (!ctrl.signal.aborted && opts.platform === 'yuketang') {
    emit(EV.taskLog, { platform: opts.platform, level: 'info', at: Date.now(), msg: '全部课程跑完，开始自检视频进度…' });
    try {
      const { fetchChapter, runCourse } = await import('./adapters/yuketang/runner');
      for (let ci = 0; ci < list.length; ci++) {
        const sc = list[ci];
        if (ctrl.signal.aborted) break;
        const ch = await fetchChapter(sessionRef.current, { classroomId: String((sc.yk as any)?.classroomId || sc.courseId), name: sc.courseName });
        const todo = ch.leaves.filter(l => l.progress < 0.9);
        if (!todo.length) {
          emit(EV.taskLog, { platform: opts.platform, level: 'info', at: Date.now(), msg: '自检：' + sc.courseName + ' 视频都已完成' });
          continue;
        }
        emit(EV.taskLog, {
          platform: opts.platform, level: 'warn', at: Date.now(),
          msg: '自检：' + sc.courseName + ' 还有 ' + todo.length + ' 个视频没完成，补刷一遍',
        });
        const live = courseStats.get(sc.courseId) || { done: sc.done, total: sc.total, planDone: 0, planTotal: sc.plan.length };
        const selfTotal = opts.maxPerCourse ? Math.min(todo.length, opts.maxPerCourse) : todo.length;
        let selfDone = 0;
        currentCourseIndex = ci;
        st.progress = {
          ...(st.progress as TaskProgressEvent),
          platform: opts.platform, courseId: sc.courseId, courseName: sc.courseName,
          current: '自检补刷', video: undefined,
          courseDone: live.done, courseTotal: live.total,
          coursePlanDone: 0, coursePlanTotal: selfTotal,
          courseIndex: ci, courseCount: list.length,
          remainingSec: Math.round(currentRemainingSec()),
        };
        emit(EV.taskProgress, st.progress);
        await runCourse(sessionRef.current, { classroomId: String((sc.yk as any)?.classroomId || sc.courseId), name: sc.courseName }, {
          signal: ctrl.signal,
          max: opts.maxPerCourse,
          onLog: (level: any, msg: any) => emit(EV.taskLog, { platform: opts.platform, level, msg, at: Date.now() }),
          onNodeFinished: (leaf, ok, reason) => {
            if (reason !== 'aborted') selfDone++;
            if (ok) live.done = live.total > 0 ? Math.min(live.total, live.done + 1) : live.done + 1;
            if (st.progress && st.progress.courseId === sc.courseId) {
              st.progress = {
                ...st.progress,
                courseDone: live.done, coursePlanDone: Math.min(selfTotal, selfDone),
                current: leaf.name || leaf.id, video: undefined,
              };
              emit(EV.taskProgress, st.progress);
            }
          },
        }).catch(() => { });
        const after = await fetchChapter(sessionRef.current, { classroomId: String((sc.yk as any)?.classroomId || sc.courseId), name: sc.courseName }).catch(() => null);
        const left = after ? after.leaves.filter(l => l.progress < 0.9).length : 0;
        finalRemaining += left;
        emit(EV.taskLog, {
          platform: opts.platform, level: left ? 'warn' : 'info', at: Date.now(),
          msg: '自检：补刷后还剩 ' + left + ' 个视频未完成',
        });
      }
    } catch (e) {
      emit(EV.taskLog, { platform: opts.platform, level: 'warn', at: Date.now(), msg: '自检失败：' + asCoreError(e).message });
    }
    st.allDone = finalRemaining === 0;
    st.remaining = finalRemaining;
  }
}

export async function startTask(opts: StartOptions): Promise<void> {
  const st = slotOf(opts.platform);
  // 只挡同平台：学习通在刷的时候，雨课堂可以另开一个任务
  if (st.state === 'running' || st.state === 'stopping') {
    throw new CoreError('BUSY', opts.platform + ' 已有任务在跑', '先停止它再开始');
  }
  if (!opts.courseIds || !opts.courseIds.length) {
    throw new CoreError('PLATFORM', '还没选课程');
  }
  if (opts.platform !== 'chaoxing' && opts.platform !== 'yuketang') {
    throw new CoreError('PLATFORM', '未知平台');
  }

  st.lastOptions = { ...opts, courseIds: [...opts.courseIds] };
  st.paused = false;
  st.lastError = undefined;
  st.progress = null;
  st.humanNotified = false;

  // 同平台的后台操作（进度同步/估算）先收尾；让长同步尽快让位，另一个平台的任务不会互相等
  const opK = opKey(opts.platform, authStore.activeAccount(opts.platform));
  bumpEpoch(opK);
  await queueIdle(opK);

  const session = await pool.acquire(opts.platform, { headless: true, account: authStore.activeAccount(opts.platform) });
  const auth = await ADAPTERS[opts.platform].auth(session, { navigate: true }).catch(() => ({ loggedIn: false } as any));
  if (!auth.loggedIn) {
    await pool.release(opts.platform, authStore.activeAccount(opts.platform)).catch(() => { });
    throw new CoreError('NEED_LOGIN', '未登录，请先点「登录」', '在弹出的窗口里登录一次，登录态会保存在本机');
  }
  authStore.markLoggedIn(opts.platform, auth.account);

  st.controller = new AbortController();
  const ctrl = st.controller;
  st.state = 'running';
  emit(EV.taskState, { state: st.state, platform: opts.platform });


  const sessionRef = { current: session };
  const snapshot = st.lastOptions;
  const platform = opts.platform;

  // 第 2 层兜底：每 30 秒确认浏览器还活着。连续两次判定断开才重建，
  // 免得阶段切换（会话被释放）时误报"浏览器已断开"。
  let deadHits = 0;
  const watchdog = setInterval(() => {
    if (ctrl.signal.aborted) return;
    const living = pool.get(platform, authStore.activeAccount(platform));
    if (!living || living.isClosed) { deadHits = 0; return; }
    const browser = living.ctx.browser();
    if (browser && browser.isConnected()) { deadHits = 0; return; }
    deadHits++;
    if (deadHits < 2) {
      emit(EV.taskLog, { platform: opts.platform, level: 'warn', msg: '浏览器连接有点异常，再确认一次…', at: Date.now() });
      return;
    }
    deadHits = 0;
    emit(EV.taskLog, { platform: opts.platform, level: 'warn', msg: '浏览器确实断开了，正在重建…', at: Date.now() });
    void (async () => {
      try {
        await pool.release(platform, authStore.activeAccount(platform)).catch(() => { });
        sessionRef.current = await pool.acquire(platform, { headless: true, account: authStore.activeAccount(platform) });
      } catch (e) {
        emit(EV.taskLog, { platform: opts.platform, level: 'error', msg: '重建浏览器失败: ' + asCoreError(e).message, at: Date.now() });
      }
    })();
  }, 30000);

  st.loopPromise = (async () => {
    try {
      await runLoop(sessionRef, snapshot, ctrl);
      if (ctrl.signal.aborted) st.state = st.paused ? 'paused' : (st.lastError ? 'failed' : 'idle');
      else st.state = 'done';
    } catch (e) {
      const err = asCoreError(e);
      if (err.code === 'NEED_LOGIN') warn('task', '运行中判定未登录（账号记录保留）');
      if (ctrl.signal.aborted) {
        st.state = st.paused ? 'paused' : (st.lastError ? 'failed' : 'idle');
      } else {
        st.state = 'failed';
        st.lastError = err.message;
      }
      emit(EV.taskLog, { platform: opts.platform, level: 'error', msg: err.message, at: Date.now() });
      warn('task', '任务异常: ' + err.message);
    } finally {
      clearInterval(watchdog);
      if (st.remainingTimer) {
        clearInterval(st.remainingTimer);
        st.remainingTimer = null;
      }
      await pool.release(platform, authStore.activeAccount(platform)).catch(() => { });
      st.loopPromise = null;
      // 结束事件带上自检结论，界面据此弹"刷完了"
      emit(EV.taskState, {
        state: st.state,
        error: st.lastError,
        platform: opts.platform,
        allDone: st.state === 'done' ? (st.remaining ?? 0) === 0 : undefined,
        remaining: st.remaining,
      });
      info('task', platform + ' 结束 state=' + st.state + (st.lastError ? ' error=' + st.lastError : ''));
    }
  })();
}

export async function pauseTask(platform: PlatformId): Promise<void> {
  const st = slotOf(platform);
  if (!st.controller || st.state !== 'running') {
    throw new CoreError('PLATFORM', '当前没有在跑的任务');
  }
  st.paused = true;
  st.state = 'paused';
  st.controller.abort();
  emit(EV.taskLog, { platform, level: 'warn', msg: '已暂停，继续时会重新扫描进度', at: Date.now() });
  emit(EV.taskState, { state: st.state, platform });
  info('task', platform + ' 已暂停');
}

export async function resumeTask(platform: PlatformId): Promise<void> {
  const st = slotOf(platform);
  if (st.state !== 'paused' || !st.lastOptions) {
    throw new CoreError('PLATFORM', '当前没有暂停中的任务');
  }
  const opts = st.lastOptions;
  if (st.loopPromise) await st.loopPromise.catch(() => { });
  await startTask(opts);
}

export async function stopTask(platform: PlatformId): Promise<void> {
  const st = slotOf(platform);
  if (!st.controller || (st.state !== 'running' && st.state !== 'paused')) {
    st.state = 'idle';
    emit(EV.taskState, { state: st.state, platform });
    return;
  }
  st.state = 'stopping';
  emit(EV.taskState, { state: st.state, platform });
  st.paused = false;
  st.controller.abort();

  // goto 最长 90s，超时前主动关浏览器，保证「停止」是秒停
  const killer = setTimeout(() => { void pool.release(platform, authStore.activeAccount(platform)).catch(() => { }); }, 2500);
  try {
    if (st.loopPromise) await st.loopPromise.catch(() => { });
  } finally {
    clearTimeout(killer);
  }
  await sleep(200);
  st.state = 'idle';
  emit(EV.taskState, { state: st.state, platform });
  info('task', platform + ' 已停止');
}
