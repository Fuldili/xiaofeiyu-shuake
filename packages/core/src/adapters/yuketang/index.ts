import { platformMeta, type Catalog, type CourseRef } from '@cp/shared';
import type { Adapter, AuthState } from '../types';
import { sleep } from '../types';
import { CoreError } from '../../errors';
import { info, warn } from '../../log';
import type { BrowserSession } from '../../browser/session';

const HOME = 'https://www.yuketang.cn/v2/web/index';
const LOGIN = 'https://www.yuketang.cn/web?next=/v2/web/index&type=3';
// identity=2 是学生视角；不带这个参数接口只回 400000「缺少必要字段identity」
const API_COURSES = '/v2/api/web/courses/list?identity=2';
const API_USER = '/v2/api/web/userinfo';

interface RawCourse {
  classroomId: string;
  name: string;
  teacher?: string;
  progress?: string;
}

function isLoginUrl(url: string): boolean {
  // 未登录时 /v2/web/index 会被重定向到 /web?next=...&type=3 这个扫码登录页
  if (/\/web\?/.test(url)) return true;
  return /\/login|passport|sso\.yuketang|account\.yuketang/i.test(url);
}

function extractAccount(): string | undefined {
  const el = document.querySelector('[class*="userName"], [class*="user-name"], [class*="nickname"], [class*="avatar"] span');
  const raw = ((el && el.textContent) || '').replace(/\s+/g, ' ').trim();
  if (!raw) return undefined;
  const txt = raw
    .replace(/(个人中心|下载安装包|退出|消息|设置|登录|注册).*$/, '')
    .replace(/^你好[，,\s]*/, '')
    .trim();
  return (txt || raw).slice(0, 24);
}

/** 页面里跑：直接打课表接口，比抠 DOM 稳 */
async function callApi(page: import('playwright-core').Page, path: string): Promise<{ status: number; data: any; text: string }> {
  return page.evaluate(async (p) => {
    try {
      const r = await fetch(p, { credentials: 'include', headers: { accept: 'application/json' } });
      const text = await r.text();
      let data: any = null;
      try { data = JSON.parse(text); } catch { data = null; }
      return { status: r.status, data, text: text.slice(0, 300) };
    } catch (e) {
      return { status: 0, data: null, text: String(e).slice(0, 200) };
    }
  }, path);
}

/**
 * 课表接口的返回结构在不同版本里不一样，用一次深度扫描把「像课堂的对象」捞出来。
 * 判据：有 classroom_id / classroomId 这类字段，且带 course_name / name。
 */
function pickCourses(payload: any): RawCourse[] {
  const out: RawCourse[] = [];
  const seen = new Set<string>();
  const idKeys = ['classroom_id', 'classroomId', 'classroomid', 'classroomID'];
  const nameKeys = ['course_name', 'courseName', 'name', 'title'];

  const visit = (node: any, depth: number): void => {
    if (!node || typeof node !== 'object' || depth > 7) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item, depth + 1);
      return;
    }
    let id: string | null = null;
    for (const k of idKeys) {
      const v = node[k];
      if (typeof v === 'number' && v > 1000) { id = String(v); break; }
      if (typeof v === 'string' && /^\d{4,}$/.test(v)) { id = v; break; }
    }
    if (id) {
      let name = '';
      // 雨课堂这个接口里 name 是"班级名"（2026秋-材料科学与工程251班），
      // 真正的课程名在 course.name 里，优先用它
      const courseObj = node.course && typeof node.course === 'object' ? node.course : null;
      if (courseObj && typeof courseObj.name === 'string' && courseObj.name.trim()) {
        name = courseObj.name.trim();
      }
      if (!name) {
        for (const k of nameKeys) {
          const v = node[k];
          if (typeof v === 'string' && v.trim()) { name = v.trim(); break; }
        }
      }
      if (name && !seen.has(id)) {
        seen.add(id);
        let teacher = '';
        const t = node.teacher;
        if (t && typeof t === 'object' && typeof t.name === 'string') teacher = t.name.trim();
        if (!teacher && typeof t === 'string') teacher = t.trim();
        if (!teacher) {
          for (const k of ['teacher_name', 'teacherName', 'lecturer']) {
            const v = node[k];
            if (typeof v === 'string' && v.trim()) { teacher = v.trim(); break; }
          }
        }
        out.push({ classroomId: id, name: name.slice(0, 60), teacher: teacher || undefined });
        return;
      }
    }
    for (const k of Object.keys(node)) visit(node[k], depth + 1);
  };

  visit(payload, 0);
  return out;
}

