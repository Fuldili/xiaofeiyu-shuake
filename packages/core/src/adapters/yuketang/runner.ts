/**
 * 雨课堂批量完成：不需要真实播放。
 * 打开视频页拿一条真实心跳（里面带 per-video 的 cc），然后伪造 cp 一路推到底。
 */
import type { Page } from 'playwright-core';
import type { BrowserSession } from '../../browser/session';
import { CoreError } from '../../errors';
import {
  parseHeartbeatBody, pickTemplate, buildHeartbeats, sendHeartbeats,
  type HeartbeatItem,
} from './heartbeat';

async function assertYuketangUsable(page: Page): Promise<void> {
  let url = '';
  try { url = page.url(); } catch { /* ignore */ }
  if (/\/web\?|passport|sso\.yuketang|\/login/i.test(url)) {
    throw new CoreError('CAPTCHA', '雨课堂需要重新扫码登录', '请在弹出的内置浏览器窗口里完成');
  }
  let text = '';
  try { text = await page.locator('body').innerText({ timeout: 1500 }); } catch { /* ignore */ }
  if (/拖动滑块|滑块验证|安全验证|请完成验证|人机验证|操作异常|请输入验证码/.test(text.slice(0, 3000))) {
    throw new CoreError('CAPTCHA', '雨课堂当前页面需要人工验证', '请在弹出的内置浏览器窗口里完成');
  }
}

/* ============================ 类型 ============================ */

export interface YuketangCourse {
  classroomId: string;
  name?: string;
  /** 分数页要带上这两个参数，缺了页面可能不拉数据 */
  universityId?: string;
  platformId?: string;
}

export interface YuketangLeaf {
  id: string;
  nodeId: string;
  name: string;
  progress: number;
}

export interface YuketangChapter {
  courseName: string;
  leaves: YuketangLeaf[];
  /** schedule 里有进度的叶子数 */
  doneCount: number;
  pending: YuketangLeaf[];
}

export interface YuketangRunOptions {
  max?: number;
  signal?: AbortSignal;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  onNodeStart?: (info: { leafId: string; title: string; index: number; total: number }) => void;
  onVideoTick?: (v: { index: number; total: number; currentTime: number; duration: number; rate: number }) => void;
  onNodeFinished?: (leaf: YuketangLeaf, ok: boolean, reason?: string) => void;
  /** 视频之间的随机间隔，默认 [1500, 4000] 毫秒 */
  nodeGapMs?: [number, number];
  /** 只处理这些 leaf id（手动跳转从某个知识点开始时由任务控制器传入） */
  onlyKeys?: string[];
}

export interface YuketangRunResult {
  total: number;
  done: number;
  failed: number;
  skipped: number;
  finished: boolean;
}

/* ============================ 常量 ============================ */

/** 完成阈值：雨课堂 sku_config 里 video_avail_percent 一般是 90 */
const PASS_RATIO = 0.9;
/** 每个视频页的固有开销（打开 + 等模板 + 发 7 批），用于预估 */
const PER_LEAF_SEC = 28;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function scoreUrl(course: YuketangCourse): string {
  const uni = course.universityId || '2784';
  const plat = course.platformId || '3';
  return 'https://www.yuketang.cn/v2/web/studentLog/' + course.classroomId +
    '?university_id=' + uni + '&platform_id=' + plat +
    '&classroom_id=' + course.classroomId + '&content_url=&tab=student_school_report';
}

function videoUrl(course: YuketangCourse, leaf: YuketangLeaf): string {
  const base = 'https://www.yuketang.cn/ai-workspace/lms-graph/' + course.classroomId + '/video/' + leaf.id;
  return leaf.nodeId ? base + '?node_id=' + leaf.nodeId : base;
}

/* ============================ 章节树 + 进度 ============================ */

/**
 * 打开分数页，抓页面自己发的 chapter / schedule 两个接口。
 * 直接打接口不行（服务端要 XTBZ 头），只能借页面之手。
 */
