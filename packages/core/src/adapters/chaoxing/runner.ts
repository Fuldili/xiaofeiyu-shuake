import fs from 'node:fs';
import type { Frame, Page } from 'playwright-core';
import type { BrowserSession } from '../../browser/session';
import { CoreError } from '../../errors';
import { catalogFile } from '../../paths';
import { log as writeLog } from '../../log';

/** 用户在其他设备进入章节页时，学习通会把旧页面推到 monitor_temp 警告页或首页。 */
const REMOTE_USE_RE = /detect\.chaoxing\.com\/api\/monitor_?temp|i\.mooc\.chaoxing\.com\/space\/index/i;
export function isRemoteUseUrl(url: string): boolean { return REMOTE_USE_RE.test(String(url || '')); }
function remoteUseError(): CoreError {
  return new CoreError('REMOTE_USE', '检测到用户正在使用学习通，暂停刷课');
}

/** 页面落到登录/风控页时抛 CAPTCHA，让任务层切可见窗口等用户处理。 */
async function assertPageUsable(page: Page): Promise<void> {
  let url = '';
  try { url = page.url(); } catch { /* ignore */ }
  if (isRemoteUseUrl(url)) throw remoteUseError();
  if (/passport2?\.chaoxing|antispider|showverify|verifycode|captcha|\/login/i.test(url)) {
    throw new CoreError('CAPTCHA', '学习通需要重新登录或完成人机验证', '请在弹出的内置浏览器窗口里完成');
  }
  let text = '';
  try { text = await page.locator('body').innerText({ timeout: 1500 }); } catch { /* ignore */ }
  if (/拖动滑块|滑块验证|安全验证|请完成验证|人机验证|操作异常|请输入验证码/.test(text.slice(0, 3000))) {
    throw new CoreError('CAPTCHA', '学习通当前页面需要人工验证', '请在弹出的内置浏览器窗口里完成');
  }
}

/* ============================ 类型 ============================ */

export interface ChaoxingCourse {
  courseid: string;
  clazzid: string;
  /** 不传就从课表缓存里找；再不行从 302 后的 URL 里读 */
  cpi?: string;
  name?: string;
}

export interface RawNode {
  knowledgeId: string;
  title: string;
  todo: boolean;
  done: boolean;
  jobs: number;
}

export interface NodeVideoResult {
  ok: boolean;
  reason?: string;
  duration?: number;
  usedSec?: number;
  rate?: number;
}

export interface NodeResult {
  knowledgeId: string;
  title: string;
  ok: boolean;
  reason?: string;
  videos: number;
  videosOk: number;
  docs: number;
  work: boolean;
  rate?: number;
  detail: NodeVideoResult[];
  elapsedSec: number;
}

export interface RunProgress {
  done: number;
  total: number;
  current: string;
}

export interface RunOptions {
  /** 最多处理几个知识点；0/undefined = 全部 */
  max?: number;
  /** 手动指定倍速，会被课程限制压回去 */
  rate?: number;
  signal?: AbortSignal;
  onProgress?: (p: RunProgress) => void;
  onLog?: (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => void;
  /** 单个视频最长容忍秒数，默认 420 */
  stallSec?: number;
  /** 播放位置多久没推进就判定卡死，默认 90 秒（断网时不用死等 7 分钟） */
  noProgressSec?: number;
  /** 标题含「测验/作业」的知识点是否也处理（默认跳过） */
  withWork?: boolean;
  /** 只刷这些知识点（knowledgeId），用于人工纠正 */
  onlyKeys?: string[];
  /** 每个知识点处理完（或跳过/失败）时回调，任务控制器靠它算剩余时间 */
  onNodeFinished?: (node: RawNode, result: NodeResult) => void;
  /** 播放过程中每 2 秒回调一次，界面用它显示「视频 2/4 · 03:12 / 08:22 · x2」 */
  onVideoTick?: (v: { index: number; total: number; currentTime: number; duration: number; rate: number }) => void;
  /** 开始处理某个知识点时回调，界面用它把「准备中」换成知识点标题 */
  onNodeStart?: (node: RawNode) => void;
  /** 倍速策略：auto=按 rt 判定；'2'/'4' 强制（仍受 rt 上限约束） */
  rateMode?: 'auto' | number;
  /** 知识点之间的随机间隔，默认 [1500, 4000] 毫秒 */
  nodeGapMs?: [number, number];
}

export interface RunSummary {
  course: string;
  done: number;
  failed: number;
  skipped: number;
  nodes: NodeResult[];
  finished: boolean;
  before: { done: number; total: number } | null;
  after: { done: number; total: number } | null;
  elapsedSec: number;
}

/* ============================ 小工具 ============================ */

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
const fmt = (s: number) => Math.floor(s / 60) + 'm' + String(Math.round(s % 60)).padStart(2, '0') + 's';

/** 高倍速下偶尔卡在缓冲/解码器不推进：先暂停缓冲，再轻推位置，仍不行才降速重试。 */
export function nextStallRecovery(rate: number, stuckMs: number, kicks: number): 'none' | 'hold' | 'nudge' | 'stop' {
  const stepMs = rate >= 8 ? 6000 : (rate >= 4 ? 10000 : 0);
  if (!stepMs || kicks >= 3) return 'none';
  if (kicks === 0) return stuckMs >= stepMs ? 'hold' : 'none';
  if (kicks === 1) return stuckMs >= stepMs * 2 ? 'nudge' : 'none';
  return stuckMs >= stepMs * 3 ? 'stop' : 'none';
}

/** 页面主线程卡住时 frame.evaluate 可能永远不返回，给每次采样加超时。 */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      p,
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), ms); }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function makeLogger(opts: RunOptions) {
  return (level: 'info' | 'warn' | 'error' | 'debug', msg: string) => {
    writeLog(level, 'chaoxing.run', msg);
    opts.onLog?.(level, msg);
  };
}

/* ============================ 注入脚本 ============================ */

/**
 * 必须在 document-start 注入：video.js 会在初始化时把 playbackRate 写回 1，
 * 晚了就抢不回来。getter 假装 1x，setter 实际写 __cpGuard.rate。
 */