function extractCoursesFromDom(): RawCourse[] {
  const out: RawCourse[] = [];
  const seen = new Set<string>();
  for (const a of Array.from(document.querySelectorAll('a')) as HTMLAnchorElement[]) {
    const href = a.getAttribute('href') || '';
    const m = /(?:studentLog|classroom)\/(\d{5,})/.exec(href);
    if (!m) continue;
    const id = m[1];
    if (seen.has(id)) continue;
    seen.add(id);
    const card = a.closest('li, div[class*=card], div[class*=item], div[class*=course]') as HTMLElement | null;
    const text = ((card && card.innerText) || a.innerText || '').replace(/\r/g, '');
    const lines = text.split('\n').map(s => s.trim()).filter(Boolean);
    const name = lines.find(l => l.length >= 3 && l.length <= 40) || ('课堂 ' + id);
    out.push({ classroomId: id, name: name.slice(0, 60) });
  }
  return out;
}

async function openHome(session: BrowserSession): Promise<import('playwright-core').Page> {
  const page = await session.page();
  info('yuketang', '打开 ' + HOME);
  await page.goto(HOME, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => { });
  await sleep(4000);
  return page;
}

/** 只用接口回执判断登录：登录页 URL 本身不会让成功的登录被漏掉。 */
export function isYuketangAuthProbe(probe: { status?: number; data?: any } | null | undefined): boolean {
  if (!probe || probe.status !== 200) return false;
  const data = probe.data;
  if (!data || typeof data !== 'object') return false;
  const code = typeof data.errcode === 'number' ? data.errcode : 0;
  return code === 0;
}

async function auth(session: BrowserSession, opts: { navigate?: boolean; page?: import('playwright-core').Page } = {}): Promise<AuthState> {
  // 登录流程里必须盯住"用户正在扫码的那个页面"，不能随便取最新的页
  const page = opts.page || (opts.navigate === false ? await session.page() : await openHome(session));
  const probe = await callApi(page, API_COURSES);
  if (!isYuketangAuthProbe(probe)) return { loggedIn: false };
  const account = await page.evaluate(extractAccount).catch(() => undefined);
  return { loggedIn: true, account: account || undefined };
}

async function listCourses(session: BrowserSession): Promise<Catalog> {
  const page = await openHome(session);
  if (isLoginUrl(page.url())) {
    throw new CoreError('NEED_LOGIN', '雨课堂未登录', '点「登录」用微信扫码');
  }

  const res = await callApi(page, API_COURSES);
  const errcode = res.data && typeof res.data.errcode === 'number' ? res.data.errcode : 0;
  const errmsg = res.data && typeof res.data.errmsg === 'string' ? res.data.errmsg : '';
  if (res.status === 401 || errcode === 401002 || errcode === 401) {
    throw new CoreError('NEED_LOGIN', '雨课堂登录态过期' + (errmsg ? '（' + errmsg + '）' : ''), '点「登录」重新扫码');
  }
  if (errcode && errcode !== 0) {
    warn('yuketang', '课表接口返回 errcode=' + errcode + ' errmsg=' + errmsg);
  }

  let raw: RawCourse[] = res.status === 200 && res.data ? pickCourses(res.data) : [];
  // 登录态没生效时，服务端也可能返回 200 + 空列表
  if (!raw.length) {
    await page.evaluate(() => { window.scrollTo(0, document.body.scrollHeight); }).catch(() => { });
    await sleep(1500);
    raw = await page.evaluate(extractCoursesFromDom).catch(() => []);
    if (raw.length) info('yuketang', '接口没给数据，退回 DOM 解析');
  }
  if (!raw.length) {
    warn('yuketang', '课表为空 status=' + res.status + ' body=' + res.text.slice(0, 160));
    throw new CoreError('PLATFORM', '没读到课程列表', '可能是接口改版；用 pnpm cli catalog yuketang 看日志里的原始返回');
  }

  let account = await page.evaluate(extractAccount).catch(() => undefined);
  if (!account) {
    const u = await callApi(page, API_USER);
    if (u.status === 200 && u.data) {
      const d = u.data.data || u.data;
      account = d.name || d.nickname || d.username || d.user_name || undefined;
    }
  }

  const courses: CourseRef[] = raw.map(r => ({
    platform: 'yuketang' as const,
    id: r.classroomId,
    name: r.name,
    teacher: r.teacher,
    flags: [],
    ref: { classroomId: r.classroomId },
  }));

  info('yuketang', '拉到 ' + courses.length + ' 门课');
  return { platform: 'yuketang', account: account || 'unknown', fetchedAt: new Date().toISOString(), courses };
}

export const yuketangAdapter: Adapter = {
  id: 'yuketang',
  meta: { ...platformMeta('yuketang'), loginUrl: LOGIN },
  isLoginUrl,
  auth,
  listCourses,
};