export async function fetchChapter(session: BrowserSession, course: YuketangCourse): Promise<YuketangChapter> {
  const page = await session.newPage();
  try {
    let chapter: any = null;
    let schedule: any = null;
    const onRes = async (res: import('playwright-core').Response) => {
      const u = res.url();
      try {
        if (/lms\/learn\/course\/chapter/.test(u)) chapter = JSON.parse(await res.text());
        else if (/lms\/learn\/course\/schedule/.test(u)) schedule = JSON.parse(await res.text());
      } catch { /* 忽略非 JSON */ }
    };
    page.on('response', onRes as any);

    await page.goto(scoreUrl(course), { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
    for (let i = 0; i < 25 && !(chapter && schedule); i++) {
      if (page.isClosed()) throw new CoreError('NO_BROWSER', '雨课堂页面已关闭，正在重建浏览器');
      await sleep(1000);
    }
    page.off('response', onRes as any);

    if (!chapter) {
      await assertYuketangUsable(page);
      throw new CoreError('PLATFORM', '没拉到雨课堂课程树', '可能是登录态失效，重新扫码试试');
    }

    const courseName = (chapter.data && chapter.data.course_name) || course.name || '';
    const sch: Record<string, number> = (schedule && schedule.data && schedule.data.leaf_schedules) || {};

    const leaves: YuketangLeaf[] = [];
    const walk = (n: any): void => {
      if (!n) return;
      if (Array.isArray(n)) { n.forEach(walk); return; }
      if (typeof n !== 'object') return;
      if (n.id != null && n.leaf_type != null) {
        if (Number(n.leaf_type) === 0) {
          leaves.push({
            id: String(n.id),
            nodeId: String(n.node_id || ''),
            name: String(n.name || ''),
            progress: Number(sch[n.id] ?? 0),
          });
        }
        return;
      }
      for (const k of ['course_chapter', 'chapter_list', 'leaf_list', 'section_leaf_list', 'section_list']) {
        if (n[k]) walk(n[k]);
      }
    };
    walk(chapter.data && chapter.data.course_chapter);

    const pending = leaves.filter(l => l.progress < PASS_RATIO);
    return {
      courseName,
      leaves,
      doneCount: leaves.length - pending.length,
      pending,
    };
  } finally {
    await session.releasePage(page);
  }
}

/* ============================ 单个视频 ============================ */

function attachCollector(page: Page): { items: HeartbeatItem[]; stop: () => void } {
  const items: HeartbeatItem[] = [];
  const onReq = (req: import('playwright-core').Request): void => {
    if (!/video-log\/heartbeat/.test(req.url())) return;
    try {
      const got = parseHeartbeatBody(req.postData());
      if (got.length) items.push(...got);
    } catch { /* ignore */ }
  };
  page.on('request', onReq);
  return { items, stop: () => page.off('request', onReq) };
}

async function readDuration(page: Page): Promise<number> {
  return page.evaluate(() => {
    const list = Array.from(document.querySelectorAll('video')) as HTMLVideoElement[];
    const v = list.find(x => Number.isFinite(x.duration) && x.duration > 0);
    return v ? v.duration : 0;
  }).catch(() => 0);
}

async function pokePlay(page: Page): Promise<void> {
  await page.evaluate(() => {
    const v = document.querySelector('video') as HTMLVideoElement | null;
    if (v) { try { v.muted = true; void v.play().catch(() => { }); } catch { /* ignore */ } }
  }).catch(() => { });
}

/**
 * 打开视频页 → 等页面自己发一条心跳 → 拿模板。
 * 页面加载后约 9 秒会自发一条；等不到就 play 一下，再不行 reload 一次。
 */
async function captureTemplate(
  page: Page,
  url: string,
  leaf: YuketangLeaf,
  emit: (l: 'info' | 'warn' | 'error', m: string) => void,
  signal?: AbortSignal,
): Promise<{ tpl: HeartbeatItem | null; duration: number }> {
  if (page.isClosed()) throw new CoreError('NO_BROWSER', '雨课堂页面已关闭，正在重建浏览器');
  // 监听必须在导航之前挂上：模板心跳是页面加载后自己发的
  const col = attachCollector(page);
  try {
    // 关键：会话里已经开过别的页面（拉章节树）之后，新页面不在前台就**不会**发 loadstart 心跳。
    // 实测 bringToFront 前后：0 条 vs 6 条。headless 下也要调。
    await page.bringToFront().catch(() => { });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 70000 }).catch(() => { });
    let tpl: HeartbeatItem | null = null;
    let duration = 0;

    // 实测：刚打开页面时播放器不会自己发 loadstart，戳一次 play 之后才会。
    // 所以早点戳（2 秒）、早点 reload（7 秒），比原来 5/11 秒快 4~5 秒；
    // 14 秒还没到再 reload 一次，命中率更高。
    // 每秒戳一次 play（便宜），戳中了播放器才会发 loadstart 心跳；
    // 只在确实没动静时才 reload（8s / 16s 各一次）
    // 实测：首次导航几乎拿不到 loadstart 心跳，reload 之后才发。
    // 与其等 8 秒再 reload，不如 2.5 秒就 reload，直接走"一定能拿到"的那条路。
    let poked = 0;
    let reloaded = 0;
    const tplStart = Date.now();
    for (let i = 0; i < 24; i++) {
      if (signal?.aborted) return { tpl: null, duration };
      if (page.isClosed()) throw new CoreError('NO_BROWSER', '雨课堂页面已关闭，正在重建浏览器');
      tpl = pickTemplate(col.items, leaf.id);
      duration = await readDuration(page);
      if (tpl && duration > 0) return { tpl, duration };
      if (i >= 1) { await pokePlay(page); poked++; }

      const due = reloaded === 0 ? 2500 : reloaded === 1 ? 9000 : 18000;
      if (Date.now() - tplStart >= due && reloaded < 3) {
        reloaded++;
        emit('warn', '    模板还没到，reload 一次（第 ' + reloaded + ' 次）');
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => { });
        await sleep(800);
        await pokePlay(page);
      }
      await sleep(1000);
    }
    emit('warn', '    戳播放 ' + poked + ' 次仍未拿到模板');
    if (page.isClosed()) throw new CoreError('NO_BROWSER', '雨课堂页面已关闭，正在重建浏览器');
    return { tpl, duration };
  } finally {
    col.stop();
  }
}

