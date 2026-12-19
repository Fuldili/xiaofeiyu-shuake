import { platformMeta, type Catalog, type CourseRef } from '@cp/shared';
import type { Adapter, AuthState } from '../types';
import { sleep } from '../types';
import { CoreError } from '../../errors';
import { info, warn } from '../../log';
import type { BrowserSession } from '../../browser/session';

const HOME = 'https://i.chaoxing.com';
/** 直接打课程列表页，比从新的学工一体化首页（i.chaoxing.com/base）点进去稳 */
const COURSE_LIST =
  'https://mooc1.chaoxing.com/visit/courselistdata?courseType=1&courseFolderId=0&baseEducation=0&superstarClass=0&source=0&student=1';

interface RawCourse {
  courseid: string;
  clazzid: string;
  cpi: string;
  name: string;
  teacher: string;
  startedAt: string;
  progress: { done: number; total: number; pct: number } | null;
}

/** 学习通的风控页：antispiderShowVerify.ac / 验证码页 */
function isVerifyUrl(url: string): boolean {
  return /antispider|showverify|verifycode|captcha/i.test(url);
}

function isLoginUrl(url: string): boolean {
  return /passport2?\.chaoxing\.com/i.test(url) || /\/login\.?\w*\?/i.test(url);
}

/** 登录轮询用的判定：只认真正的认证 Cookie，不依赖页面停在哪个 URL。 */
export function hasChaoxingAuthCookie(cookies: Array<{ name?: string; value?: string }>): boolean {
  return cookies.some(c => !!c.value && (c.name === '_uid' || c.name === 'SESSID' || c.name === 'UID'));
}

const AUTH_COOKIE_URLS = [
  'https://chaoxing.com',
  'https://i.chaoxing.com',
  'https://mooc1.chaoxing.com',
  'https://passport2.chaoxing.com',
];

/**
 * 页面里跑：把课表从 DOM 里抠出来。必须自包含。
 * 以 li 为单位解析 —— 每门课有多个 a（封面 + 标题）指向同一个 stucoursemiddle，
 * 按 <a> 遍历会重复，而且封面那个 a 的文本是空的。
 */
function extractCourses(): RawCourse[] {
  const out: RawCourse[] = [];
  const seen = new Set<string>();

  const parseHref = (href: string) => {
    const qs = href.indexOf('?');
    if (qs < 0) return null;
    const q = new URLSearchParams(href.slice(qs + 1));
    const courseid = q.get('courseid') || '';
    const clazzid = q.get('clazzid') || '';
    if (!/^\d+$/.test(courseid) || !/^\d+$/.test(clazzid)) return null;
    return { courseid, clazzid, cpi: q.get('cpi') || '' };
  };

  const readOne = (a: HTMLAnchorElement, scope: Element | null): RawCourse | null => {
    const ids = parseHref(a.getAttribute('href') || '');
    if (!ids) return null;
    const key = ids.courseid + '/' + ids.clazzid;
    if (seen.has(key)) return null;
    seen.add(key);

    const box = (scope || a) as HTMLElement;
    const text = (box.innerText || '').replace(/\r/g, '');
    const flat = text.replace(/\s+/g, ' ').trim();

    let name = '';
    const nameEl = box.querySelector('h3 a, h3, a.color1, .course-name, [class*="course-title"]') as HTMLElement | null;
    if (nameEl && nameEl.innerText.trim()) name = nameEl.innerText.trim();
    else if (a.innerText.trim()) name = a.innerText.trim();
    if (!name) {
      // 没有结构化标题元素时，从整块文本里剥掉已知噪声
      name = flat
        .replace(/移动到/g, '')
        .replace(/开课时间[：:][^ ]*/g, '')
        .replace(/^[\s\S]*?(?:大学|学院)(?:[\s\-_:：·|]+|$)/, '')
        .trim();
    }

    let teacher = '';
    const info = box.querySelector('.course-info, [class*="course-info"]') as HTMLElement | null;
    const infoText = (info ? info.innerText : flat).replace(/\s+/g, ' ');
    const afterName = infoText.replace(name, '').replace(/开课时间[：:].*$/, '').trim();
    const parts = afterName.split(' ').filter(Boolean);
    if (parts.length) teacher = parts[parts.length - 1].slice(0, 12);

    let progress: RawCourse['progress'] = null;
    const pm = /任务点进度[：:]\s*(\d+)\s*\/\s*(\d+)\s*(\d+(?:\.\d+)?)\s*%/.exec(flat);
    if (pm) progress = { done: Number(pm[1]), total: Number(pm[2]), pct: Number(pm[3]) };

    const sm = /开课时间[：:]\s*(\d{4}-\d{2}-\d{2})/.exec(flat);
    const startedAt = sm ? sm[1] : '';

    return { courseid: ids.courseid, clazzid: ids.clazzid, cpi: ids.cpi, name: name.slice(0, 60), teacher, startedAt, progress };
  };

  // 主路径：按 li 解析
  for (const li of Array.from(document.querySelectorAll('li'))) {
    const a = li.querySelector('a[href*="stucoursemiddle"]') as HTMLAnchorElement | null;
    if (!a) continue;
    const r = readOne(a, li);
    if (r) out.push(r);
  }

  // 兜底：列表结构变了（没有 li）时退回按 a 解析
  if (!out.length) {
    for (const a of Array.from(document.querySelectorAll('a[href*="stucoursemiddle"]')) as HTMLAnchorElement[]) {
      const box = a.closest('div[class], li') as HTMLElement | null;
      const r = readOne(a, box);
      if (r) out.push(r);
    }
  }

  return out;
}