function guardFactory(): void {
  const w = window as any;
  if (w.__cpGuard) return;
  const state: any = { rate: 1, resets: 0 };
  w.__cpGuard = state;

  try {
    const proto = HTMLMediaElement.prototype;
    const d = Object.getOwnPropertyDescriptor(proto, 'playbackRate');
    if (d && d.get && d.set) {
      const nativeSet = d.set;
      state.native = d;
      Object.defineProperty(proto, 'playbackRate', {
        configurable: true,
        get() { return 1; },
        set(_v: number) {
          try { nativeSet.call(this as any, w.__cpGuard.rate); } catch (e) { /* ignore */ }
        },
      });
    }
    const dd = Object.getOwnPropertyDescriptor(proto, 'defaultPlaybackRate');
    if (dd && dd.get && dd.set) {
      const nativeSet2 = dd.set;
      Object.defineProperty(proto, 'defaultPlaybackRate', {
        configurable: true,
        get() { return 1; },
        set(_v: number) {
          try { nativeSet2.call(this as any, w.__cpGuard.rate); } catch (e) { /* ignore */ }
        },
      });
    }
  } catch (e) { /* ignore */ }

  // 关「写笔记」引导遮罩：只在真的可见时点，避免误点
  let lastClick = 0;
  setInterval(() => {
    const now = Date.now();
    if (now - lastClick < 1500) return;
    try {
      for (const el of Array.from(document.querySelectorAll('button, div, span, a'))) {
        const txt = (el.textContent || '').trim();
        if (txt !== '知道了' && txt !== '我知道了') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        (el as HTMLElement).click();
        lastClick = now;
        break;
      }
    } catch (e) { /* ignore */ }
  }, 600);
}

function clickChapterTab(): boolean {
  const els = Array.from(document.querySelectorAll('a,span,div,li')).filter(el => {
    const t = (el.textContent || '').replace(/\s+/g, ' ').trim();
    return t.indexOf('章节') === 0 && t.length < 12 && (el as HTMLElement).getBoundingClientRect().width > 0;
  });
  if (els[0]) { (els[0] as HTMLElement).click(); return true; }
  return false;
}

/* ============================ 章节树 ============================ */

/**
 * 按 id="cur{knowledgeId}" 的边界切。
 * 绝对不能用 split('<div class="chapter_item"') + 固定长度 —— 三级嵌套节点会被漏掉。
 */
export function parseNodes(html: string): RawNode[] {
  const marks = [...html.matchAll(/id="cur(\d+)"/g)];
  const out: RawNode[] = [];
  for (let i = 0; i < marks.length; i++) {
    const from = marks[i].index as number;
    const to = i + 1 < marks.length ? (marks[i + 1].index as number) : html.length;
    const seg = html.slice(from, to);
    const tm = /title="([^"]*)"/.exec(seg);
    const badge = /<span class="catalog_points_yi">(\d+)<\/span>/.exec(seg);
    const jobc = /class="knowledgeJobCount"\s*value="(\d+)"/.exec(seg);
    out.push({
      knowledgeId: marks[i][1],
      title: tm ? decodeHtml(tm[1]) : '',
      todo: /待完成/.test(seg),
      done: /已完成/.test(seg),
      jobs: jobc ? Number(jobc[1]) : (badge ? Number(badge[1]) : 0),
    });
  }
  return out;
}