/* ============================ 主流程 ============================ */

export async function runCourse(
  session: BrowserSession,
  course: YuketangCourse,
  opts: YuketangRunOptions = {},
): Promise<YuketangRunResult> {
  const emit = (level: 'info' | 'warn' | 'error', msg: string) => {
    opts.onLog?.(level, msg);
  };

  const chapter = await fetchChapter(session, course);
  emit('info', '课程 ' + chapter.courseName + '：视频 ' + chapter.leaves.length +
    ' 个，已完成 ' + chapter.doneCount + '，待完成 ' + chapter.pending.length);

  let todo = chapter.pending.slice();
  if (opts.onlyKeys && opts.onlyKeys.length) {
    const allow = new Set(opts.onlyKeys);
    todo = todo.filter(l => allow.has(l.id));
  }
  if (opts.max && opts.max > 0) todo = todo.slice(0, opts.max);

  if (!todo.length) {
    emit('info', '没有待完成的视频');
    return { total: 0, done: 0, failed: 0, skipped: 0, finished: true };
  }

  const page = await session.newPage();
  let done = 0;
  let failed = 0;
  try {
    for (let i = 0; i < todo.length; i++) {
      if (opts.signal?.aborted) break;
      const leaf = todo[i];
      opts.onNodeStart?.({ leafId: leaf.id, title: leaf.name, index: i + 1, total: todo.length });
      emit('info', '[' + (i + 1) + '/' + todo.length + '] ' + leaf.name + '  (已有 ' + (leaf.progress * 100).toFixed(1) + '%)');

      const { tpl, duration } = await captureTemplate(page, videoUrl(course, leaf), leaf, emit, opts.signal);

      if (!tpl) {
        await assertYuketangUsable(page);
        emit('warn', '  等不到心跳模板，跳过');
        failed++;
        opts.onNodeFinished?.(leaf, false, 'no-template');
        continue;
      }
      if (!duration) {
        emit('warn', '  拿不到视频时长（可能被代理拦了），跳过');
        failed++;
        opts.onNodeFinished?.(leaf, false, 'no-duration');
        continue;
      }

      emit('info', '  时长 ' + Math.round(duration) + 's  cc=' + String(tpl.cc || '').slice(0, 8) +
        '..  sq=' + tpl.sq + '  已有 ' + Math.round(leaf.progress * 100) + '%');

      // loadstart 模板里可能没有 pg，补上（blast.mjs 的心跳里是 <leaf>_yrel）
      if (!tpl.pg) tpl.pg = leaf.id + '_yrel';
      const items = buildHeartbeats(tpl, duration, duration * leaf.progress, 40);
      const started = Date.now();
      const res = await sendHeartbeats(page, items, {
        batchSize: 6,
        gapMs: 600,
        onBatch: (sent, total, status) => {
          if (status !== 200) return;
          const elapsed = Math.max(0.5, (Date.now() - started) / 1000);
          const cp = duration * (sent / total);
          opts.onVideoTick?.({
            index: 1, total: 1,
            currentTime: cp,
            duration,
            rate: Math.round((cp / elapsed) * 10) / 10,
          });
        },
      });

      const ok = res.ok > 0 && res.lastStatus === 200;
      emit(ok ? 'info' : 'warn', '  上报 ' + res.ok + '/' + res.total + ' 条，' + res.batches + ' 批，最后状态 ' + res.lastStatus);
      if (ok) done++; else failed++;
      opts.onNodeFinished?.(leaf, ok, ok ? undefined : 'send-failed:' + res.lastStatus);

      const [lo, hi] = opts.nodeGapMs || [1500, 4000];
      await sleep(lo + Math.random() * Math.max(0, hi - lo));
    }
  } finally {
    await session.releasePage(page);
  }

  return { total: todo.length, done, failed, skipped: 0, finished: !opts.signal?.aborted };
}

/** 给任务控制器用的预估：每个视频页固定开销 + 发送批次 */
export function estimateSeconds(pending: number): number {
  return pending * PER_LEAF_SEC;
}