function extractAccount(): string | undefined {
  const el = document.querySelector('.userName, .personName, [class*="userName"], [class*="personName"], [class*="nick"]');
  const txt = ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  return txt ? txt.slice(0, 30) : undefined;
}

async function openHome(session: BrowserSession): Promise<import('playwright-core').Page> {
  const page = await session.page();
  info('chaoxing', '打开课程列表');
  await page.goto(COURSE_LIST, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
  await sleep(2500);
  return page;
}

async function auth(session: BrowserSession, opts: { navigate?: boolean; page?: import('playwright-core').Page } = {}): Promise<AuthState> {
  const page = opts.page || (opts.navigate === false ? await session.page() : await openHome(session));
  if (opts.navigate === false) {
    // 登录窗口可能停在 passport、二维码页或第三方 OAuth 中转页，按 Cookie 判断才不漏登录
    if (isVerifyUrl(page.url())) return { loggedIn: false };
    const cookies = await session.cookiesFor(AUTH_COOKIE_URLS, page);
    if (!hasChaoxingAuthCookie(cookies)) return { loggedIn: false };
    const account = await page.evaluate(extractAccount).catch(() => undefined);
    return { loggedIn: true, account: account || undefined };
  }
  // 复核阶段：导航到课程列表再判断
  if (isLoginUrl(page.url())) return { loggedIn: false };
  if (isVerifyUrl(page.url())) return { loggedIn: false };
  const account = await page.evaluate(extractAccount).catch(() => undefined);

  let hasCourses = await page.evaluate(() => document.querySelectorAll('a[href*="stucoursemiddle"]').length).catch(() => 0);
  // 课表有时整个渲染在 iframe 里，只看主页面会误判成"没登录"
  if (!hasCourses) {
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      const n = await f.evaluate(() => document.querySelectorAll('a[href*="stucoursemiddle"]').length).catch(() => 0);
      if (n > 0) { hasCourses = n; break; }
    }
  }
  if (hasCourses > 0) return { loggedIn: true, account: account || undefined };

  // 没有课程链接时再看登录 cookie：有 _uid / SESSID 就算登录了（可能是号里确实没课）
  const hasCookie = await page.evaluate(() => /(?:^|;\s*)(_uid|SESSID|UID)=/.test(document.cookie)).catch(() => false);
  if (hasCookie) return { loggedIn: true, account: account || undefined };

  // 最后再看页面上的用户信息
  const hasUser = await page.evaluate(() => /退出|个人中心|我的课程|我的笔记/.test(document.body.innerText)).catch(() => false);
  return { loggedIn: hasUser, account: account || undefined };
}

async function listCourses(session: BrowserSession): Promise<Catalog> {
  const page = await openHome(session);
  if (isLoginUrl(page.url())) {
    throw new CoreError('NEED_LOGIN', '学习通未登录', '点「登录」在弹出的窗口里登录一次，登录态会留在本机 profile 里');
  }
  if (isVerifyUrl(page.url())) {
    throw new CoreError('CAPTCHA', '学习通要你过人机验证', '已经帮你把窗口打开，在窗口里完成验证后点「刷新课表」');
  }

  let raw: RawCourse[] = [];
  // 列表页有时整体嵌在 iframe 里，两种都试
  const main = await page.evaluate(extractCourses).catch(() => []);
  raw = main;
  if (!raw.length) {
    for (const f of page.frames()) {
      if (f === page.mainFrame()) continue;
      const got = await f.evaluate(extractCourses).catch(() => []);
      if (got.length) { raw = got; break; }
    }
  }

  if (!raw.length) {
    const text = await page.evaluate(() => (document.body.innerText || '').slice(0, 200)).catch(() => '');
    warn('chaoxing', '没解析到课程 url=' + page.url() + ' text=' + text.replace(/\s+/g, ' '));
    if (isVerifyUrl(page.url()) || /验证码|操作异常/.test(text)) {
      throw new CoreError('CAPTCHA', '学习通要你过人机验证', '已经帮你把窗口打开，在窗口里完成验证后点「刷新课表」');
    }
    throw new CoreError('PLATFORM', '没读到课程列表', '页面可能改版；用 pnpm cli catalog chaoxing 看日志');
  }

  const account = (await page.evaluate(extractAccount).catch(() => undefined)) || ('cpi ' + raw[0].cpi);
  const courses: CourseRef[] = raw.map(r => ({
    platform: 'chaoxing' as const,
    id: r.courseid + ':' + r.clazzid,
    name: r.name || '未命名课程',
    teacher: r.teacher || undefined,
    startedAt: r.startedAt || undefined,
    progress: r.progress || undefined,
    flags: [],
    ref: { courseid: r.courseid, clazzid: r.clazzid, cpi: r.cpi },
  }));

  info('chaoxing', '拉到 ' + courses.length + ' 门课');
  return { platform: 'chaoxing', account, fetchedAt: new Date().toISOString(), courses };
}

export const chaoxingAdapter: Adapter = {
  id: 'chaoxing',
  meta: platformMeta('chaoxing'),
  isLoginUrl,
  auth,
  listCourses,
};