function decodeHtml(s: string): string {
  return s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

/** 章节页顶部的「已完成任务点: x / y」 */
export function parseCourseProgress(html: string): { done: number; total: number } | null {
  const m = /已完成任务点[:：]\s*<span[^>]*>(\d+)<\/span>\s*\/\s*(\d+)/.exec(html);
  if (m) return { done: Number(m[1]), total: Number(m[2]) };
  const nodes = parseNodes(html);
  if (!nodes.length) return null;
  const done = nodes.filter(n => n.done).length;
  return { done, total: nodes.length };
}

/* ============================ cpi ============================ */

function cpiFromCache(courseid: string): string | null {
  try {
    const raw = fs.readFileSync(catalogFile('chaoxing'), 'utf8');
    const cat = JSON.parse(raw);
    const hit = (cat.courses || []).find((c: any) => c.ref && c.ref.courseid === courseid);
    return hit && hit.ref.cpi ? String(hit.ref.cpi) : null;
  } catch {
    return null;
  }
}

async function resolveCpi(page: Page, course: ChaoxingCourse): Promise<string> {
  if (course.cpi) return course.cpi;
  const cached = cpiFromCache(course.courseid);
  if (cached) return cached;
  await page.goto(entryUrl(course, ''), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
  await sleep(3000);
  const m = /[?&]cpi=(\d+)/.exec(page.url());
  if (m) return m[1];
  throw new CoreError('PLATFORM', '拿不到 cpi', '在命令行里加 --cpi=<personid>');
}

function entryUrl(course: ChaoxingCourse, cpi: string): string {
  return 'https://mooc1.chaoxing.com/visit/stucoursemiddle?courseid=' + course.courseid +
    '&clazzid=' + course.clazzid + '&cpi=' + cpi + '&ismooc2=1&v=2';
}

/* ============================ 章节树抓取 ============================ */

async function waitFrame(page: Page, re: RegExp, tries: number): Promise<Frame | null> {
  for (let i = 0; i < tries; i++) {
    if (isRemoteUseUrl(page.url())) throw remoteUseError();
    const f = page.frames().find(x => re.test(x.url()));
    if (f) return f;
    await sleep(1000);
  }
  return null;
}

export async function fetchChapterHtml(page: Page, course: ChaoxingCourse, cpi: string, emit: (l: 'info' | 'warn' | 'error' | 'debug', m: string) => void): Promise<string> {
  let html: string | null = null;
  const handler = async (res: import('playwright-core').Response) => {
    if (!/mycourse\/studentcourse/.test(res.url())) return;
    try { html = (await res.body()).toString('utf8'); } catch { /* body 可能被丢弃 */ }
  };
  page.on('response', handler as any);
  const t0 = Date.now();
  await page.goto(entryUrl(course, cpi), { waitUntil: 'domcontentloaded', timeout: 90000 }).catch(e => emit('warn', 'goto 入口失败: ' + (e as Error).message));
  // 老实等 7 秒（页面里有一堆异步跳转，点早了会点错元素），但期间如果已经拿到章节就直接往下走
  for (let i = 0; i < 14 && !html; i++) {
    if (page.isClosed()) throw new CoreError('NO_BROWSER', '学习通页面已关闭，正在重建浏览器');
    if (isRemoteUseUrl(page.url())) throw remoteUseError();
    await sleep(500);
  }
  if (!html) await page.evaluate(clickChapterTab).catch(() => { });
  for (let i = 0; i < 30 && !html; i++) {
    if (page.isClosed()) throw new CoreError('NO_BROWSER', '学习通页面已关闭，正在重建浏览器');
    if (isRemoteUseUrl(page.url())) throw remoteUseError();
    await sleep(500);
  }
  emit('debug', '    章节树耗时 ' + (Date.now() - t0) + 'ms' + (html ? '' : '（超时）'));
  page.off('response', handler as any);

  if (!html) {
    const cf = page.frames().find(f => f.url().includes('studentcourse'));
    if (cf) html = await cf.content().catch(() => null);
  }
  if (!html) {
    await assertPageUsable(page);
    throw new CoreError('PLATFORM', '没拉到章节树', '可能掉登录了，先用 catalog 命令确认还能读课表');
  }
  return html;
}

/* ============================ 视频 ============================ */

async function prepareFrame(vf: Frame, rate: number): Promise<void> {
  await vf.evaluate(guardFactory).catch(() => { });
  await vf.evaluate((r: number) => {
    const w = window as any;
    if (w.__cpGuard) w.__cpGuard.rate = r;
    const v = document.querySelector('video') as HTMLVideoElement | null;
    if (!v) return;
    try { v.muted = true; } catch (e) { /* ignore */ }
    try { v.playbackRate = r; } catch (e) { /* ignore */ }
  }, rate).catch(() => { });
}

async function playVideo(
  session: BrowserSession,
  vf: Frame,
  rate: number,
  emit: (l: 'info' | 'warn' | 'error' | 'debug', m: string) => void,
  signal?: AbortSignal,
  stallSec = 420,
  noProgressSec = 90,
  onTick?: (t: { currentTime: number; duration: number; rate: number }) => void,
  taskDone?: () => Promise<boolean>,
): Promise<NodeVideoResult> {
  // 1. 严格串行：先把其它所有 video 暂停，否则 drag 值会抖
  for (const p of await session.ownedPages()) {
    for (const f of p.frames()) {
      if (f === vf) continue;
      if (!/ananas\/modules\/video/.test(f.url())) continue;
      await f.evaluate(() => {
        const v = document.querySelector('video');
        if (v && !v.paused) { try { v.pause(); } catch (e) { /* ignore */ } }
      }).catch(() => { });
    }
  }

  await prepareFrame(vf, rate);

  // 2. preload=none，不 play 就没有 duration
  let duration = 0;
  for (let i = 0; i < 30; i++) {
    if (signal?.aborted) return { ok: false, reason: 'aborted' };
    const s = await vf.evaluate(() => {
      const v = document.querySelector('video') as HTMLVideoElement | null;
      if (!v) return null;
      try { v.muted = true; if (v.preload === 'none') v.preload = 'auto'; } catch (e) { /* ignore */ }
      return { d: v.duration, rs: v.readyState };
    }).catch(() => null);
    if (s && Number.isFinite(s.d) && s.d > 0) { duration = s.d; break; }
    if (i === 2) {
      await vf.evaluate(() => {
        const v = document.querySelector('video') as HTMLVideoElement | null;
        if (v) void v.play().catch(() => { });
      }).catch(() => { });
    }
    await sleep(1000);
  }
  if (!duration) return { ok: false, reason: 'no-duration' };

  const expectSec = Math.round(duration / rate);
  // 总时长上限必须跟着视频长度走：879 秒的视频 2x 也要 440 秒，
  // 固定 420 会把长视频全部误杀。给两倍余量 + 60 秒缓冲。
  const effectiveStall = Math.max(stallSec, (duration / rate) * 2 + 60);
  emit('info', '    视频 时长 ' + Math.round(duration) + 's  x' + rate + '  预计 ' + fmt(expectSec) +
    '  超时上限 ' + fmt(effectiveStall));

  // 3. 起播 + 守护
  await vf.evaluate(() => {
    const v = document.querySelector('video') as HTMLVideoElement | null;
    if (!v) return;
    try { v.muted = true; } catch (e) { /* ignore */ }
    void v.play().catch(() => { });
  }).catch(() => { });
  await sleep(600);

  const started = Date.now();
  let lastTaskCheck = started;
  let lastLog = 0;
  let lastTick = -10;
  let realRate = rate;
  // 播放器会从上次的 playTime 续播，所以不能拿 duration/used 算倍速，
  // 必须用「真实推进的秒数 / 墙钟秒数」
  let startPos: number | null = null;
  let lastPos = 0;
  let lastMoveAt = Date.now();
  let softKicks = 0;
  let evalHungSince = 0;
  for (;;) {
    if (signal?.aborted) {
      await vf.evaluate(() => {
        const v = document.querySelector('video') as HTMLVideoElement | null;
        if (v) { try { v.pause(); } catch (e) { /* ignore */ } }
      }).catch(() => { });
      return { ok: false, reason: 'aborted', duration };
    }
    let curMainUrl = '';
    try { curMainUrl = vf.page().url(); } catch { /* 页面切换/关闭交给后面的采样与超时 */ }
    if (isRemoteUseUrl(curMainUrl)) throw remoteUseError();
    const elapsed = (Date.now() - started) / 1000;
    if (elapsed > effectiveStall) return { ok: false, reason: 'stall', duration, usedSec: elapsed, rate: realRate };

    const st = await withTimeout(vf.evaluate(() => {
      const v = document.querySelector('video') as HTMLVideoElement | null;
      if (!v) return null;
      const g = (window as any).__cpGuard;
      let real = v.playbackRate;
      try { if (g && g.native) real = g.native.get.call(v); } catch (e) { /* ignore */ }
      if (v.paused && !v.ended && v.readyState >= 2) { void v.play().catch(() => { }); }
      return { t: v.currentTime, d: v.duration, p: v.paused, real, ended: v.ended };
    }).catch(() => null), 3000);

    if (!st) {
      if (!evalHungSince) evalHungSince = Date.now();
      if (Date.now() - evalHungSince > 15000) {
        emit('warn', '    视频页面连续 15 秒没有响应，判定卡死');
        return { ok: false, reason: 'stalled', duration, usedSec: (Date.now() - started) / 1000, rate: realRate };
      }
      await sleep(1000);
      continue;
    }
    evalHungSince = 0;
    if (Number.isFinite(st.real)) realRate = st.real;
    // 每 2 秒给界面喂一次「视频 2/4 · 03:12 / 08:22 · x2」
    if (onTick && elapsed - lastTick >= 2) {
      lastTick = elapsed;
      try { onTick({ currentTime: st.t, duration: st.d, rate: st.real }); } catch { /* ignore */ }
    }
    if (startPos === null) {
      startPos = st.t;
      if (st.t > 3) emit('info', '    从 ' + Math.round(st.t) + 's 续播');
    }
    // 服务端按累计观看时长判定任务点；降速重刷时可能播到一半就已经满足要求，
    // 每 4 秒回查一次当前 video 任务点，认可了就提前停止，不等播完整个视频。
    if (taskDone && Date.now() - lastTaskCheck >= 4000) {
      lastTaskCheck = Date.now();
      let done = false;
      try { done = await taskDone(); } catch { /* 查询失败继续播放 */ }
      if (done) {
        await vf.evaluate(() => {
          const v = document.querySelector('video') as HTMLVideoElement | null;
          if (v) { try { v.pause(); } catch (e) { /* ignore */ } }
        }).catch(() => { });
        const used = (Date.now() - started) / 1000;
        emit('info', '    该视频任务点已被认可，提前结束播放（已看 ' + fmt(used) + '）');
        return { ok: true, reason: 'mid-complete', duration, usedSec: used, rate: realRate };
      }
    }
    // 断网 / 流挂掉时 currentTime 会定住，这时候不能等满 stallSec
    if (st.t > lastPos + 0.25) {
      lastPos = st.t;
      lastMoveAt = Date.now();
      softKicks = 0;
    } else if (Date.now() - lastMoveAt > noProgressSec * 1000) {
      emit('warn', '    播放位置 ' + Math.round(lastPos) + 's 已经 ' + noProgressSec + 's 没动，判定卡死');
      return { ok: false, reason: 'stalled', duration, usedSec: (Date.now() - started) / 1000, rate: realRate };
    }
    if (st.t >= st.d - 1) {
      // 停得早 1 秒，播放器可能来不及发 isdrag=4 的收尾上报，
      // 服务端就会认为 playTime 到了但任务点没过。这里等它自然播完。
      const ended = await vf.evaluate(async () => {
        const v = document.querySelector('video') as HTMLVideoElement | null;
        if (!v) return true;
        for (let i = 0; i < 24; i++) {
          if (v.ended) return true;
          await new Promise(r => setTimeout(r, 250));
        }
        return v.ended;
      }).catch(() => false);
      if (!ended) {
        await vf.evaluate(() => {
          const v = document.querySelector('video') as HTMLVideoElement | null;
          if (v) { try { v.currentTime = v.duration; } catch (e) { /* ignore */ } }
        }).catch(() => { });
        await sleep(2500);
      } else {
        await sleep(2500);
      }
      break;
    }
    // 16x/8x 偶尔会停在缓冲或解码器不推进：别等 90 秒，也别立刻降速，先做两级软恢复。
    if (!st.ended) {
      const action = nextStallRecovery(rate, Date.now() - lastMoveAt, softKicks);
      if (action !== 'none') {
        const stuckSec = Math.round((Date.now() - lastMoveAt) / 1000);
        if (action === 'hold') {
          softKicks = 1;
          emit('info', '    视频位置 ' + Math.round(st.t) + 's 已 ' + stuckSec + 's 未推进，暂停 2 秒让缓冲追上…');
          await vf.evaluate(() => {
            const v = document.querySelector('video') as HTMLVideoElement | null;
            if (v && !v.paused) { try { v.pause(); } catch (e) { /* ignore */ } }
          }).catch(() => { });
          await sleep(2000);
          await vf.evaluate(() => {
            const v = document.querySelector('video') as HTMLVideoElement | null;
            if (!v) return;
            try { v.muted = true; } catch (e) { /* ignore */ }
            void v.play().catch(() => { });
          }).catch(() => { });
          continue;
        }
        if (action === 'nudge') {
          softKicks = 2;
          emit('warn', '    仍未推进，轻推播放位置 0.05s 尝试唤醒解码器…');
          await vf.evaluate(() => {
            const v = document.querySelector('video') as HTMLVideoElement | null;
            if (!v) return;
            try {
              if (Number.isFinite(v.duration) && v.currentTime < v.duration - 1) v.currentTime = v.currentTime + 0.05;
            } catch (e) { /* ignore */ }
            try { v.muted = true; } catch (e) { /* ignore */ }
            void v.play().catch(() => { });
          }).catch(() => { });
        }
        if (action === 'stop') {
          emit('warn', '    连续唤醒无效（' + stuckSec + 's 未推进），判定卡死，降速重试');
          return { ok: false, reason: 'stalled', duration, usedSec: elapsed, rate: realRate };
        }
      }
    }
    if (elapsed - lastLog > 20) {
      lastLog = elapsed;
      const speed = startPos !== null && elapsed > 1 ? ((st.t - startPos) / elapsed).toFixed(1) : '?';
      emit('info', '      ' + Math.round(st.t) + '/' + Math.round(st.d) + 's  已用 ' + fmt(elapsed) + '  速度 x' + speed);
    }
    await sleep(1000);
  }

  const used = (Date.now() - started) / 1000;
  const from = startPos === null ? 0 : startPos;
  const progressed = Math.max(0, lastPos - from);
  const measured = used > 2 ? Math.round((progressed / used) * 10) / 10 : realRate;
  emit('info', '    完成 ' + Math.round(from) + 's→' + Math.round(lastPos) + 's / ' + Math.round(duration) +
    's  用时 ' + fmt(used) + '  实测 x' + measured);
  return { ok: true, duration, usedSec: used, rate: measured };
}

/* ============================ 单个知识点 ============================ */

export interface AttachmentLite {
  type: string;
  objectId?: string;
  jobid?: string;
  attDuration?: number;
  playTime?: number;
  isPassed?: boolean;
  rt?: string;
  fastforward?: string | boolean;
  doublespeed?: number;
  module?: string;
  faceCount: number;
}

/** 每门课从设置/参数重新取初始最高倍速，上一门课降过速不影响下一门。 */
export function startRateFor(opts: Pick<RunOptions, 'rateMode' | 'rate'>): number {
  const mode = typeof opts.rateMode === 'number' ? opts.rateMode
    : (typeof opts.rateMode === 'string' && opts.rateMode !== 'auto' ? Number(opts.rateMode) : 0);
  return mode > 0 ? mode : (opts.rate || 16);
}

/** 撞到服务端不认：最高速降到 2x，2x 还不认才降到 1x。 */
export function nextCourseRate(current: number): number {
  return current > 2 ? 2 : 1;
}

export function isAttachmentDone(a: Pick<AttachmentLite, 'isPassed' | 'attDuration' | 'playTime'>): boolean {
  return !!a.isPassed && (a.attDuration || 0) > 0
    && ((a.playTime || 0) / 1000) >= (a.attDuration || 0) * 0.98;
}

/** 区分“视频还没通过”和“只有作业/题目没做”，避免把纯题目节点当作视频失败重刷。 */
export function classifyPendingAttachments(
  atts: Array<Pick<AttachmentLite, 'type' | 'isPassed' | 'attDuration' | 'playTime'>>,
): { videoPending: boolean; workPending: boolean; otherPending: boolean; hasNonWorkContent: boolean } {
  const vids = atts.filter(a => a.type === 'video');
  const videoPending = vids.some(v =>
    !v.isPassed || ((v.attDuration || 0) > 0 && (v.playTime || 0) / 1000 < (v.attDuration || 0) * 0.98));
  const workPending = atts.some(a => a.type === 'work' && !a.isPassed);
  // 文档/PPT 等其他非题目任务点：没有通过前不能把节点当成“只剩作业”
  const otherPending = atts.some(a => a.type !== 'video' && a.type !== 'work' && !a.isPassed);
  const hasNonWorkContent = atts.some(a => a.type !== 'work');
  return { videoPending, workPending, otherPending, hasNonWorkContent };
}

/** 整章视频都已看完（允许剩作业/题目）：重进章节时直接跳过，别重播。 */
export function shouldSkipNodeAsDone(atts: AttachmentLite[]): boolean {
  const vids = atts.filter(a => a.type === 'video' && (a.attDuration || 0) > 0);
  return vids.length > 0 && vids.every(isAttachmentDone)
    && atts.every(a => a.type === 'video' || a.type === 'work');
}

/** 视频、文档、作业混排时的最终判定（纯函数，便于单测）。 */
export function decideNodeOutcome(input: { videos: number; videosOk: number; docs: number; work: boolean; cardsUncredited: boolean }): { ok: boolean; reason?: string } {
  if (input.videos === 0 && input.docs === 0) {
    return { ok: false, reason: input.work ? 'work-only' : 'no-content' };
  }
  if (input.cardsUncredited) return { ok: false, reason: 'not-credited' };
  if (input.videosOk !== input.videos) return { ok: false, reason: 'video-incomplete' };
  return { ok: true };
}

async function readAttachments(cards: Frame): Promise<{ attachments: AttachmentLite[]; playingCapture: number; silentFace: number }> {
  return cards.evaluate(() => {
    const w = window as any;
    let m = w.mArg;
    if (typeof m === 'string') {
      try { m = JSON.parse(m); } catch (e) { m = null; }
    }
    const list = (m && Array.isArray(m.attachments)) ? m.attachments : [];
    const defs = (m && m.defaults) || {};
    return {
      attachments: list.map((a: any) => ({
        type: String(a.type || ''),
        objectId: a.objectId ? String(a.objectId) : undefined,
        jobid: a.jobid ? String(a.jobid) : undefined,
        attDuration: Number(a.attDuration) || 0,
        playTime: Number(a.playTime) || 0,
        isPassed: !!a.isPassed,
        rt: a.property ? a.property.rt : undefined,
        fastforward: a.property ? a.property.fastforward : undefined,
        doublespeed: a.property ? a.property.doublespeed : undefined,
        module: a.property ? a.property.module : undefined,
        faceCount: Array.isArray(a.randomFaceCaptureTimeList) ? a.randomFaceCaptureTimeList.length : 0,
      })),
      playingCapture: Number(defs.playingCapture) || 0,
      silentFace: Number(defs.silentFaceCapture) || 0,
    };
  }).catch(() => ({ attachments: [] as AttachmentLite[], playingCapture: 0, silentFace: 0 }));
}

/** 直接走 HTTP 重新拉 cards，用来核对"这个任务点到底算不算完成" */
async function fetchNodeStatus(session: BrowserSession, page: Page, course: ChaoxingCourse, cpi: string, knowledgeId: string): Promise<Array<{ type: string; isPassed: boolean; playTime: number; attDuration: number }>> {
  try {
    const url = 'https://mooc1.chaoxing.com/mooc-ans/knowledge/cards?clazzid=' + course.clazzid +
      '&courseid=' + course.courseid + '&knowledgeid=' + knowledgeId + '&num=0&ut=s&cpi=' + cpi + '&mooc2=1';
    const res = await session.requestGet(url, {
      headers: { referer: 'https://mooc1.chaoxing.com/mycourse/studentstudy' },
      timeout: 20000,
      page,
    });
    if (!res || res.status !== 200) return [];
    const text = res.text;
    const m = /mArg\s*=\s*(\{[\s\S]*?\});/.exec(text);
    if (!m) return [];
    const j = JSON.parse(m[1]);
    return (j.attachments || []).map((a: any) => ({
      type: String(a.type || ''),
      isPassed: !!a.isPassed,
      playTime: Number(a.playTime) || 0,
      attDuration: Number(a.attDuration) || 0,
    }));
  } catch {
    return [];
  }
}

export interface PendingNodeAudit {
  videoKeys: string[];
  workKeys: string[];
  /** 已完成非题目内容（视频/文档等）但还有作业/题目未做的节点（可写入 7 天跳过缓存） */
  cacheWorkKeys: string[];
}

/** 自检用：同时区分未完成视频节点和纯作业/题目节点；后者不会被自动补刷。 */
export async function auditPendingNodes(
  session: BrowserSession,
  course: ChaoxingCourse,
  cpi: string,
  emit: (l: 'info' | 'warn' | 'error' | 'debug', m: string) => void,
): Promise<PendingNodeAudit> {
  const page = await session.newPage();
  try {
    const html = await fetchChapterHtml(page, course, cpi, emit);
    const nodes = parseNodes(html).filter(n => n.todo && !SKIP_RE.test(n.title));
    const videoKeys: string[] = [];
    const workKeys: string[] = [];
    const cacheWorkKeys: string[] = [];
    for (const n of nodes) {
      const st = await fetchNodeStatus(session, page, course, cpi, n.knowledgeId);
      const kind = classifyPendingAttachments(st);
      // isPassed 和 playTime 两个信号一起看：只信 isPassed 会把"其实看完了但没标记"的节点反复重刷
      if (kind.videoPending) videoKeys.push(n.knowledgeId);
      else if (kind.workPending && !kind.otherPending) {
        workKeys.push(n.knowledgeId);
        if (kind.hasNonWorkContent) cacheWorkKeys.push(n.knowledgeId);
      }
    }
    return { videoKeys, workKeys, cacheWorkKeys };
  } finally {
    await session.releasePage(page);
  }
}

/** 兼容旧调用：只返回还有未完成视频任务点的知识点 key。 */
export async function listPendingVideoNodes(
  session: BrowserSession,
  course: ChaoxingCourse,
  cpi: string,
  emit: (l: 'info' | 'warn' | 'error' | 'debug', m: string) => void,
): Promise<string[]> {
  const result = await auditPendingNodes(session, course, cpi, emit);
  return result.videoKeys;
}

async function doNode(
  session: BrowserSession,
  page: Page,
  course: ChaoxingCourse,
  cpi: string,
  node: RawNode,
  opts: RunOptions,
  emit: (l: 'info' | 'warn' | 'error' | 'debug', m: string) => void,
): Promise<NodeResult> {
  const t0 = Date.now();
  if (page.isClosed()) throw new CoreError('NO_BROWSER', '学习通页面已关闭，正在重建浏览器');
  const base: NodeResult = {
    knowledgeId: node.knowledgeId, title: node.title, ok: false,
    videos: 0, videosOk: 0, docs: 0, work: false, detail: [], elapsedSec: 0,
  };

  emit('info', '  → ' + (node.title || node.knowledgeId).slice(0, 30) + '  ' + node.knowledgeId + (node.jobs > 1 ? '  (' + node.jobs + ' 个任务点)' : ''));
  try { opts.onNodeStart?.(node); } catch { /* ignore */ }

  // ① 走 stucoursemiddle 入口（直接进课程主页会白屏）
  await page.goto(entryUrl(course, cpi), { waitUntil: 'domcontentloaded', timeout: 90000 })
    .catch(e => emit('warn', '  入口 goto 失败: ' + (e as Error).message));
  await sleep(7000);
  if (page.isClosed()) throw new CoreError('NO_BROWSER', '学习通页面已关闭，正在重建浏览器');
  await assertPageUsable(page);

  // ② 点「章节」tab
  await page.evaluate(clickChapterTab).catch(() => { });
  await sleep(6500);

  // ③ 在章节 iframe 里调 toOld
  const cf = await waitFrame(page, /mycourse\/studentcourse/, 12);
  if (!cf) {
    await assertPageUsable(page);
    return { ...base, reason: 'no-chapter-frame', elapsedSec: (Date.now() - t0) / 1000 };
  }

  const called = await cf.evaluate((arg: { co: string; kn: string; cl: string }) => {
    const w = window as any;
    if (typeof w.toOld !== 'function') return 'no-toOld';
    w.toOld(arg.co, arg.kn, arg.cl, 0);
    return 'ok';
  }, { co: course.courseid, kn: node.knowledgeId, cl: course.clazzid }).catch(() => 'err');
  if (called !== 'ok') return { ...base, reason: 'toOld-' + called, elapsedSec: (Date.now() - t0) / 1000 };

  // ④ 等内容 iframe
  const cards = await waitFrame(page, /knowledge\/cards/, 20);

  // ⑤ 滚一遍触发懒加载
  if (cards) {
    await cards.evaluate(() => {
      const sc = document.scrollingElement || document.documentElement;
      sc.scrollTop = sc.scrollHeight;
    }).catch(() => { });
    await sleep(3500);
    await cards.evaluate(() => { try { window.scrollTo(0, 0); } catch (e) { /* ignore */ } }).catch(() => { });
    await sleep(1500);
  }

  // ⑥ mArg：一次拿全任务点信息
  const meta = cards ? await readAttachments(cards) : { attachments: [], playingCapture: 0, silentFace: 0 };
  const atts = meta.attachments;
  const faceRisk = atts.filter(a => a.faceCount > 0);
  if (faceRisk.length) {
    emit('warn', '  ⚠ 该知识点开启人脸抓拍（' + faceRisk.length + ' 个任务点），跳过');
    return { ...base, reason: 'face-capture', elapsedSec: (Date.now() - t0) / 1000 };
  }

  // 倍速：rt 存在锁 2x，否则 4x；手动指定也要被压回去
  // 课程限制的三个信号（都可能缺失，缺了不代表没限制）：
  //   property.rt = "1"           → 明确锁 2x（历史数据里见过，现在多数课程不带）
  //   property.fastforward = "false" → 老师禁了拖动，通常也锁倍速
  //   property.doublespeed = 0    → 播放器不给倍速按钮（不代表服务端会拒）
  const rtLocked = atts.some(a => a.rt !== undefined && a.rt !== '' && a.rt !== null);
  const noDrag = atts.some(a => a.fastforward === 'false' || a.fastforward === false);
  const noSpeedBtn = atts.length > 0 && atts.every(a => a.doublespeed === 0);
  // 硬上限：有 rt / 禁拖 → 2x；完全没限制 → 8x。
  // CP_MAX_RATE 是测极限用的（探测 16x），正式包不会设这个环境变量。
  // 倍速上限：受课程限制（rt/禁拖）就是 2，否则 16（Chrome playbackRate 上限）
  const hardCap = rtLocked || noDrag ? 2 : 16;
  // 设置里的数字只是「最高速度」，实际能不能用由服务端回执决定
  const modeRate = typeof opts.rateMode === 'number' ? opts.rateMode
    : (typeof opts.rateMode === 'string' && opts.rateMode !== 'auto' ? Number(opts.rateMode) : 0);
  const wanted = modeRate > 0 ? modeRate : (opts.rate || hardCap);
  const rate = Math.min(wanted, hardCap);
  base.rate = rate;
  if (atts.length) {
    const why = rtLocked ? 'rt=1 锁 2x' : noDrag ? 'fastforward=false 禁拖→按 2x' : noSpeedBtn ? 'doublespeed=0（播放器没倍速按钮，服务端不拦）' : '无限制字段';
    emit('info', '  任务点 ' + atts.length + ' 个: ' + atts.map(a => a.type + (a.attDuration ? '(' + a.attDuration + 's)' : '')).join(', '));
    emit('info', '  倍速判定: ' + why + ' → x' + rate + (opts.rateMode && opts.rateMode !== 'auto' ? '（设置里固定 x' + opts.rateMode + '）' : ''));
  } else {
    emit('warn', '  mArg 里没读到任务点，退回 frame 扫描');
  }

  // 任务点都已完成（只剩题目/讨论）就整节点跳过，别重播
  const vidsAll = atts.filter(a => a.type === 'video' && (a.attDuration || 0) > 0);
  // 注意单位：playTime 是毫秒，attDuration 是秒
  const watchedSec = (a: { playTime?: number }) => (a.playTime || 0) / 1000;
  if (shouldSkipNodeAsDone(atts)) {
    emit('info', '  视频任务点都已完成（剩作业/题目），本节点跳过');
    const hasWork = atts.some(a => a.type === 'work') || (cards ? await cards.evaluate(() =>
      document.querySelectorAll('[class*="ans-job-work"], [class*="ans-job-exam"], [class*="insertwork"]').length > 0,
    ).catch(() => false) : false);
    return { ...base, ok: true, reason: 'already-done', videos: vidsAll.length, videosOk: vidsAll.length, work: hasWork };
  }

  // 视频任务点按顺序排列：第 N 个 video 帧 ↔ 第 N 个 video 任务点。
  // 之前按时长匹配，遇到两个时长相近的视频会把没刷的误判成已完成，直接跳过整章。
  const videoAtts = atts.filter(a => a.type === 'video');
  const videoIdx = new Map<Frame, number>();

  // ⑦ 视频：循环直到没有未标记的 video frame
  const videoOk: NodeVideoResult[] = [];
  const attempts = new Map<Frame, number>();

  // 监听播放器自己的上报（/multimedia/log），看服务端认不认这一次
  let lastReport: { passed: boolean | null; raw: string } = { passed: null, raw: '' };
  const onReport = async (res: import('playwright-core').Response) => {
    if (!/multimedia\/log/.test(res.url())) return;
    try {
      const text = (await res.body()).toString('utf8').slice(0, 200);
      lastReport = { passed: /"isPassed"\s*:\s*true/.test(text) ? true : /"isPassed"\s*:\s*false/.test(text) ? false : null, raw: text };
    } catch { /* 忽略 */ }
  };
  page.on('response', onReport as any);
  let guard = 0;
  while (guard++ < 12) {
    if (opts.signal?.aborted) break;
    const vfs = page.frames().filter(f => /ananas\/modules\/video/.test(f.url()));
    let target: Frame | null = null;
    for (let i = 0; i < vfs.length; i++) {
      const vf = vfs[i];
      const isDone = await vf.evaluate(() => {
        const v = document.querySelector('video') as any;
        return !!(v && v.__cpDone);
      }).catch(() => true);
      if (!isDone) { target = vf; if (!videoIdx.has(vf)) videoIdx.set(vf, i); break; }
    }
    if (!target) break;
    emit('info', '  视频 ' + (videoOk.length + 1) + '/' + vfs.length);
    lastReport = { passed: null, raw: '' }; // 每个视频单独记账，别串

    // 已经看完的视频直接跳过（重进章节时最常见）
    const st0 = await target.evaluate(() => {
      const v = document.querySelector('video') as HTMLVideoElement | null;
      return v ? { t: v.currentTime, d: v.duration } : null;
    }).catch(() => null);
    const myIdx = videoIdx.get(target) ?? 0;
    const myAtt = videoAtts[myIdx];
    const atEnd = !!st0 && st0.d > 0 && st0.t >= st0.d - 3;
    // isPassed 有时在"打开过"就为 true，必须同时看 playTime 有没有到时长
    const attDone = !!myAtt && isAttachmentDone(myAtt);
    if (attDone || (!myAtt && atEnd)) {
      emit('info', '    第 ' + (myIdx + 1) + ' 个视频已完成（' +
        (myAtt ? Math.round(watchedSec(myAtt)) + '/' + Math.round(myAtt.attDuration || 0) + 's' : '已在结尾') + '），跳过');
      await target.evaluate(() => { (document.querySelector('video') as any).__cpDone = true; }).catch(() => { });
      videoOk.push({ ok: true, reason: 'already', duration: st0 ? st0.d : 0, usedSec: 0, rate: 0 } as NodeVideoResult);
      continue;
    }

    const tick = (t: { currentTime: number; duration: number; rate: number }) => {
      opts.onVideoTick?.({ index: videoOk.length + 1, total: vfs.length, ...t });
    };
    // 降速重刷时，上次高倍速已经累计了一部分观看时长；中途回查 cards，
    // 一旦当前 video 任务点被认可就停止播放，立刻处理下一个任务点。
    const taskDoneCheck = async (): Promise<boolean> => {
      try {
        const st = await Promise.race([
          fetchNodeStatus(session, page, course, cpi, node.knowledgeId),
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('status-timeout')), 4000)),
        ]);
        const v = st.filter(a => a.type === 'video')[myIdx];
        return !!v && v.isPassed;
      } catch { return false; }
    };
    let r = await playVideo(session, target, rate, emit, opts.signal, opts.stallSec, opts.noProgressSec, tick, taskDoneCheck);

    // 卡死多半是被服务端限速或网络扛不住高倍速：降一半速重试，别原速硬顶
    const stallRetriable = r.reason === 'stalled' || r.reason === 'no-duration';
    let tries = (attempts.get(target) || 0) + 1;
    attempts.set(target, tries);
    let playRate = rate;
    while (!r.ok && stallRetriable && tries < 4 && !opts.signal?.aborted && playRate > 1) {
      playRate = Math.max(1, Math.floor(playRate / 2));
      emit('warn', '    播放卡住（' + r.reason + '），降到 ' + playRate + 'x 重试第 ' + (tries + 1) + ' 次');
      await sleep(3000);
      r = await playVideo(session, target, playRate, emit, opts.signal, opts.stallSec, opts.noProgressSec, tick, taskDoneCheck);
      tries++;
      attempts.set(target, tries);
    }

    // 等播放器把收尾上报发完，读服务端结论；中途已确认完成的不需要再等
    const midComplete = r.ok && r.reason === 'mid-complete';
    if (!midComplete) await sleep(2500);
    const credited = lastReport.passed;
    if (!midComplete && credited === false) {
      emit('warn', '    服务端没认可这次播放（isPassed=false）' + (rate > 2 ? '，这个知识点会降到 2x 重刷' : ''));
      r = { ...r, ok: false, reason: 'not-credited' } as NodeVideoResult;
    } else if (!midComplete && credited === null && lastReport.raw) {
      emit('debug', '    上报响应: ' + lastReport.raw.slice(0, 120));
    }
    videoOk.push(r);
    await target.evaluate(() => {
      const v = document.querySelector('video') as any;
      if (v) v.__cpDone = true;
    }).catch(() => { });
    if (!r.ok) {
      emit('warn', '    失败: ' + (r.reason || 'unknown'));
      if (r.reason === 'aborted') break;
    }
    // 中途已完成就没有必要再等完整收尾间隔，尽快进入下一个视频/知识点
    await sleep(midComplete ? 500 : 4000);
  }

  page.off('response', onReport as any);

  // 用 cards 复核：这次播的视频在服务端到底算不算数
  let cardsUncredited = false;
  const playedVideos = videoOk.filter(v => v.ok && v.reason !== 'already');
  if (playedVideos.length) {
    const st = await fetchNodeStatus(session, page, course, cpi, node.knowledgeId);
    const vids = st.filter(a => a.type === 'video');
    const passedVids = vids.filter(a => a.isPassed);
    if (vids.length && passedVids.length < vids.length) {
      emit('warn', '  cards 复核：' + vids.length + ' 个视频只有 ' + passedVids.length + ' 个被认可，判定这次没算数');
      cardsUncredited = true;
    } else if (vids.length) {
      emit('info', '  cards 复核：' + passedVids.length + '/' + vids.length + ' 个视频已被认可');
    }
  }

  // ⑧ 文档/PPT：滚动到底即完成，没有上报请求
  const docFrames = page.frames().filter(f =>
    /ananas\/modules\/(pdf|ppt|doc)/.test(f.url()) || /pan-yz\.chaoxing\.com\/screen/.test(f.url()));
  if (docFrames.length && !opts.signal?.aborted) {
    emit('info', '  文档 ' + docFrames.length + ' 个，滚动阅读');
    for (let round = 0; round < 4; round++) {
      for (const f of page.frames()) {
        const u = f.url();
        if (!u || u === 'about:blank') continue;
        await f.evaluate(() => {
          try {
            const se = document.scrollingElement || document.documentElement;
            window.scrollTo(0, se.scrollHeight);
            for (const e of Array.from(document.querySelectorAll('*'))) {
              const el = e as HTMLElement;
              if (el.scrollHeight > el.clientHeight + 50) { try { el.scrollTop = el.scrollHeight; } catch (x) { /* ignore */ } }
            }
          } catch (e) { /* ignore */ }
        }).catch(() => { });
      }
      await sleep(3000);
    }
    emit('info', '  文档滚动完成');
  }

  // ⑨ 测验：只检测，绝不点击
  const work = cards ? await cards.evaluate(() =>
    document.querySelectorAll('[class*="ans-job-work"], [class*="ans-job-exam"], [class*="insertwork"]').length > 0,
  ).catch(() => false) : false;

  if (opts.signal?.aborted) {
    base.videos = videoOk.length;
    base.videosOk = videoOk.filter(r => r.ok).length;
    base.docs = docFrames.length;
    base.work = work;
    base.detail = videoOk;
    base.elapsedSec = (Date.now() - t0) / 1000;
    return { ...base, ok: false, reason: 'aborted' };
  }

  const vOk = videoOk.filter(r => r.ok).length;
  base.videos = videoOk.length;
  base.videosOk = vOk;
  base.docs = docFrames.length;
  base.work = work;
  base.detail = videoOk;
  base.elapsedSec = (Date.now() - t0) / 1000;

  const outcome = decideNodeOutcome({ videos: videoOk.length, videosOk: vOk, docs: docFrames.length, work, cardsUncredited });
  base.ok = outcome.ok;
  if (outcome.reason) base.reason = outcome.reason;
  return base;
}

/* ============================ 主流程 ============================ */

const SKIP_RE = /测验|测试|考试|作业|问卷|投票/;

export async function runCourse(
  session: BrowserSession,
  course: ChaoxingCourse,
  opts: RunOptions = {},
): Promise<RunSummary> {
  const emit = makeLogger(opts);
  const t0 = Date.now();
  const summary: RunSummary = {
    course: course.name || course.courseid,
    done: 0, failed: 0, skipped: 0,
    nodes: [], finished: false, before: null, after: null, elapsedSec: 0,
  };

  const mainPage = await session.newPage();
  await mainPage.addInitScript(guardFactory);

  const cpi = await resolveCpi(mainPage, course);
  emit('info', '课程 ' + summary.course + '  courseid=' + course.courseid + ' clazzid=' + course.clazzid + ' cpi=' + cpi);

  // 先看一眼当前进度
  const html0 = await fetchChapterHtml(mainPage, course, cpi, emit);
  summary.before = parseCourseProgress(html0);
  const nodes = parseNodes(html0);
  const todoAll = nodes.filter(n => n.todo);
  const skippedByTitle = todoAll.filter(n => !opts.withWork && SKIP_RE.test(n.title));
  let plan = todoAll.filter(n => opts.withWork || !SKIP_RE.test(n.title));
  // 人工指定：只跑这几个知识点（暂停时在界面上挑的章节）
  if (opts.onlyKeys && opts.onlyKeys.length) {
    const set = new Set(opts.onlyKeys);
    plan = nodes.filter(n => set.has(n.knowledgeId));
    emit('info', '人工指定 ' + plan.length + ' 个知识点，只刷这些');
  }

  if (opts.max && opts.max > 0) plan = plan.slice(0, opts.max);

  emit('info', '知识点 ' + nodes.length + '，待完成 ' + todoAll.length +
    '，标题跳过 ' + skippedByTitle.length + '，本次处理 ' + plan.length +
    (summary.before ? '（当前 ' + summary.before.done + '/' + summary.before.total + '）' : ''));

  if (!plan.length) {
    emit('info', '没有待处理的知识点');
    summary.finished = true;
    summary.elapsedSec = (Date.now() - t0) / 1000;
    return summary;
  }

  // 一门课的限制是统一的，但阶梯是「最高速 → 2x → 1x」：
  // 某章被判没认可就把这门课压到 2x；2x 还不行再压到 1x（保底）
  const startRate = startRateFor(opts);
  let courseRate = startRate;
  emit('info', '这门课从 x' + courseRate + ' 开始（每门课独立计算，不受上一门影响）');

  for (let i = 0; i < plan.length; i++) {
    if (opts.signal?.aborted) { emit('warn', '收到中断，停止后续知识点'); break; }
    const node = plan[i];
    emit('info', '[' + (i + 1) + '/' + plan.length + '] ' + (node.title || node.knowledgeId));

    const np = await session.newPage();
    await np.addInitScript(guardFactory);
    let r: NodeResult;
    try {
      r = await doNode(session, np, course, cpi, node, { ...opts, rateMode: courseRate }, emit);

      // 服务端没认可 → 这门课降一档（最高速 → 2x → 1x），本节点立刻用新速度重刷
      let notCredited = r.videos > 0 && r.videosOk < r.videos;
      let guardDown = 0;
      while (notCredited && courseRate > 1 && guardDown++ < 2 && !opts.signal?.aborted) {
        courseRate = nextCourseRate(courseRate);
        emit('warn', '  这个知识点有 ' + (r.videos - r.videosOk) + ' 个视频没被认可 → 这门课剩下的全部改用 ' +
          courseRate + 'x，本节点重刷');

        await session.releasePage(np);
        const np2 = await session.newPage();
        await np2.addInitScript(guardFactory);
        try {
          r = await doNode(session, np2, course, cpi, node, { ...opts, rateMode: courseRate }, emit);
        } finally {
          await session.releasePage(np2);
        }
        notCredited = r.videos > 0 && r.videosOk < r.videos;
      }
      if (notCredited && courseRate === 1) {
        emit('warn', '  1x 也没被认可，这个知识点先跳过（可能是作业/题目类任务点），继续下一个');
      }
    } catch (e) {
      if (e instanceof CoreError && (e.code === 'CAPTCHA' || e.code === 'NEED_LOGIN' || e.code === 'NO_BROWSER' || e.code === 'REMOTE_USE')) throw e;
      const em = String((e && (e as Error).message) || e);
      if (/Target page, context or browser has been closed|Target closed|browser has been closed|Page crashed|page was closed/i.test(em)) throw e;
      r = {
        knowledgeId: node.knowledgeId, title: node.title, ok: false,
        reason: 'exception: ' + em.slice(0, 120),
        videos: 0, videosOk: 0, docs: 0, work: false, detail: [], elapsedSec: 0,
      };
    }

    summary.nodes.push(r);
    if (r.reason === 'aborted') {
      // 被中断的节点不算处理过，下次重跑会重新拾起
      emit('warn', '  已中断，本节点不计入结果');
      break;
    }
    if (r.ok) summary.done++;
    else if (r.reason === 'work-only' || r.reason === 'no-content' || r.reason === 'face-capture') summary.skipped++;
    else summary.failed++;

    opts.onProgress?.({ done: i + 1, total: plan.length, current: node.title || node.knowledgeId });
    opts.onNodeFinished?.(node, r);

    const tail = r.ok ? 'OK' : (r.reason || 'fail');
    emit(r.ok ? 'info' : 'warn', '  小结 ' + tail + '  视频 ' + r.videosOk + '/' + r.videos + (r.docs ? '，文档 ' + r.docs : '') + (r.work ? '，含测验(跳过)' : '') + '  用时 ' + fmt(r.elapsedSec));

    if (opts.signal?.aborted) break;
    const [lo, hi] = opts.nodeGapMs || [1500, 4000];
    await sleep(lo + Math.random() * Math.max(0, hi - lo));
  }

  // 复核：重新拉章节树，看真实进度（中断了就别再等，Ctrl+C 要秒退）
  if (!opts.signal?.aborted) try {
    const html1 = await fetchChapterHtml(mainPage, course, cpi, emit);
    summary.after = parseCourseProgress(html1);
    const todoLeft = parseNodes(html1).filter(n => n.todo).length;
    if (summary.after) {
      emit('info', '复核 ' + summary.after.done + '/' + summary.after.total +
        (summary.before ? '（+' + (summary.after.done - summary.before.done) + '）' : '') +
        '，剩余待完成 ' + todoLeft);
    }
  } catch (e) {
    emit('warn', '复核失败: ' + (e as Error).message);
  }

  summary.finished = !opts.signal?.aborted;
  summary.elapsedSec = (Date.now() - t0) / 1000;
  return summary;
}
