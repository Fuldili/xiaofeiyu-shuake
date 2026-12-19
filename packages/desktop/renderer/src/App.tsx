import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  AppInfo, Catalog, CourseRef, LogLine, PlatformId, PlatformState,
  RpcEvent, RunState, TaskLogEvent, TaskNodeRef, TaskPlanEvent, TaskProgressEvent, UpdateInfo,
} from '@cp/shared';
import { bridge, call, type AppSettings, type UpdateProgress } from './bridge';
import { filterCourses } from '@cp/shared';
import { DEFAULT_THEME, applyTheme, injectCustomCss, mergeTheme, type Theme } from './theme';
import logoGif from './assets/logo.gif';
import logoStatic from './assets/logo-static.png';
import qrWechat from './assets/qr-wechat.png';
import qrAlipay from './assets/qr-alipay.jpg';

const DEFAULT_SETTINGS: AppSettings = {
  closeAction: 'ask',
  logoAnimated: true,
  notifyOnDone: true,
  clearCacheOnStop: true,
  autoResumeAfterUse: true,
  sidebarCollapsed: false,
  faceCapture: 'skip',
  rateMode: 2,
  nodeGapSec: 3,
  preventSleep: true,
  autoUpdate: true,
  conflictWarning: true,
  showDisclaimer: true,
  videoPane: true,
  cacheCleanDays: 7,
};

/** 学习通可选倍速：自动 + 常规档位 + 几个更保守的低速保险档（雨课堂不使用这些档位） */
const CHAOXING_RATE_PRESETS: number[] = [1, 1.5, 2, 4, 8, 16];
const cxRateLabel = (n: number) => n + 'x' + (n === 1 || n === 1.5 || n === 2 ? ' 保险' : '');
import { UI_PLATFORMS, uiPlatform } from './platforms';

type PageId = PlatformId | 'settings' | 'disclaimer' | 'support' | 'community' | 'about';

const GITHUB_URL = 'https://github.com/Fuldili/xiaofeiyu-shuake';

interface Toast {
  kind: 'info' | 'error';
  text: string;
}

type UpdatePhase = 'idle' | 'downloading' | 'verifying' | 'extracting' | 'installing' | 'error';
interface UpdateModalState {
  info: UpdateInfo | null;
  error?: string;
  fallbackUrl: string;
}

interface EstimateState {
  totalSec: number;
  todo: number;
}

interface ScanProgress {
  done: number;
  total: number;
}

function hexToRgba(hex: string, alpha: number): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return 'rgba(74, 168, 255, ' + alpha + ')';
  const n = parseInt(m[1], 16);
  return 'rgba(' + ((n >> 16) & 255) + ', ' + ((n >> 8) & 255) + ', ' + (n & 255) + ', ' + alpha + ')';
}

function fmtClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0');
}

function ratio(c: CourseRef): number {
  if (!c.progress || !c.progress.total) return 0;
  return Math.min(1, c.progress.done / c.progress.total);
}

function fmtDuration(sec: number): string {
  if (!sec || sec <= 0) return '0 分钟';
  const h = Math.floor(sec / 3600);
  const m = Math.round((sec % 3600) / 60);
  if (h > 0) return h + ' 小时 ' + m + ' 分';
  return Math.max(1, m) + ' 分钟';
}

/* ---------------- 课程行 ---------------- */

function CourseRow(props: { course: CourseRef; checked: boolean; onToggle: (id: string) => void }) {
  const { course, checked, onToggle } = props;
  const pct = Math.round(ratio(course) * 100);
  return (
    <label className={'course' + (checked ? ' course--on' : '')}>
      <input type="checkbox" checked={checked} onChange={() => onToggle(course.id)} />
      <div className="course__body">
        <div className="course__top">
          <span className="course__name" title={course.name}>{course.name}</span>
          {course.progress ? (
            <span className="course__prog">{course.progress.done}/{course.progress.total}</span>
          ) : (
            <span className="course__prog course__prog--none">无进度数据</span>
          )}
        </div>
        <div className="course__meta">
          <span className="course__id">{course.teacher || course.id}</span>
          <div className="bar">
            <div className="bar__fill" style={{ width: pct + '%' }} />
          </div>
          <span className="course__pct">{pct}%</span>
        </div>
      </div>
    </label>
  );
}

/* ---------------- 刷课面板 ---------------- */

interface RunPanelProps {
  platform: PlatformId;
  selectedCount: number;
  estimate: EstimateState | null;
  estimating: boolean;
  state: RunState;
  progress: TaskProgressEvent | null;
  error?: string;
  logs: TaskLogEvent[];
  busy: boolean;
  rateMode: AppSettings['rateMode'];
  onRateMode: (v: AppSettings['rateMode']) => void;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  autoResumeAfterUse: boolean;
  onAutoResumeAfterUseChange: (v: boolean) => void;
}

function RunPanel(props: RunPanelProps) {
  const { platform, selectedCount, estimate, estimating, state, progress, error, logs, busy, rateMode, onRateMode, autoResumeAfterUse, onAutoResumeAfterUseChange } = props;
  const [open, setOpen] = useState(true);
  const [onlyError, setOnlyError] = useState(false);
  const [pinned, setPinned] = useState(true);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const shown = onlyError ? logs.filter(l => l.level === 'error' || l.level === 'warn') : logs;
  const idleish = state === 'idle' || state === 'done' || state === 'failed';
  const running = state === 'running' || state === 'paused';
  const pct = progress && progress.total ? Math.round((progress.done / progress.total) * 100) : 0;

  // 用户手动上滚时暂停自动滚动，滚回底部再恢复
  useEffect(() => {
    const el = boxRef.current;
    if (!el || !open || !pinned) return;
    el.scrollTop = el.scrollHeight;
  }, [logs, open, pinned]);

  const onLogScroll = () => {
    const el = boxRef.current;
    if (!el) return;
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
    setPinned(atBottom);
  };

  const copyAll = async () => {
    const text = shown.map(l => new Date(l.at).toLocaleTimeString('zh-CN', { hour12: false }) + '  ' + l.msg).join('\n');
    if (bridge && bridge.copyText) await bridge.copyText(text);
  };

  return (
    <div className="run">
      <div className="run__bar">
        <div className="run__info">
          {idleish ? (
            <>
              已选 <b>{selectedCount}</b> 门课
              {estimating ? <span className="run__dim"> · 正在扫描任务点…</span>
                : estimate ? <span className="run__dim"> · 预计 {fmtDuration(estimate.totalSec)}（{estimate.todo} 个待完成知识点{platform === 'chaoxing' ? '，按 ' + (rateMode === 'auto' ? '自动最高' : cxRateLabel(rateMode)) + ' 估算' : ''}）</span>
                  : selectedCount > 0 ? <span className="run__dim"> · 时长待计算</span> : null}
              {state === 'done' ? <span className="run__ok"> · 已完成</span> : null}
              {state === 'failed' ? <span className="run__err"> · {error || '任务失败'}</span> : null}
            </>
          ) : (
            <>
              {state === 'running' ? '刷课中' : state === 'paused' ? '已暂停' : '正在停止'}
              {progress
                ? <span className="run__dim"> · {progress.done}/{progress.total} 个知识点 · 剩余 {fmtDuration(progress.remainingSec)}</span>
                : <span className="run__dim"> · 正在扫描任务点…</span>}
            </>
          )}
        </div>
        <div className="run__actions">
          {platform === 'chaoxing' ? (
            <select
              className="select run__autoresume"
              value={autoResumeAfterUse ? 'auto' : 'manual'}
              title="用户在别处打开学习通任务点时：自动等待重试，还是只暂停等手动继续"
              onChange={(e) => onAutoResumeAfterUseChange(e.target.value === 'auto')}
            >
              <option value="auto">自动等待并重试续刷</option>
              <option value="manual">只暂停，等我手动点继续</option>
            </select>
          ) : null}
          {platform === 'chaoxing' ? (
            <select
              className="select run__rate"
              value={String(rateMode)}
              disabled={!idleish || busy}
              title="学习通开始刷课时的初始倍速（雨课堂不使用倍速）"
              onChange={(e) => onRateMode(e.target.value === 'auto' ? 'auto' : Number(e.target.value))}
            >
              <option value="auto">自动最高</option>
              {CHAOXING_RATE_PRESETS.map(n => <option key={n} value={String(n)}>{cxRateLabel(n)}</option>)}
              {typeof rateMode === 'number' && !CHAOXING_RATE_PRESETS.includes(rateMode)
                ? <option value={String(rateMode)}>{rateMode}x 自定义</option> : null}
            </select>
          ) : null}
          {idleish ? (
            <button
              className="btn btn--primary"
              disabled={!selectedCount || busy || estimating}
              title={estimating ? '还在解析知识点，解析完再开始' : undefined}
              onClick={props.onStart}
            >
              {busy ? '启动中…' : estimating ? '解析中…' : '开始刷课'}
            </button>
          ) : null}
          {state === 'running' ? (
            <>
              <button className="btn" onClick={props.onPause}>暂停</button>
              <button className="btn btn--danger" onClick={props.onStop}>停止</button>
            </>
          ) : null}
          {state === 'paused' ? (
            <>
              <button className="btn btn--primary" onClick={props.onResume}>继续</button>
              <button className="btn btn--danger" onClick={props.onStop}>停止</button>
            </>
          ) : null}
          {state === 'stopping' ? <button className="btn" disabled>正在停止…</button> : null}
        </div>
      </div>

      {running && progress ? (
        <div className="run__progress">
          <div className="bar bar--lg">
            <div className="bar__fill" style={{ width: pct + '%' }} />
          </div>
          <span className="run__pct">{pct}%</span>
          <span className="run__cur">
            {progress.current || '—'}
            {progress.video ? (
              <span className="run__video">
                {' · 视频 ' + progress.video.index + '/' + progress.video.total +
                 ' · ' + fmtClock(progress.video.currentTime) + ' / ' + fmtClock(progress.video.duration) +
                 ' · x' + progress.video.rate}
              </span>
            ) : null}
          </span>
        </div>
      ) : null}

      <div className="run__logs">
        <div className="run__logbar">
          <button className="run__logtoggle" onClick={() => setOpen(v => !v)}>
            {open ? '▼' : '▶'} 日志（{logs.length}）
          </button>
          {open ? (
            <>
              <button className={'run__logchip' + (onlyError ? ' run__logchip--on' : '')} onClick={() => setOnlyError(v => !v)}>
                只看告警/错误
              </button>
              <button className="run__logchip" onClick={() => void copyAll()}>复制全部</button>
              {!pinned ? <span className="run__logpinned">已暂停自动滚动</span> : null}
            </>
          ) : null}
        </div>
        {open ? (
          <div className="run__logbody" ref={boxRef} onScroll={onLogScroll}>
            {shown.length === 0 ? <div className="logline logline--dim">暂无日志</div> : null}
            {shown.map((l, i) => (
              <div key={i} className={'logline logline--' + l.level}>
                <span className="logline__t">{new Date(l.at).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                {l.msg}
              </div>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/* ---------------- 侧边栏 ---------------- */

/** 自己画的鲸鱼尾巴（不引用任何第三方素材），任务运行时才跳 */
function WhaleTail(props: { active: boolean }) {
  return (
    <svg
      className={'whale-tail' + (props.active ? ' whale-tail--active' : '')}
      viewBox="0 0 24 24"
      width="16"
      height="16"
      aria-hidden="true"
    >
      <path
        d="M4 14 C 4 8, 10 6, 12 10 C 14 6, 20 8, 20 14 C 16 12, 13 13, 12 16 C 11 13, 8 12, 4 14 Z"
        fill="currentColor"
      />
      <circle cx="12" cy="19" r="1.5" fill="currentColor" />
    </svg>
  );
}

const PAGE_ICONS: Record<string, string> = {
  settings: '⚙',
  disclaimer: 'ⓘ',
  support: '♥',
  community: '✉',
  about: '◈',
};

// 侧边栏顺序：免责声明 → 问题反馈 → 关于 → 支持作者 → 设置
const NAV_ORDER: Array<[PageId, string]> = [
  ['disclaimer', '免责声明'],
  ['community', '问题反馈'],
  ['about', '关于'],
  ['support', '支持作者'],
  ['settings', '设置'],
];

function Sidebar(props: {
  page: PageId;
  onSelect: (p: PageId) => void;
  stateOf: (p: PlatformId) => PlatformState | undefined;
  progressOf: (p: PlatformId) => ScanProgress | null;
  logoAnimated: boolean;
  collapsed: boolean;
  onToggleCollapse: () => void;
  runState: RunState;
  appVersion: string;
}) {
  const { page, onSelect, stateOf, progressOf, logoAnimated, collapsed, onToggleCollapse, runState, appVersion } = props;
  return (
    <aside className={'sidebar' + (collapsed ? ' sidebar--collapsed' : '')}>
      <div className="brand">
        <img className="brand__logo" src={logoAnimated ? logoGif : logoStatic} alt="" />
        <div className="brand__text">
          <div className="brand__name">小肥鱼刷课<WhaleTail active={runState === 'running'} /></div>
          <div className="brand__sub">本地运行 · 不上传</div>
        </div>
      </div>

      <div className="nav__label">平台</div>
      {UI_PLATFORMS.map(p => {
        const st = stateOf(p.id);
        const prog = progressOf(p.id);
        const on = page === p.id;
        return (
          <button
            key={p.id}
            className={'nav' + (on ? ' nav--on' : '')}
            onClick={() => onSelect(p.id)}
            title={collapsed ? p.name : undefined}
          >
            <span className="nav__dot" style={{ background: p.accent }} />
            <span className="nav__text">{p.name}</span>
            <span className={'nav__state' + (prog || (st && st.catalog) ? ' nav__state--ok' : '')}>
              {prog ? prog.done + '/' + prog.total : (st && st.catalog ? st.catalog.courses.length : '')}
            </span>
          </button>
        );
      })}

      <div className="nav__label">其它</div>
      {NAV_ORDER.map(([id, label]) => (
        <button
          key={id}
          className={'nav' + (page === id ? ' nav--on' : '')}
          onClick={() => onSelect(id)}
          title={collapsed ? label : undefined}
        >
          <span className="nav__icon">{PAGE_ICONS[id as string]}</span>
          <span className="nav__text">{label}</span>
        </button>
      ))}

      <div className="sidebar__foot">
        <button className="collapse-btn" onClick={onToggleCollapse} title={collapsed ? '展开侧边栏' : '收起侧边栏'}>
          {collapsed ? '▶' : '◀'}
        </button>
        <span className="sidebar__ver">{collapsed ? '' : 'v' + appVersion}</span>
      </div>
    </aside>
  );
}

interface EstimateApiCourse { courseId: string; done: number; total: number; todo: number }
interface EstimateApiResult { totalSec: number; courses: EstimateApiCourse[]; skipped?: boolean }

/** 每个平台独立的时长分析：切换平台不取消后台请求，结果回来时写回对应平台。 */
function usePlatformEstimate(
  platform: PlatformId,
  courseIds: string[],
  rateMode: AppSettings['rateMode'],
  blocked: boolean,
  onStart: (platform: PlatformId) => void,
  onDone: (platform: PlatformId, result: EstimateApiResult) => void,
  onClear: (platform: PlatformId) => void,
) {
  const seqRef = useRef(0);
  const idsRef = useRef(courseIds);
  idsRef.current = courseIds;
  const rateRef = useRef(rateMode);
  rateRef.current = rateMode;
  const key = [...courseIds].sort().join(',');
  // 学习通不同倍速的预计独立缓存；雨课堂不使用倍速，保持同一个键
  const rateKey = platform === 'chaoxing' ? String(rateMode) : '';
  useEffect(() => {
    const seq = ++seqRef.current;
    if (!key || blocked) { onClear(platform); return; }
    onStart(platform);
    const timer = window.setTimeout(() => {
      void call<EstimateApiResult>('task.estimate', {
        platform,
        courseIds: idsRef.current,
        ...(platform === 'chaoxing' ? { rateMode: rateRef.current } : {}),
      })
        .then((r) => { if (seqRef.current === seq) onDone(platform, r); })
        .catch(() => { if (seqRef.current === seq) onClear(platform); });
    }, 900);
    return () => { window.clearTimeout(timer); };
  }, [platform, key, rateKey, blocked, onStart, onDone, onClear]);
}

/* ---------------- 平台页 ---------------- */

function PlatformView(props: {
  platform: ReturnType<typeof uiPlatform>;
  state: PlatformState | undefined;
  catalog: Catalog | undefined;
  selected: Set<string>;
  busy: string | null;
  onToggle: (id: string) => void;
  onToggleAll: (on: boolean, ids?: string[]) => void;
  onRefresh: () => void;
  onLogin: () => void;
  onCancelLogin: () => void;
  onOpenAccounts: () => void;
  run: RunPanelProps | null;
  scan: Record<string, ScanProgress>;
  onSyncAll: () => void;
}) {
  const { platform, state, catalog, selected, busy, onToggle, onToggleAll, onRefresh, onLogin, onCancelLogin, onOpenAccounts, run, scan, onSyncAll } = props;
  const courses = (catalog ? catalog.courses : []).map(c => {
    // estimate 回来的是 courseid，课程 id 是 "courseid:clazzid"，别拿错了
    const s = scan[c.ref.courseid] || scan[c.id];
    // 平台接口不给进度时，用勾选后扫出来的真实进度覆盖
    return s ? { ...c, progress: { done: s.done, total: s.total, pct: s.total ? Math.round((s.done / s.total) * 1000) / 10 : 0 } } : c;
  });
  const [query, setQuery] = useState('');
  useEffect(() => { setQuery(''); }, [platform.id]);
  const searching = query.trim().length > 0;
  const visibleCourses = filterCourses(courses, query);
  const hasCourses = courses.length > 0;
  const allOn = visibleCourses.length > 0 && visibleCourses.every(c => selected.has(c.id));

  return (
    <>
      <header className="header">
        <div className="header__title">
          <span className="header__dot" style={{ background: platform.accent }} />
          {platform.name}
          <span className="header__hint">{platform.hint}</span>
        </div>
        <div className="header__actions">
          <span className="header__hint" title="浏览器内核随软件自带，登录态只保存在本机">
            内置浏览器 · {state && state.loggedIn ? '已登录' : '需单独登录一次'}
          </span>
          {state && state.loggedIn ? <span className="header__auth">已登录 {state.account || ''}</span> : null}
          {state && state.loggedIn ? (
            <button className="btn" onClick={onOpenAccounts}>切换账号</button>
          ) : busy === 'login' ? (
            <button className="btn" onClick={onCancelLogin}>取消登录</button>
          ) : (
            <button className="btn" onClick={onLogin} disabled={busy === 'catalog'}>登录</button>
          )}
          <button className="btn btn--primary" onClick={onRefresh} disabled={busy === 'catalog'}>
            {busy === 'catalog' ? '读取中…' : '刷新课表'}
          </button>
        </div>
      </header>

      <div className="content">
        {!hasCourses ? (
          <div className="empty">
            <div className="empty__title">还没有课表</div>
            <div className="empty__text">
              还没登录{platform.name}。<br />
              点下面的按钮会弹出一个浏览器窗口，在里面扫码登录，登录成功后窗口会自动关闭。
            </div>
            <div className="empty__actions">
              <button className="btn btn--primary" onClick={busy === 'login' ? onCancelLogin : onLogin}>
                {busy === 'login' ? '取消登录' : '去登录'}
              </button>
            </div>
            {state && state.error ? <div className="empty__err">{state.error}</div> : null}
          </div>
        ) : (
          <>
            <div className="listbar">
              <label className="checkall">
                <input type="checkbox" checked={allOn} onChange={() => onToggleAll(!allOn, visibleCourses.map(c => c.id))} />
                {searching ? '全选结果' : '全选'}
              </label>
              <div className="course-search">
                <input
                  className="course-search__input"
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') { setQuery(''); (e.target as HTMLInputElement).blur(); }
                  }}
                  placeholder="搜索课程名、教师或课程号"
                  aria-label="搜索课程"
                />
                {query ? (
                  <button type="button" className="course-search__clear" title="清除搜索" aria-label="清除搜索" onClick={() => setQuery('')}>×</button>
                ) : null}
              </div>
              <span className="listbar__meta">
                {searching ? <>找到 <b>{visibleCourses.length}</b> / {courses.length} 门课</> : <>{courses.length} 门课</>} · 账号 {catalog ? catalog.account : '-'} · 更新于 {catalog ? new Date(catalog.fetchedAt).toLocaleString() : '-'}
                <button
                  className="btn btn--tiny"
                  style={{ marginLeft: 10 }}
                  onClick={onSyncAll}
                >
                  同步全部进度
                </button>
              </span>
            </div>
            <div className="courses">
              {visibleCourses.length === 0 ? (
                <div className="course-search-empty">
                  <b>没有匹配「{query.trim()}」的课程</b>
                  <span>试试课程名、教师或课程号；清空搜索可查看全部 {courses.length} 门课。</span>
                </div>
              ) : visibleCourses.map(c => (
                <CourseRow key={c.id} course={c} checked={selected.has(c.id)} onToggle={onToggle} />
              ))}
            </div>
          </>
        )}
      </div>

      {run ? <RunPanel {...run} /> : (
        <footer className="footer">
          <div className="footer__left">已选 <b>{selected.size}</b> 门</div>
          <button className="btn btn--primary btn--run" disabled>开始刷课</button>
        </footer>
      )}
    </>
  );
}

/* ---------------- 其它页 ---------------- */

interface SliderRowProps {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  unit?: string;
  onChange: (v: number) => void;
}

const sleepMs = (ms: number) => new Promise<void>(r => window.setTimeout(r, ms));

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return String(m).padStart(2, '0') + ':' + String(s).padStart(2, '0');
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '-';
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  if (n >= 1024) return Math.round(n / 1024) + ' KB';
  return n + ' B';
}

interface TaskViewProps {
  platform: PlatformId;
  account: string;
  state: RunState;
  progress: TaskProgressEvent | null;
  plan: TaskPlanEvent | null;
  nodeStates: Record<string, { ok: boolean; reason?: string; skipped?: boolean }>;
  humanHint: string | null;
  yieldInfo: { pauseReason?: 'manual' | 'remote-use'; autoResumeAt?: number } | null;
  showVideo: boolean;
  onToggleVideo: () => void;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  error: string | null;
  logs: TaskLogEvent[];
  courseProgress: ScanProgress | null;
  busy: boolean;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onJump: (courseId: string, key: string) => void;
  onBack: () => void;
}

/** 刷课台：开始刷课后主区切到这里，实时显示在刷什么、刷到哪 */
function TaskView(props: TaskViewProps) {
  const { platform, account, state, progress, plan, nodeStates, humanHint, yieldInfo, showVideo, onToggleVideo, fullscreen, onToggleFullscreen, error, logs, courseProgress, busy, onJump } = props;
  const paneRef = useRef<HTMLDivElement | null>(null);

  // 内置浏览器宿主已经由主进程嵌在主窗口里；这里只同步视频片相对主窗口的矩形。
  // 不再用 window.screenX/screenY——内嵌视图的坐标原点是主窗口内容区左上角。
  useEffect(() => {
    const sync = () => {
      const el = paneRef.current;
      if (!el || !bridge?.hostBounds) return;
      const alive = state === 'running' || state === 'paused';
      if (!showVideo || !alive) { void bridge.hostBounds({ platform, account, rect: null }); return; }
      const r = el.getBoundingClientRect();
      if (r.width < 40 || r.height < 40) { void bridge.hostBounds({ platform, account, rect: null }); return; }
      // 视频片所在的 .task 是滚动容器；宿主视图是主窗口子视图，不会跟着 DOM 被裁剪。
      // 打开日志并往下滚时视频片会滚出可视区，此时必须收起视图，否则它会浮在日志/顶部区域上面。
      const scroller = el.closest('.task') as HTMLElement | null;
      const scRect = scroller ? scroller.getBoundingClientRect() : null;
      const fullyVisible = !scRect
        || (r.top >= scRect.top - 2 && r.bottom <= scRect.bottom + 2
          && r.left >= scRect.left - 2 && r.right <= scRect.right + 2);
      if (!fullyVisible || r.top < -2 || r.left < -2 || r.bottom > window.innerHeight + 2 || r.right > window.innerWidth + 2) {
        void bridge.hostBounds({ platform, account, rect: null }); return;
      }
      void bridge.hostBounds({
        platform,
        account,
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      });
    };
    sync();
    const id = window.setInterval(sync, 250);
    window.addEventListener('resize', sync);
    // 主区域滚动时视频片的位置会变，跟着刷新，避免内嵌视图错位/滞留在原处
    const scroller = paneRef.current?.closest('.task') as HTMLElement | null;
    scroller?.addEventListener('scroll', sync, { passive: true });
    return () => {
      window.clearInterval(id);
      window.removeEventListener('resize', sync);
      scroller?.removeEventListener('scroll', sync);
      void bridge?.hostBounds?.({ platform, account, rect: null });
    };
  }, [platform, account, showVideo, state]);
  const nodes = plan ? plan.nodes : [];
  const activeIdx = progress ? progress.done : 0;
  const multiCourse = new Set(nodes.map(n => n.courseId || '')).size > 1 || (!!progress && (progress.courseCount || 0) > 1);
  let lastCourseId: string | null = null;
  const [showLogs, setShowLogs] = useState(false);
  const p = UI_PLATFORMS.find(x => x.id === platform);
  const running = state === 'running';
  const paused = state === 'paused';
  const stopping = state === 'stopping';
  const finished = state === 'done' || state === 'failed';

  const v = progress ? progress.video : undefined;
  const ratio = v && v.duration > 0 ? Math.min(1, v.currentTime / v.duration) : 0;
  const planDone = progress ? progress.done : 0;
  const planTotal = progress ? progress.total : 0;
  const planPct = planTotal > 0 ? Math.round((planDone / planTotal) * 100) : 0;
  // 当前课程：新事件带 courseDone/courseTotal/coursePlan*；老事件回退到选课扫描缓存
  const courseDone = progress && typeof progress.courseDone === 'number' ? progress.courseDone : (courseProgress ? courseProgress.done : null);
  const courseTotal = progress && typeof progress.courseTotal === 'number' ? progress.courseTotal : (courseProgress ? courseProgress.total : null);
  const hasCourseProgress = courseDone !== null && courseTotal !== null && courseTotal > 0;
  const coursePct = hasCourseProgress ? Math.round((courseDone! / courseTotal!) * 100) : 0;
  const coursePlanDone = progress && typeof progress.coursePlanDone === 'number' ? progress.coursePlanDone : 0;
  const coursePlanTotal = progress && typeof progress.coursePlanTotal === 'number' ? progress.coursePlanTotal : 0;
  const courseMulti = !!progress && (progress.courseCount || 0) > 1 && progress.courseIndex !== undefined;
  const courseTag = courseMulti ? (progress!.courseIndex! + 1) + '/' + progress!.courseCount + ' · ' : '';
  const courseTitle = progress && progress.courseName ? courseTag + progress.courseName : '';
  const headerProgress = courseTitle
    + (hasCourseProgress ? ' · 本门课 ' + courseDone + '/' + courseTotal + '（' + coursePct + '%）' : '')
    + (coursePlanTotal > 0 ? ' · 本课本次 ' + coursePlanDone + '/' + coursePlanTotal : '');

  const stateText = running ? '刷课中' : paused ? '已暂停' : stopping ? '正在停止…' : state === 'done' ? '已完成' : state === 'failed' ? '出错了' : '准备中';

  return (
    <>
      <header className="header">
        <div className="header__title">
          <span className="header__dot" style={{ background: p ? p.accent : undefined }} />
          {p ? p.name : platform} · {stateText}
          {headerProgress ? <span className="header__hint" title={headerProgress}>{headerProgress}</span> : null}
        </div>
        <div className="header__actions">
          {showVideo ? (
            <button className="btn" onClick={onToggleFullscreen} title="刷课台内全屏，同时收起侧边栏">
              {fullscreen ? '退出全屏' : '全屏'}
            </button>
          ) : null}
          {finished ? <button className="btn" onClick={props.onBack}>返回选课</button> : null}
        </div>
      </header>

      <div className={'content task' + (fullscreen ? ' task--fullscreen' : '')}>
        <div className="task__grid">
          <div className="task__list">
            <div className="task__label task__label--list">
              知识点（{nodes.length}）
              {(state === 'running' || state === 'paused') ? <span className="task__jump-hint">点击可跳转</span> : null}
            </div>
            <div className="task__listbody">
              {nodes.length === 0 ? <div className="dim task__empty">正在扫描课程…</div> : null}
              {nodes.map((n, i) => {
                const st = nodeStates[n.key];
                const isSkipped = !!st && !!st.skipped;
                const isDone = !isSkipped && (st ? st.ok : i < activeIdx);
                const isFailed = !isSkipped && !!st && !st.ok;
                const isCurrent = !st && i === activeIdx;
                const showCourse = multiCourse && n.courseId !== lastCourseId;
                if (showCourse) lastCourseId = n.courseId;
                const canJump = !busy && !isDone && (state === 'running' || state === 'paused');
                const tip = isSkipped
                  ? n.title + '（已跳过，点击从这里开始刷）'
                  : isDone
                    ? n.title + '（已完成）'
                    : n.title + (canJump ? '（点击从这里开始刷）' : '');
                return (
                  <div key={n.key + i} className="task__group">
                    {showCourse ? <div className="task__course-label" title={n.courseName}>{n.courseName || '未命名课程'}</div> : null}
                    <button
                      type="button"
                      className={'task__item'
                        + (isCurrent ? ' task__item--on' : '')
                        + (isDone ? ' task__item--done' : '')
                        + (isFailed ? ' task__item--failed' : '')
                        + (isSkipped ? ' task__item--skipped' : '')}
                      title={tip}
                      disabled={!canJump}
                      onClick={() => { if (canJump) onJump(n.courseId, n.key); }}
                    >
                      <span className="task__item-idx">{isDone ? '✓' : isSkipped ? '–' : isFailed ? '×' : i + 1}</span>
                      <span className="task__item-title">{n.title}</span>
                    </button>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="task__main">
        <div className="task__card">
          <div className="task__card-head">
            <span className="task__label">当前知识点</span>
            <button className="task__chip" onClick={onToggleVideo}>
              {showVideo ? '隐藏视频片' : '显示视频片'}
            </button>
          </div>
          <div className="task__node">{progress && progress.current ? progress.current : '准备中…'}</div>
          {showVideo ? (
            <div className="task__video-card" ref={paneRef}>
              <div className="task__frame task__frame--empty" />
              {fullscreen && state === 'paused' && yieldInfo?.pauseReason === 'remote-use' ? (
                <div className="task__fullscreen-hint">{yieldInfo.autoResumeAt ? '检测到用户正在使用，暂停刷课，用户停止使用将自动继续刷课' : '检测到用户正在使用，刷课已暂停，请确认用完后点「继续」'}</div>
              ) : fullscreen && humanHint ? (
                <div className="task__fullscreen-hint">请在内置浏览器窗口完成验证，处理完成后会自动缩小并继续</div>
              ) : null}
              {progress && progress.video ? (
                <div className="task__video-bar">
                  <div className="task__video-fill" style={{ width: (progress.video.duration > 0 ? Math.min(100, (progress.video.currentTime / progress.video.duration) * 100) : 0) + '%' }} />
                </div>
              ) : null}
            </div>
          ) : null}

          {v ? (
            <>
              <div className="task__meta">
                <span className="task__video">视频 {v.index}/{v.total}</span>
                <span className="task__time">{fmtTime(v.currentTime)} / {fmtTime(v.duration)}</span>
                <span className="task__rate">x{v.rate}</span>
              </div>
              <div className="task__bar">
                <div className="task__bar-fill" style={{ width: (ratio * 100).toFixed(1) + '%' }} />
              </div>
            </>
          ) : (
            <div className="task__meta"><span className="dim">这个知识点没有视频，或还没开始播放</span></div>
          )}
        </div>

        <div className="task__cards">
          <div className="task__stat">
            <div className="task__label">本次计划</div>
            <div className="task__big">{planDone}<span className="task__of">/{planTotal}</span></div>
            <div className="task__bar task__bar--thin">
              <div className="task__bar-fill" style={{ width: planPct + '%' }} />
            </div>
          </div>
          <div className="task__stat">
            <div className="task__label task__label--course" title={courseTitle || undefined}>本门课{courseTitle ? ' · ' + courseTitle : ''}</div>
            <div className="task__big">
              {hasCourseProgress ? courseDone : '-'}<span className="task__of">/{hasCourseProgress ? courseTotal : '-'}</span>
            </div>
            <div className="task__note dim">
              {hasCourseProgress
                ? coursePct + '% 已拿下'
                : '还没扫到这门课的进度'}
              {coursePlanTotal > 0 ? ' · 本课本次 ' + coursePlanDone + '/' + coursePlanTotal : ''}
            </div>
          </div>
          <div className="task__stat">
            <div className="task__label">预计剩余</div>
            <div className="task__big">
              {progress && progress.remainingSec > 0 ? Math.ceil(progress.remainingSec / 60) : 0}
              <span className="task__of">分钟</span>
            </div>
            <div className="task__note dim">按当前倍速估算</div>
          </div>
        </div>

        {humanHint ? (
          <div className="task__error" style={{ background: 'rgba(240,163,58,.12)', borderColor: 'rgba(240,163,58,.35)', color: '#ffd79a' }}>
            需要你处理：{humanHint.slice(0, 60)} —— 已打开浏览器窗口，处理完会自动继续
          </div>
        ) : null}
        {state === 'paused' && yieldInfo?.pauseReason === 'remote-use' ? (
          <div className="task__yield">
            <div>{yieldInfo.autoResumeAt ? '检测到用户正在使用，暂停刷课，用户停止使用将自动继续刷课' : '检测到用户正在使用，刷课已暂停，请确认用完后点「继续」'}</div>
            <div className="task__yield-sub">
              {yieldInfo.autoResumeAt
                ? '将在 ' + new Date(yieldInfo.autoResumeAt).toLocaleTimeString('zh-CN', { hour12: false }) + ' 自动尝试继续；也可以现在点「继续」'
                : '自动尝试已停止，请点「继续」'}
            </div>
          </div>
        ) : null}
        {error ? <div className="task__error">{error}</div> : null}

          </div>
        </div>

        <div className="task__logs">
          <button className="run__logtoggle" onClick={() => setShowLogs(v2 => !v2)}>
            {showLogs ? '▼' : '▶'} 日志（{logs.length}）
          </button>
          {showLogs ? (
            <div className="run__logbody task__logbody">
              {logs.length === 0 ? <div className="logline logline--dim">暂无日志</div> : null}
              {logs.slice(-80).map((l, i) => (
                <div key={i} className={'logline logline--' + l.level}>
                  <span className="logline__time">{new Date(l.at).toLocaleTimeString('zh-CN', { hour12: false })}</span>
                  <span className="logline__msg">{l.msg}</span>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      </div>

      <div className="task__footer">
        <div className="task__footer-info">
          {courseTitle}
          {hasCourseProgress ? ' · 本门课 ' + courseDone + '/' + courseTotal + '（' + coursePct + '%）' : ''}
          {coursePlanTotal > 0 ? ' · 本课本次 ' + coursePlanDone + '/' + coursePlanTotal : ''}
          {planTotal > 0 ? ' · 总进度 ' + planDone + '/' + planTotal : ''}
        </div>
        <div className="task__footer-actions">
          {finished ? (
            <button className="btn btn--primary" onClick={props.onBack}>返回选课</button>
          ) : paused ? (
            <button className="btn btn--primary" onClick={props.onResume} disabled={busy}>继续</button>
          ) : (
            <button className="btn btn--primary" onClick={props.onPause} disabled={!running || busy}>暂停</button>
          )}
          <button className="btn btn--danger" onClick={props.onStop} disabled={stopping || finished}>终止刷课</button>
        </div>
      </div>
    </>
  );
}

function SliderRow(props: SliderRowProps) {
  const { label, value, min, max, step = 1, unit = 'px', onChange } = props;
  return (
    <div className="row">
      <span className="row__k">{label}</span>
      <span className="row__v slider-row">
        <input
          type="range"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => onChange(Number(e.target.value))}
        />
        <input
          type="number"
          className="slider-num"
          min={min}
          max={max}
          step={step}
          value={value}
          onChange={(e) => {
            const n = Number(e.target.value);
            if (!Number.isFinite(n)) return;
            onChange(Math.min(max, Math.max(min, n)));
          }}
        />
        <span className="slider-unit">{unit}</span>
      </span>
    </div>
  );
}

function ColorRow(props: { label: string; value: string; onChange: (v: string) => void }) {
  return (
    <div className="row">
      <span className="row__k">{props.label}</span>
      <span className="row__v color-row">
        <input type="color" value={props.value} onChange={(e) => props.onChange(e.target.value)} />
        <span className="color-val">{props.value}</span>
      </span>
    </div>
  );
}

function SettingsView(props: {
  info: AppInfo | null;
  onExportLogs: () => void;
  loggedIn: boolean;
  onLogout: () => void;
  settings: AppSettings;
  onSetting: (patch: Partial<AppSettings>) => void;
  theme: Theme;
  onTheme: (patch: Partial<Theme>) => void;
  onResetTheme: () => void;
  onCheckUpdate: () => void;
}) {
  const { info, onExportLogs, loggedIn, onLogout, settings, onSetting, theme, onTheme, onResetTheme, onCheckUpdate } = props;
  const [shortcut, setShortcut] = useState<{ busy: boolean; ok?: boolean; text: string }>({ busy: false, text: '' });
  const createShortcut = async () => {
    if (!bridge || !bridge.createDesktopShortcut) {
      setShortcut({ busy: false, ok: false, text: '没有 Electron 桥接' });
      return;
    }
    setShortcut({ busy: true, text: '正在创建…' });
    try {
      const r = await bridge.createDesktopShortcut();
      if (r.ok) setShortcut({ busy: false, ok: true, text: r.replaced ? '已更新桌面快捷方式' : '已创建到桌面' });
      else setShortcut({ busy: false, ok: false, text: r.error || '创建快捷方式失败' });
    } catch (e) {
      setShortcut({ busy: false, ok: false, text: (e as Error).message || '创建快捷方式失败' });
    }
  };
  const [cacheState, setCacheState] = useState<{ busy: boolean; ok?: boolean; text: string }>({ busy: false, text: '' });
  const clearCacheNow = async () => {
    if (!bridge || !bridge.clearCachesNow) {
      setCacheState({ busy: false, ok: false, text: '没有 Electron 桥接' });
      return;
    }
    setCacheState({ busy: true, text: '正在清理缓存…' });
    try {
      const r = await bridge.clearCachesNow();
      if (r.ok) {
        const freed = r.freedBytes && r.freedBytes > 0 ? fmtBytes(r.freedBytes) : '0 B';
        setCacheState({ busy: false, ok: true, text: '已清理 ' + freed + '；登录态、课表、设置和日志已保留' });
      } else {
        setCacheState({ busy: false, ok: false, text: r.error || '清理缓存失败' });
      }
    } catch (e) {
      setCacheState({ busy: false, ok: false, text: (e as Error).message || '清理缓存失败' });
    }
  };
  const [uninstallOpen, setUninstallOpen] = useState(false);
  const [uninstallBusy, setUninstallBusy] = useState(false);
  const [uninstallError, setUninstallError] = useState('');
  const confirmUninstall = async () => {
    if (!bridge || !bridge.uninstallApp) {
      setUninstallError('没有 Electron 桥接');
      return;
    }
    setUninstallBusy(true);
    setUninstallError('');
    try {
      const r = await bridge.uninstallApp();
      if (!r.ok) {
        setUninstallBusy(false);
        setUninstallError(r.error || '卸载启动失败');
      }
    } catch (e) {
      setUninstallBusy(false);
      setUninstallError((e as Error).message || '卸载启动失败');
    }
  };
  return (
    <>
      <header className="header"><div className="header__title">小肥鱼刷课 · 设置</div></header>
      <div className="content">
        <div className="panel">
          <div className="panel__title">通用</div>
          <div className="row">
            <span className="row__k">关闭窗口</span>
            <span className="row__v">
              <select
                className="select"
                value={settings.closeAction}
                onChange={(e) => onSetting({ closeAction: e.target.value as AppSettings['closeAction'] })}
              >
                <option value="ask">每次询问</option>
                <option value="tray">隐藏到托盘</option>
                <option value="quit">直接退出</option>
              </select>
              <span className="dim" style={{ marginLeft: 10 }}>隐藏到托盘后任务会继续在后台跑</span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">侧边栏动图</span>
            <span className="row__v">
              <label className="switchline">
                <input
                  type="checkbox"
                  checked={settings.logoAnimated}
                  onChange={(e) => onSetting({ logoAnimated: e.target.checked })}
                />
                {settings.logoAnimated ? '开（GIF 循环）' : '关（静态首帧，省电）'}
              </label>
            </span>
          </div>
          <div className="row">
            <span className="row__k">停止后清缓存</span>
            <span className="row__v">
              <label className="switchline">
                <input
                  type="checkbox"
                  checked={settings.clearCacheOnStop}
                  onChange={(e) => onSetting({ clearCacheOnStop: e.target.checked })}
                />
                停止后立即清当前激活账号的 HTTP/视频缓存（保留登录）
              </label>
              <span className="dim" style={{ marginLeft: 10 }}>更全面的定时/手动缓存清理见下方</span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">自动清缓存</span>
            <span className="row__v">
              <select
                className="select"
                value={String(settings.cacheCleanDays ?? 7)}
                onChange={(e) => onSetting({ cacheCleanDays: Number(e.target.value) })}
              >
                <option value="0">关闭</option>
                <option value="3">每 3 天</option>
                <option value="7">每 7 天</option>
                <option value="14">每 14 天</option>
                <option value="30">每 30 天</option>
              </select>
              <span className="dim" style={{ marginLeft: 10 }}>定时清理网页/视频缓存和代码缓存；登录态、课表、设置、日志与诊断信息都会保留</span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">任务点跳过缓存</span>
            <span className="row__v">
              <span className="dim">
                已刷完的视频/文档/PPT 如果因题目未做仍显示「任务点未完成」，会自动记录 7 天；下次扫描这些课时直接跳过该任务点。
                只随 7 天到期失效，不会被「停止后清缓存」或浏览器缓存清理删除。
              </span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">缓存清理</span>
            <span className="row__v">
              <button className="btn" disabled={cacheState.busy} onClick={() => { void clearCacheNow(); }}>
                {cacheState.busy ? '清理中…' : '立即清理'}
              </button>
              <span className="dim" style={{ marginLeft: 10, color: cacheState.ok === false ? '#ffb4b2' : undefined }}>
                {cacheState.text || '只清理可重建的缓存，不删除账号、设置、日志或诊断导出'}
              </span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">刷课台视频片</span>
            <span className="row__v">
              <label className="switchline">
                <input
                  type="checkbox"
                  checked={settings.videoPane}
                  onChange={(e) => onSetting({ videoPane: e.target.checked })}
                />
                显示当前播放画面
              </label>
              <span className="dim" style={{ marginLeft: 10 }}>在刷课台里直接看到内置浏览器的实时画面</span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">免责声明</span>
            <span className="row__v">
              <label className="switchline">
                <input
                  type="checkbox"
                  checked={settings.showDisclaimer}
                  onChange={(e) => onSetting({ showDisclaimer: e.target.checked })}
                />
                每次启动都显示
              </label>
              <span className="dim" style={{ marginLeft: 10 }}>关掉就只在第一次启动时弹一次</span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">开刷前提醒</span>
            <span className="row__v">
              <label className="switchline">
                <input
                  type="checkbox"
                  checked={settings.conflictWarning}
                  onChange={(e) => onSetting({ conflictWarning: e.target.checked })}
                />
                提醒"不要在别处打开同一门课的章节页"
              </label>
            </span>
          </div>
          <div className="row">
            <span className="row__k">刷课完成提醒</span>
            <span className="row__v">
              <label className="switchline">
                <input
                  type="checkbox"
                  checked={settings.notifyOnDone}
                  onChange={(e) => onSetting({ notifyOnDone: e.target.checked })}
                />
                完成时弹系统通知
              </label>
            </span>
          </div>
          <div className="row">
            <span className="row__k">阻止休眠</span>
            <span className="row__v">
              <label className="switchline">
                <input
                  type="checkbox"
                  checked={settings.preventSleep}
                  onChange={(e) => onSetting({ preventSleep: e.target.checked })}
                />
                刷课期间不让电脑睡眠
              </label>
            </span>
          </div>
          <div className="row">
            <span className="row__k">自动更新</span>
            <span className="row__v">
              <label className="switchline">
                <input
                  type="checkbox"
                  checked={settings.autoUpdate}
                  onChange={(e) => onSetting({ autoUpdate: e.target.checked })}
                />
                启动时检查更新
              </label>
              <span className="dim" style={{ marginLeft: 10 }}>只检查版本并弹窗询问，是否下载由你决定；关闭后只能手动检查</span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">版本更新</span>
            <span className="row__v">
              <button className="btn" onClick={onCheckUpdate}>检查更新</button>
              <span className="dim" style={{ marginLeft: 10 }}>
                当前 v{info ? info.version : '-'} · 最新版在 GitHub Releases
              </span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">桌面快捷方式</span>
            <span className="row__v">
              <button className="btn" disabled={shortcut.busy} onClick={() => { void createShortcut(); }}>
                {shortcut.busy ? '正在创建…' : shortcut.ok ? '重新创建快捷方式' : '创建桌面快捷方式'}
              </button>
              <span className="dim" style={{ marginLeft: 10, color: shortcut.ok === false ? '#ffb4b2' : undefined }}>
                {shortcut.text || '在桌面生成快捷方式；不会随下载自动创建'}
              </span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">任务点间隔</span>
            <span className="row__v">
              <select
                className="select"
                value={String(settings.nodeGapSec)}
                onChange={(e) => onSetting({ nodeGapSec: Number(e.target.value) })}
              >
                <option value="1">1 秒</option>
                <option value="3">3 秒</option>
                <option value="5">5 秒</option>
                <option value="10">10 秒</option>
                <option value="15">15 秒</option>
              </select>
              <span className="dim" style={{ marginLeft: 10 }}>两个任务点之间随机等待，越长越保守</span>
            </span>
          </div>
        </div>

        <div className="panel" id="settings-chaoxing">
          <div className="panel__title">学习通</div>
          <div className="row">
            <span className="row__k">用户占用时自动续刷</span>
            <span className="row__v row__v--stack">
              <select
                className="select"
                value={settings.autoResumeAfterUse !== false ? 'auto' : 'manual'}
                onChange={(e) => onSetting({ autoResumeAfterUse: e.target.value === 'auto' })}
              >
                <option value="auto">自动等待并重试续刷</option>
                <option value="manual">只暂停，等我手动点继续</option>
              </select>
              <span className="dim" style={{ lineHeight: 1.7 }}>
                检测到你在别处打开学习通任务点时，软件会立即暂停刷课。<br />
                自动等待并重试续刷：约 15 分钟后自动尝试继续；仍被占用则 30、60 分钟后再试，最多 3 次。暂停时也可以随时手动点「继续」。<br />
                只暂停，等我手动点继续：软件不会自动重新进入课程，等你确认用完后点「继续」。<br />
                说明：仍建议刷课期间不要在别处打开课程章节页。修改后对下一次开始刷课生效。
              </span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">遇到人脸抓拍</span>
            <span className="row__v">
              <select
                className="select"
                value={settings.faceCapture}
                onChange={(e) => onSetting({ faceCapture: e.target.value as AppSettings['faceCapture'] })}
              >
                <option value="skip">跳过并告警</option>
                <option value="pause">暂停等我处理</option>
              </select>
              <span className="dim" style={{ marginLeft: 10 }}>开启抓拍的课程，任务点跳过或整体暂停</span>
            </span>
          </div>
          <div className="row">
            <span className="row__k">倍速策略</span>
            <span className="row__v">
              <select
                className="select"
                value={settings.rateMode === 'auto' ? 'auto'
                  : (typeof settings.rateMode === 'number' && CHAOXING_RATE_PRESETS.includes(settings.rateMode))
                    ? String(settings.rateMode) : 'custom'}
                onChange={(e) => {
                  const v = e.target.value;
                  if (v === 'auto') onSetting({ rateMode: 'auto' });
                  else if (v === 'custom') onSetting({ rateMode: 12 });
                  else onSetting({ rateMode: Number(v) });
                }}
              >
                <option value="auto">自动（最高 16x）</option>
                {CHAOXING_RATE_PRESETS.map(n => <option key={n} value={String(n)}>{cxRateLabel(n)}</option>)}
                <option value="custom">自定义最高速度</option>
              </select>
              {settings.rateMode !== 'auto' && !CHAOXING_RATE_PRESETS.includes(settings.rateMode) ? (
                <input
                  type="number"
                  className="slider-num"
                  style={{ marginLeft: 8 }}
                  min={0.5}
                  max={16}
                  step={0.05}
                  value={settings.rateMode}
                  onChange={(e) => {
                    const n = Number(e.target.value);
                    if (!Number.isFinite(n) || n < 0.5) return;
                    onSetting({ rateMode: Math.min(16, Math.round(n * 100) / 100) });
                  }}
                />
              ) : null}
              <span className="dim" style={{ marginLeft: 10 }}>
                开始刷课时的初始最高倍速；实际能不能用由服务端决定，不认可会先压到 2x、再不行 1x。若要刷限制实际播放时长的课程，建议直接选 1x / 1.5x / 2x 保险档。
              </span>
            </span>
          </div>
        </div>

        <div className="panel">
          <div className="panel__title">雨课堂</div>
          <div className="row">
            <span className="row__k">倍速</span>
            <span className="row__v dim">保持原心跳方式，不使用学习通的倍速选择</span>
          </div>
          <div className="row">
            <span className="row__k">说明</span>
            <span className="row__v dim">
              心跳模拟，不需要真实播放，一个视频约 20 秒；没有倍速、人脸相关设置，任务点间隔用上面的通用项
            </span>
          </div>
        </div>

        <div className="panel">
          <div className="panel__title">外观</div>
          <SliderRow label="侧边栏宽度" value={theme.sidebarWidth} min={180} max={400} onChange={(v) => onTheme({ sidebarWidth: v })} />
          <SliderRow label="Logo 大小" value={theme.logoSize} min={32} max={96} onChange={(v) => onTheme({ logoSize: v })} />
          <SliderRow label="圆角" value={theme.radius} min={4} max={24} onChange={(v) => onTheme({ radius: v })} />
          <SliderRow label="Logo 圆角" value={theme.logoRadius} min={0} max={32} onChange={(v) => onTheme({ logoRadius: v })} />
          <SliderRow label="标题栏高度" value={theme.titlebarHeight} min={32} max={64} onChange={(v) => onTheme({ titlebarHeight: v })} />
          <SliderRow label="品牌字号" value={theme.brandFontSize} min={14} max={28} onChange={(v) => onTheme({ brandFontSize: v })} />
          <SliderRow label="正文字号" value={theme.fontSize} min={12} max={16} onChange={(v) => onTheme({ fontSize: v })} />
          <SliderRow label="鲸鱼尾巴" value={theme.whaleSize} min={10} max={40} onChange={(v) => onTheme({ whaleSize: v })} />
          <ColorRow label="主色" value={theme.accent} onChange={(v) => onTheme({ accent: v, accentSoft: hexToRgba(v, 0.15) })} />
          <ColorRow label="背景（上）" value={theme.bgTop} onChange={(v) => onTheme({ bgTop: v })} />
          <ColorRow label="背景（下）" value={theme.bgBottom} onChange={(v) => onTheme({ bgBottom: v })} />
          <div className="row">
            <span className="row__k">鲸鱼动画</span>
            <span className="row__v">
              <label className="switchline">
                <input type="checkbox" checked={theme.whaleAnimation} onChange={(e) => onTheme({ whaleAnimation: e.target.checked })} />
                任务运行时跳动
              </label>
            </span>
          </div>
          <div className="row">
            <span className="row__k" />
            <span className="row__v">
              <button className="btn" onClick={onResetTheme}>恢复默认外观</button>
            </span>
          </div>
        </div>

        <div className="panel">
          <div className="panel__title">运行环境</div>
          <div className="row"><span className="row__k">数据目录</span><span className="row__v">{info ? info.dataDir : '-'}</span></div>
          <div className="row">
            <span className="row__k">浏览器</span>
            <span className="row__v">
              内置浏览器 · Electron 自带 Chromium（免安装）
              <span className="dim" style={{ marginLeft: 8 }}>登录与刷课共用，每个账号独立存储登录态</span>
            </span>
          </div>
          <div className="row"><span className="row__k">内核</span><span className="row__v">{info ? 'core ' + info.version + ' / ' + info.node : '-'}</span></div>
        </div>

        <div className="panel">
          <div className="panel__title">账号</div>
          <div className="row">
            <span className="row__k">当前状态</span>
            <span className="row__v">
              {loggedIn
                ? '已登录。切账号、加账号、退出当前账号，都在对应平台页右上角「切换账号」里'
                : '未登录。去对应平台页点「登录」'}
            </span>
          </div>
        </div>

        <div className="panel">
          <div className="panel__title">诊断</div>
          <div className="row">
            <span className="row__k">导出诊断</span>
            <span className="row__v">
              <button className="btn" onClick={onExportLogs}>导出诊断信息</button>
              <span className="dim" style={{ marginLeft: 10 }}>打包日志和系统信息成 zip，出问题时发给开发者</span>
            </span>
          </div>
        </div>

        <div className="panel">
          <div className="panel__title">卸载</div>
          <div className="row">
            <span className="row__k">彻底卸载</span>
            <span className="row__v">
              <button className="btn btn--danger" onClick={() => { setUninstallError(''); setUninstallOpen(true); }}>卸载软件与数据</button>
              <span className="dim" style={{ marginLeft: 10 }}>删除程序本体、用户数据目录和桌面快捷方式，适合完全不用时清理</span>
            </span>
          </div>
        </div>

        <div className="panel panel--hint">
          <p>登录和刷课都使用软件自带的内置浏览器，不需要另外安装 Chrome。</p>
          <p>刷课时浏览器窗口贴在刷课台里；最小化或隐藏到托盘后，贴片会自动收起。</p>
          <p>换数据目录：设置 <code>CP_DATA_DIR</code>。</p>
        </div>
      </div>

      {uninstallOpen ? (
        <div className="modal">
          <div className="modal__box">
            <div className="modal__title">彻底卸载小肥鱼刷课？</div>
            <div className="modal__body">
              <p>将删除以下内容，且不可恢复：</p>
              <p>· 程序本体：当前运行的小肥鱼刷课 exe</p>
              <p>· 用户数据：账号、登录 Cookie、课表缓存、设置、主题、日志和诊断导出（{info?.dataDir || '%APPDATA%\\xiaofeiyu'}）</p>
              <p>· 桌面快捷方式：小肥鱼刷课.lnk（若存在）</p>
              <p>正在运行的刷课任务会停止；卸载完成后会弹窗提示并退出软件。</p>
              {uninstallError ? <p style={{ color: '#ffb4b2' }}>卸载启动失败：{uninstallError}</p> : null}
            </div>
            <div className="modal__actions">
              <button className="btn" disabled={uninstallBusy} onClick={() => setUninstallOpen(false)}>取消</button>
              <button className="btn btn--danger" disabled={uninstallBusy} onClick={() => { void confirmUninstall(); }}>
                {uninstallBusy ? '正在卸载…' : '彻底卸载'}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function TextPage(props: { title: string; children: ReactNode }) {
  return (
    <>
      <header className="header"><div className="header__title">{props.title}</div></header>
      <div className="content">
        <div className="panel panel--doc">{props.children}</div>
      </div>
    </>
  );
}

/* ---------------- App ---------------- */

function DisclaimerGate(props: { onAccept: () => void }) {
  const [checked, setChecked] = useState(false);
  return (
    <div className="modal">
      <div className="modal__box">
        <div className="modal__title">使用前请先了解</div>
        <div className="modal__body">
          <p>本工具仅用于学习与技术研究，会把课程视频/文档按平台接口上报进度。</p>
          <p><b>风险自负</b>：平台可能检测异常行为，可能导致课程进度异常、账号被限制，或影响成绩与纪律评定。</p>
          <p>不收集账号密码，不上传任何数据；登录态与日志只存在本机 <code>%APPDATA%\xiaofeiyu</code>。</p>
          <p>请遵守所在学校规定与平台服务条款。作者不对使用后果负责。</p>
        </div>
        <label className="modal__check">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          我已知晓并自行承担风险
        </label>
        <div className="modal__actions">
          <button className="btn btn--primary" disabled={!checked} onClick={props.onAccept}>开始使用</button>
        </div>
      </div>
    </div>
  );
}

export default function App() {
  const [page, setPage] = useState<PageId>('chaoxing');
  const [disclaimerOk, setDisclaimerOk] = useState(() => {
    try { return localStorage.getItem('cp.disclaimer.v1') === 'ok'; } catch { return false; }
  });
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [states, setStates] = useState<Record<string, PlatformState>>({});
  const [catalogs, setCatalogs] = useState<Record<string, Catalog>>({});
  const [selected, setSelected] = useState<Record<string, Set<string>>>({});
  // 每个平台各自一份：以前是全局的，切平台会把「刷新中/登录中」串过去
  const [busyByP, setBusyByP] = useState<Record<string, string | null>>({});
  const setBusyFor = useCallback((platform: string, v: string | null) => {
    setBusyByP(prev => ({ ...prev, [platform]: v }));
  }, []);
  const [toast, setToast] = useState<Toast | null>(null);
  const [logs, setLogs] = useState<LogLine[]>([]);
  const [logOpen, setLogOpen] = useState(false);
  const logRef = useRef<HTMLDivElement | null>(null);

  // 任务
  // 两个平台可以同时刷，所以任务状态全部按平台分桶
  const [runStateByP, setRunStateByP] = useState<Record<string, RunState>>({});
  const [runPlanByP, setRunPlanByP] = useState<Record<string, TaskPlanEvent | null>>({});
  const [nodeStatesByP, setNodeStatesByP] = useState<Record<string, Record<string, { ok: boolean; reason?: string; skipped?: boolean }>>>({});
  const [dismissedByP, setDismissedByP] = useState<Record<string, boolean>>({});
  const [runProgressByP, setRunProgressByP] = useState<Record<string, TaskProgressEvent | null>>({});
  const [runErrorByP, setRunErrorByP] = useState<Record<string, string | undefined>>({});
  const [runLogsByP, setRunLogsByP] = useState<Record<string, TaskLogEvent[]>>({});
  const [runBusyByP, setRunBusyByP] = useState<Record<string, boolean>>({});
  const [humanByP, setHumanByP] = useState<Record<string, string>>({});
  // 刷课台内全屏（只影响界面布局，不停用内置浏览器）；按平台记住手动开关，人工验证时自动进入
  const [taskFullscreenByP, setTaskFullscreenByP] = useState<Record<string, boolean>>({});
  const taskFsAutoRef = useRef<Record<string, boolean>>({});

  const runStateOf = useCallback((p: string): RunState => runStateByP[p] || 'idle', [runStateByP]);
  const anyRunning = Object.values(runStateByP).some(s => s === 'running' || s === 'paused' || s === 'stopping');
  const [estimateByP, setEstimateByP] = useState<Record<string, EstimateState | null>>({});
  const [estimatingByP, setEstimatingByP] = useState<Record<string, boolean>>({});
  const setEstimateFor = useCallback((platform: string, v: EstimateState | null) => {
    setEstimateByP(prev => ({ ...prev, [platform]: v }));
  }, []);
  const setEstimatingFor = useCallback((platform: string, v: boolean) => {
    setEstimatingByP(prev => ({ ...prev, [platform]: v }));
  }, []);
  const [scan, setScan] = useState<Record<string, ScanProgress>>({});
  const [settings, setSettings] = useState<AppSettings>(DEFAULT_SETTINGS);
  const [zoom, setZoom] = useState<string | null>(null);
  const [confirmStart, setConfirmStart] = useState(false);
  const [accountModal, setAccountModal] = useState(false);
  const [closeAsk, setCloseAsk] = useState(false);
  const [doneModal, setDoneModal] = useState<{
    allDone: boolean; remaining?: number; platform?: PlatformId;
    manualSkipped?: TaskNodeRef[]; failedNodes?: TaskNodeRef[]; selfCheckFixed?: number; selfCheckError?: string; otherPendingCount?: number;
  } | null>(null);
  const [yieldByP, setYieldByP] = useState<Record<string, { pauseReason?: 'manual' | 'remote-use'; autoResumeAt?: number }>>({});
  const [updateModal, setUpdateModal] = useState<UpdateModalState | null>(null);
  const [updatePhase, setUpdatePhase] = useState<UpdatePhase>('idle');
  const [updatePercent, setUpdatePercent] = useState<number | null>(null);
  const updateBusy = updatePhase === 'downloading' || updatePhase === 'verifying' || updatePhase === 'extracting' || updatePhase === 'installing';

  const [rememberClose, setRememberClose] = useState(false);
  const [themeInfo, setThemeInfo] = useState<{ theme: Theme; css: string }>({ theme: DEFAULT_THEME, css: '' });

  const reloadTheme = useCallback(async () => {
    if (!bridge || !bridge.getTheme) return;
    const t = await bridge.getTheme().catch(() => null);
    if (!t) return;
    const merged = mergeTheme(t.theme);
    applyTheme(merged);
    injectCustomCss(t.css || '');
    setThemeInfo({ theme: merged, css: t.css || '' });
  }, []);

  const themeSaveTimer = useRef<number | null>(null);
  const updateTheme = useCallback((patch: Partial<Theme>) => {
    setThemeInfo(prev => {
      const next = mergeTheme({ ...prev.theme, ...patch });
      applyTheme(next);
      if (themeSaveTimer.current) window.clearTimeout(themeSaveTimer.current);
      themeSaveTimer.current = window.setTimeout(() => {
        void bridge?.setTheme?.(patch).catch(() => { });
      }, 400);
      return { ...prev, theme: next };
    });
  }, []);

  const resetTheme = useCallback(async () => {
    if (!bridge || !bridge.resetTheme) return;
    const t = await bridge.resetTheme().catch(() => null);
    if (!t) return;
    const merged = mergeTheme(t.theme);
    applyTheme(merged);
    injectCustomCss(t.css || '');
    setThemeInfo({ theme: merged, css: t.css || '' });
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 4200);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    if (logOpen && logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
  }, [logs, logOpen]);

  const applyCatalog = useCallback((cat: Catalog) => {
    setCatalogs(prev => ({ ...prev, [cat.platform]: cat }));
    setSelected(prev => {
      const next = { ...prev };
      // 不自动勾选：以前会按"有进度且没刷完"自动勾，结果每次打开课表都默认选好几门，
      // 还跟着后台同步的进度变化乱跳。现在一律从空选择开始。
      next[cat.platform] = new Set<string>();
      return next;
    });
  }, []);

  const checkForUpdates = useCallback(async (manual: boolean) => {
    if (manual) setToast({ kind: 'info', text: '正在检查更新…' });
    try {
      const u = await call<UpdateInfo>('app.checkUpdate');
      if (u.hasUpdate) {
        if (manual) setToast(null);
        setUpdateModal({ info: u, fallbackUrl: u.url || GITHUB_URL + '/releases/latest' });
        setUpdatePhase('idle');
        setUpdatePercent(null);
      } else if (manual) {
        setToast({ kind: 'info', text: '已是最新版本 v' + u.current });
      }
    } catch (e) {
      if (!manual) return;
      setUpdateModal({
        info: null,
        error: (e as Error).message || '检查更新失败',
        fallbackUrl: GITHUB_URL + '/releases/latest',
      });
      setUpdatePhase('idle');
    }
  }, []);

  useEffect(() => {
    // 只有用户打开了「启动时检查更新」才在后台查版本；查到也只弹窗询问，绝不自动下载
    if (!settings.autoUpdate) return;
    const t = window.setTimeout(() => { void checkForUpdates(false); }, 6000);
    return () => window.clearTimeout(t);
  }, [settings.autoUpdate, checkForUpdates]);

  useEffect(() => {
    if (!bridge || !bridge.onUpdateProgress) return;
    return bridge.onUpdateProgress((p: UpdateProgress) => {
      if (p.phase === 'downloading') {
        setUpdatePhase('downloading');
        setUpdatePercent(typeof p.percent === 'number' ? p.percent : null);
      } else if (p.phase === 'verifying') {
        setUpdatePhase('verifying');
        setUpdatePercent(100);
      } else if (p.phase === 'extracting') {
        setUpdatePhase('extracting');
        setUpdatePercent(100);
      } else if (p.phase === 'installing') {
        setUpdatePhase('installing');
        setUpdatePercent(100);
      } else if (p.phase === 'error') {
        setUpdatePhase('error');
        setUpdateModal(prev => prev ? { ...prev, error: p.error || '更新下载失败' } : prev);
      }
    });
  }, []);

  const startUpdateInstall = useCallback(async () => {
    const info = updateModal && updateModal.info;
    const asset = info && info.asset;
    if (!info || !asset || !bridge) return;
    if (anyRunning) {
      setUpdateModal(prev => prev ? { ...prev, error: '当前还有刷课任务在运行，请先暂停或终止任务再更新。' } : prev);
      return;
    }
    setUpdateModal(prev => prev ? { ...prev, error: undefined } : prev);
    setUpdatePhase('downloading');
    setUpdatePercent(0);
    try {
      const dl = await bridge.updateDownload(asset);
      if (!dl || !dl.ok || !dl.filePath) throw new Error((dl && dl.error) || '下载失败');
      setUpdatePhase('installing');
      setUpdatePercent(100);
      const inst = await bridge.updateInstall({ filePath: dl.filePath, version: info.latest });
      if (!inst || !inst.ok) throw new Error((inst && inst.error) || '安装失败');
    } catch (e) {
      setUpdatePhase('error');
      setUpdateModal(prev => prev ? { ...prev, error: (e as Error).message } : prev);
    }
  }, [updateModal, anyRunning]);

  useEffect(() => {
    if (!bridge || !bridge.onCloseAsk) return;
    const off = bridge.onCloseAsk(() => setCloseAsk(true));
    return off;
  }, []);

  // 内嵌浏览器是主窗口的原生子视图，会盖在渲染层弹窗上方。
  // 任意 .modal 弹窗出现时让主进程暂时收起视图，弹窗关闭后由宿主 bounds 轮询自然恢复。
  useEffect(() => {
    let last = false;
    const sync = () => {
      const open = !!document.querySelector('.modal');
      if (open === last) return;
      last = open;
      bridge?.setHostsSuppressed?.(open);
    };
    const mo = new MutationObserver(sync);
    mo.observe(document.body, { childList: true, subtree: true });
    sync();
    return () => {
      mo.disconnect();
      bridge?.setHostsSuppressed?.(false);
    };
  }, []);

  useEffect(() => {
    if (!bridge) {
      setToast({ kind: 'error', text: '没有 Electron 桥接：请用 pnpm dev 启动，而不是直接开浏览器' });
      return;
    }
    void (async () => {
      try {
        if (bridge && bridge.getSettings) {
          const s = await bridge.getSettings().catch(() => null);
          if (s) {
            const merged = { ...DEFAULT_SETTINGS, ...s };
            setSettings(merged);
            // 开了「启动时显示免责声明」就每次强制弹，否则按 localStorage 记的来
            if (merged.showDisclaimer) {
              try { localStorage.removeItem('cp.disclaimer.v1'); } catch { /* ignore */ }
              setDisclaimerOk(false);
            }
          }
        }
        if (bridge && bridge.getTheme) {
          const t = await bridge.getTheme().catch(() => null);
          if (t) {
            const merged = mergeTheme(t.theme);
            applyTheme(merged);
            injectCustomCss(t.css || '');
            setThemeInfo({ theme: merged, css: t.css || '' });
          }
        }
        const i = await call<AppInfo>('app.info');
        setInfo(i);
        const st = await call<PlatformState[]>('app.states');
        const map: Record<string, PlatformState> = {};
        for (const s of st) {
          map[s.platform] = s;
          if (s.catalog) applyCatalog(s.catalog);
        }
        setStates(map);
        // 恢复各平台的运行状态（软件重启后也能看到还在跑的任务）
        for (const pid of ['chaoxing', 'yuketang'] as PlatformId[]) {
          const t = await call<any>('task.state', { platform: pid }).catch(() => null);
          if (t && t.state && t.state !== 'idle') {
            setRunStateByP(prev => ({ ...prev, [pid]: t.state }));
            if (t.progress) setRunProgressByP(prev => ({ ...prev, [pid]: t.progress }));
            if (t.error) setRunErrorByP(prev => ({ ...prev, [pid]: t.error }));
          }
        }
      } catch (e) {
        setToast({ kind: 'error', text: (e as Error).message });
      }
    })();

    const off = bridge.onEvent((msg: RpcEvent) => {
      if (msg.event === 'log') {
        setLogs(prev => {
          const next = prev.concat(msg.data as LogLine);
          return next.length > 300 ? next.slice(next.length - 300) : next;
        });
        return;
      }
      if (msg.event === 'catalog.updated') {
        const cat = msg.data as Catalog & { __sync?: boolean };
        if (cat.__sync) {
          // 后台同步进度：只换数字，别动用户勾选
          setCatalogs(prev => ({ ...prev, [cat.platform]: cat }));
          setStates(prev => ({ ...prev, [cat.platform]: { ...(prev[cat.platform] || { platform: cat.platform, loggedIn: true }), catalog: cat, catalogAt: cat.fetchedAt } }));
        } else {
          applyCatalog(cat);
        }
        return;
      }
      if (msg.event === 'browser.state') {
        // 只表示"浏览器开着"，跟登录态无关；以前误写 loggedIn 导致刷新完就变回未登录
        const d = msg.data as { platform: PlatformId; running: boolean };
        setStates(prev => ({ ...prev, [d.platform]: { ...(prev[d.platform] || { platform: d.platform, loggedIn: false }), running: d.running } }));
        return;
      }
      if (msg.event === 'auth.done') {
        const d = msg.data as { platform: PlatformId; account?: string; accountId?: string; loggedOut?: boolean };
        if (d.loggedOut) {
          setStates(prev => {
            const cur = prev[d.platform] || { platform: d.platform, loggedIn: false };
            const left = (cur.accounts || []).filter(a => a.id !== d.accountId);
            return { ...prev, [d.platform]: { ...cur, loggedIn: left.length > 0, account: undefined, accounts: left } };
          });
          setToast({ kind: 'info', text: '已退出当前账号' });
          return;
        }
        setStates(prev => {
          const cur = prev[d.platform] || { platform: d.platform, loggedIn: false };
          const list = (cur.accounts || []).filter(a => a.id !== d.accountId);
          if (d.accountId) list.push({ id: d.accountId, label: d.account });
          return { ...prev, [d.platform]: { ...cur, loggedIn: true, account: d.account, accounts: list, activeAccount: d.accountId || cur.activeAccount } };
        });
        setToast({ kind: 'info', text: '登录成功 ' + (d.account || '') });
        return;
      }
      if (msg.event === 'task.plan') {
        const d = msg.data as TaskPlanEvent;
        const p = d.platform || 'chaoxing';
        setRunPlanByP(prev => ({ ...prev, [p]: d }));
        setNodeStatesByP(prev => ({ ...prev, [p]: {} }));
        return;
      }
      if (msg.event === 'app.closeAsk') {
        setCloseAsk(true);
        return;
      }
      if (msg.event === 'task.human') {
        const d = msg.data as { platform: string; reason: string };
        setHumanByP(prev => ({ ...prev, [d.platform]: d.reason }));
        if (d.reason) setToast({ kind: 'info', text: (d.platform === 'yuketang' ? '雨课堂' : '学习通') + '需要你处理，已打开内置浏览器窗口' });
        return;
      }
      if (msg.event === 'task.node') {
        const d = msg.data as { platform?: string; key: string; ok: boolean; reason?: string; skipped?: boolean };
        const p = d.platform || 'chaoxing';
        setNodeStatesByP(prev => ({ ...prev, [p]: { ...(prev[p] || {}), [d.key]: { ok: d.ok, reason: d.reason, skipped: d.skipped } } }));
        return;
      }
      if (msg.event === 'task.progress') {
        const d = msg.data as TaskProgressEvent;
        setRunProgressByP(prev => ({ ...prev, [d.platform]: d }));
        return;
      }
      if (msg.event === 'task.log') {
        const d = msg.data as TaskLogEvent & { platform?: string };
        const p = d.platform || 'chaoxing';
        setRunLogsByP(prev => {
          const list = (prev[p] || []).concat(d);
          return { ...prev, [p]: list.length > 300 ? list.slice(list.length - 300) : list };
        });
        return;
      }
      if (msg.event === 'task.state') {
        const d = msg.data as {
          state: RunState; error?: string; platform?: PlatformId; allDone?: boolean; remaining?: number;
          pauseReason?: 'manual' | 'remote-use'; autoResumeAt?: number;
          manualSkipped?: TaskNodeRef[]; failedNodes?: TaskNodeRef[]; selfCheckFixed?: number; selfCheckError?: string; otherPendingCount?: number;
        };
        const p = d.platform || 'chaoxing';
        setRunStateByP(prev => ({ ...prev, [p]: d.state }));
        setYieldByP(prev => {
          if (d.state !== 'paused') { if (!prev[p]) return prev; const next = { ...prev }; delete next[p]; return next; }
          return { ...prev, [p]: { pauseReason: d.pauseReason, autoResumeAt: d.autoResumeAt } };
        });
        if (d.state === 'running') {
          setDismissedByP(prev => ({ ...prev, [p]: false }));
        }
        setRunErrorByP(prev => ({ ...prev, [p]: d.error }));
        if (d.state === 'done') {
          if (typeof d.allDone === 'boolean') {
            setDoneModal({
              allDone: d.allDone, remaining: d.remaining, platform: p,
              manualSkipped: d.manualSkipped || [], failedNodes: d.failedNodes || [], selfCheckFixed: d.selfCheckFixed || 0, selfCheckError: d.selfCheckError, otherPendingCount: d.otherPendingCount || 0,
            });
          }
          else setToast({ kind: 'info', text: (p === 'yuketang' ? '雨课堂' : '学习通') + ' 刷课完成' });
        }
        if (d.state === 'failed' && d.error) setToast({ kind: 'error', text: d.error });
        return;
      }
    });
    return off;
  }, [applyCatalog]);

  const reloadStates = useCallback(async () => {
    try {
      const list = await call<any[]>('app.states');
      const next: Record<string, any> = {};
      for (const s of list || []) next[s.platform] = s;
      setStates(prev => ({ ...prev, ...next }));
    } catch { /* ignore */ }
  }, []);

  const refresh = useCallback(async (platform: PlatformId) => {
    setBusyFor(platform, 'catalog');
    try {
      const cat = await call<Catalog>('catalog.list', { platform });
      applyCatalog(cat);
      setToast({ kind: 'info', text: '读到 ' + cat.courses.length + ' 门课，正在同步进度…' });
      // 后台逐门补进度（新版课表页不给任务点进度，只能进课程页读）
      // 雨课堂每门只要 2 秒，直接全量；学习通要进课程页（约 9 秒），先同步 15 门
      void call<{ scanned: number; updated: number }>('catalog.syncProgress', { platform, limit: platform === 'yuketang' ? 40 : 15 })
        .then((r) => { if (r && r.updated) setToast({ kind: 'info', text: '已同步 ' + r.updated + ' 门课的进度' }); })
        .catch(() => { });
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'CAPTCHA') {
        setToast({ kind: 'info', text: '学习通要过人机验证，已帮你打开窗口，完成验证后点「刷新课表」' });
        void call('session.openVisible', { platform }).catch(() => { });
      } else if (err.code === 'NEED_LOGIN') {
        // 登录态失效：把按钮切回「登录」，但账号记录保留（别删，删了还得重新扫码）
        setStates(prev => {
          const cur = prev[platform] || { platform, loggedIn: false };
          return { ...prev, [platform]: { ...cur, loggedIn: false } };
        });
        setToast({ kind: 'info', text: '学习通/雨课堂的登录态失效了，点右上角「登录」重新扫一次' });
      } else {
        setToast({ kind: 'error', text: err.message });
      }
    } finally {
      setBusyFor(platform, null);
    }
  }, [applyCatalog, setBusyFor]);

  const login = useCallback(async (platform: PlatformId) => {
    setBusyFor(platform, 'login');
    setToast({ kind: 'info', text: '正在打开登录窗口，请稍候…' });
    try {
      await call('session.login', { platform });
      await reloadStates();
      await refresh(platform);
      await reloadStates();
      setToast({ kind: 'info', text: '已登录，可以开始刷课' });
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'LOGIN_CANCELLED') setToast({ kind: 'info', text: '已取消登录' });
      else setToast({ kind: 'error', text: err.message });
    } finally {
      setBusyFor(platform, null);
    }
  }, [refresh, reloadStates, setBusyFor]);

  const cancelLogin = useCallback(async (platform: PlatformId) => {
    try { await call('session.cancelLogin', { platform }); } catch { /* 登录已经结束时忽略 */ }
  }, []);

  const toggle = useCallback((platform: PlatformId, id: string) => {
    setSelected(prev => {
      const cur = new Set(prev[platform] || []);
      if (cur.has(id)) cur.delete(id); else cur.add(id);
      return { ...prev, [platform]: cur };
    });
  }, []);

  const toggleAll = useCallback((platform: PlatformId, on: boolean, ids?: string[]) => {
    const cat = catalogs[platform];
    const target = ids || (cat ? cat.courses.map(c => c.id) : []);
    setSelected(prev => {
      const cur = new Set(prev[platform] || []);
      for (const id of target) { if (on) cur.add(id); else cur.delete(id); }
      return { ...prev, [platform]: cur };
    });
  }, [catalogs]);

  const activePlatform: PlatformId | null = (page === 'chaoxing' || page === 'yuketang') ? page : null;

  const taskShownForActive = (() => {
    if (!activePlatform || dismissedByP[activePlatform]) return false;
    const s = runStateByP[activePlatform] || 'idle';
    return s === 'running' || s === 'paused' || s === 'stopping' || s === 'done' || s === 'failed';
  })();
  const taskFullscreenForActive = activePlatform ? taskShownForActive && !!taskFullscreenByP[activePlatform] : false;

  // 人工验证出现时自动进入刷课台全屏；问题解决（humanHint 清空）后自动缩回原布局。
  // 用户手动点开关时以手动值为准；手动进入的全屏在任务结束/返回选课后取消。
  useEffect(() => {
    if (!activePlatform) return;
    const p = activePlatform;
    const hasHuman = !!humanByP[p];
    const wasAuto = !!taskFsAutoRef.current[p];
    if (hasHuman && !wasAuto) {
      taskFsAutoRef.current[p] = true;
      setTaskFullscreenByP(prev => ({ ...prev, [p]: true }));
    } else if (!hasHuman && wasAuto) {
      taskFsAutoRef.current[p] = false;
      setTaskFullscreenByP(prev => ({ ...prev, [p]: false }));
    }
  }, [activePlatform, humanByP]);

  // 告诉主进程当前刷课台/页面，人工验证时主进程据此判断是内嵌全屏还是弹 1000×720 BaseWindow。
  useEffect(() => {
    bridge?.setActivePlatform?.(activePlatform);
  }, [activePlatform]);

  const toggleTaskFullscreen = useCallback((platform: PlatformId) => {
    taskFsAutoRef.current[platform] = false;
    setTaskFullscreenByP(prev => ({ ...prev, [platform]: !prev[platform] }));
  }, []);

  const closeTaskView = useCallback((platform: PlatformId) => {
    taskFsAutoRef.current[platform] = false;
    setTaskFullscreenByP(prev => ({ ...prev, [platform]: false }));
    setDismissedByP(prev => ({ ...prev, [platform]: true }));
  }, []);

  const selectedIdsOf = useCallback((platform: PlatformId): string[] => {
    const cat = catalogs[platform];
    const key = platform === 'chaoxing' ? 'courseid' : 'classroomId';
    return Array.from(selected[platform] || new Set<string>()).map(id => {
      const c = cat ? cat.courses.find(x => x.id === id) : undefined;
      const ref: any = c ? c.ref : null;
      return ref && ref[key] ? String(ref[key]) : '';
    }).filter(Boolean);
  }, [selected, catalogs]);

  const activeSelected = useMemo(
    () => (activePlatform ? selectedIdsOf(activePlatform) : []),
    [activePlatform, selectedIdsOf],
  );

  // 每个平台各自分析选课预计时长：切到另一个平台不会丢掉已勾选平台的后台结果
  const chaoxingSelected = useMemo(() => selectedIdsOf('chaoxing'), [selectedIdsOf]);
  const yuketangSelected = useMemo(() => selectedIdsOf('yuketang'), [selectedIdsOf]);
  const estimateStart = useCallback((platform: PlatformId) => {
    setEstimateFor(platform, null);
    setEstimatingFor(platform, true);
  }, [setEstimateFor, setEstimatingFor]);
  const estimateClear = useCallback((platform: PlatformId) => {
    setEstimateFor(platform, null);
    setEstimatingFor(platform, false);
  }, [setEstimateFor, setEstimatingFor]);
  const estimateDone = useCallback((platform: PlatformId, r: EstimateApiResult) => {
    if (r.skipped) { setEstimateFor(platform, null); setEstimatingFor(platform, false); return; }
    setEstimateFor(platform, { totalSec: r.totalSec, todo: (r.courses || []).reduce((s, c) => s + (c.todo || 0), 0) });
    if (r.courses && r.courses.length) {
      setScan(prev => {
        const next = { ...prev };
        for (const c of r.courses) next[c.courseId] = { done: c.done, total: c.total };
        return next;
      });
    }
    setEstimatingFor(platform, false);
  }, [setEstimateFor, setEstimatingFor]);
  const cxBlocked = (() => { const s = runStateByP.chaoxing || 'idle'; return s === 'running' || s === 'paused' || s === 'stopping'; })();
  const ykBlocked = (() => { const s = runStateByP.yuketang || 'idle'; return s === 'running' || s === 'paused' || s === 'stopping'; })();
  usePlatformEstimate('chaoxing', chaoxingSelected, settings.rateMode, cxBlocked, estimateStart, estimateDone, estimateClear);
  usePlatformEstimate('yuketang', yuketangSelected, settings.rateMode, ykBlocked, estimateStart, estimateDone, estimateClear);

  const startRun = useCallback(async () => {
    if (!activePlatform || !activeSelected.length) return;
    if (settings.conflictWarning) { setConfirmStart(true); return; }
    await doStart();
  }, [activePlatform, activeSelected, settings.conflictWarning]);

  const doStart = useCallback(async () => {
    if (!activePlatform || !activeSelected.length) return;
    setConfirmStart(false);
    const pid = activePlatform;
    setRunBusyByP(prev => ({ ...prev, [pid]: true }));
    setRunLogsByP(prev => ({ ...prev, [pid]: [] }));
    setHumanByP(prev => ({ ...prev, [pid]: '' }));
    setRunProgressByP(prev => ({ ...prev, [pid]: null }));
    try {
      setDismissedByP(prev => ({ ...prev, [pid]: false }));
      await call('task.start', {
        platform: activePlatform,
        courseIds: activeSelected,
        prefs: {
          faceCapture: settings.faceCapture,
          rateMode: settings.rateMode,
          nodeGapSec: settings.nodeGapSec,
          autoResumeAfterUse: settings.autoResumeAfterUse,
        },
      });
      setToast({ kind: 'info', text: '已开始，浏览器在后台无窗口运行' });
    } catch (e) {
      const err = e as Error & { code?: string };
      setRunStateByP(prev => ({ ...prev, [pid]: 'idle' }));
      setToast({ kind: 'error', text: err.code === 'NEED_LOGIN' ? '未登录，请先点「登录」' : err.message });
    } finally {
      setRunBusyByP(prev => ({ ...prev, [pid]: false }));
    }
  }, [activePlatform, activeSelected, settings.faceCapture, settings.rateMode, settings.nodeGapSec, settings.autoResumeAfterUse]);

  const pauseRun = useCallback(async (platform: PlatformId) => {
    try { await call('task.pause', { platform }); } catch (e) { setToast({ kind: 'error', text: (e as Error).message }); }
  }, []);
  const resumeRun = useCallback(async (platform: PlatformId) => {
    setRunBusyByP(prev => ({ ...prev, [platform]: true }));
    try { await call('task.resume', { platform }); } catch (e) { setToast({ kind: 'error', text: (e as Error).message }); }
    finally { setRunBusyByP(prev => ({ ...prev, [platform]: false })); }
  }, []);
  const stopRun = useCallback(async (platform: PlatformId) => {
    setDismissedByP(prev => ({ ...prev, [platform]: true }));
    try {
      await call('task.stop', { platform });
      if (settings.clearCacheOnStop) {
        await call('session.clearCache', { platform }).catch(() => { });
      }
    } catch (e) { setToast({ kind: 'error', text: (e as Error).message }); }
  }, [settings.clearCacheOnStop]);

  const jumpRun = useCallback(async (platform: PlatformId, courseId: string, key: string) => {
    setRunBusyByP(prev => ({ ...prev, [platform]: true }));
    try {
      await call('task.jump', { platform, courseId, key });
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setRunBusyByP(prev => ({ ...prev, [platform]: false }));
    }
  }, []);

  const retrySkipped = useCallback(async (platform: PlatformId) => {
    setRunBusyByP(prev => ({ ...prev, [platform]: true }));
    try {
      await call('task.retrySkipped', { platform });
      setDoneModal(null);
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    } finally {
      setRunBusyByP(prev => ({ ...prev, [platform]: false }));
    }
  }, []);

  const progressOf = useCallback((platform: PlatformId): ScanProgress | null => {
    const ids = selectedIdsOf(platform);
    let done = 0;
    let total = 0;
    let any = false;
    for (const courseId of ids) {
      const s = scan[courseId];
      if (s && s.total) { done += s.done; total += s.total; any = true; }
    }
    return any ? { done, total } : null;
  }, [selectedIdsOf, scan]);

  // 只有「当前平台就是任务所在平台」时才把任务状态/日志给面板，
  // 否则切到另一个平台会看到别人家的日志和进度
  const runProps: RunPanelProps | null = activePlatform ? {
    platform: activePlatform,
    selectedCount: activeSelected.length,
    estimate: estimateByP[activePlatform] || null,
    estimating: !!estimatingByP[activePlatform],
    state: runStateOf(activePlatform),
    progress: runProgressByP[activePlatform] || null,
    error: runErrorByP[activePlatform],
    logs: runLogsByP[activePlatform] || [],
    busy: !!runBusyByP[activePlatform],
    rateMode: settings.rateMode,
    onRateMode: (v) => void updateSetting({ rateMode: v }),
    onStart: () => void startRun(),
    onPause: () => void pauseRun(activePlatform),
    onResume: () => void resumeRun(activePlatform),
    onStop: () => void stopRun(activePlatform),
    autoResumeAfterUse: settings.autoResumeAfterUse !== false,
    onAutoResumeAfterUseChange: (v) => void updateSetting({ autoResumeAfterUse: v }),
  } : null;

  const acceptDisclaimer = useCallback(() => {
    try { localStorage.setItem('cp.disclaimer.v1', 'ok'); } catch { /* ignore */ }
    setDisclaimerOk(true);
  }, []);

  const updateSetting = useCallback(async (patch: Partial<AppSettings>) => {
    setSettings(prev => ({ ...prev, ...patch }));
    try {
      if (bridge && bridge.setSettings) {
        const s = await bridge.setSettings(patch);
        if (s) setSettings({ ...DEFAULT_SETTINGS, ...s });
      }
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    }
  }, []);

  const switchToAccount = useCallback(async (platform: PlatformId, accountId: string) => {
    try {
      await call('session.switchAccount', { platform, accountId, account: accountId });
      setAccountModal(false);
      setToast({ kind: 'info', text: '已切换账号，正在刷新课表…' });
      await reloadStates();
      await refresh(platform);
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    }
  }, [refresh, reloadStates]);

  const addAccount = useCallback(async (platform: PlatformId) => {
    const st = states[platform];
    const existing = (st && st.accounts) ? st.accounts.length : 0;
    const accountId = 'acc' + (existing + 1) + '_' + Date.now().toString(36).slice(-4);
    setAccountModal(false);
    setBusyFor(platform, 'login');
    setToast({ kind: 'info', text: '正在打开登录窗口，请稍候…' });
    try {
      await call('session.login', { platform, account: accountId });
      await reloadStates();
      await refresh(platform);
      setToast({ kind: 'info', text: '新账号已保存' });
    } catch (e) {
      const err = e as Error & { code?: string };
      if (err.code === 'LOGIN_CANCELLED') setToast({ kind: 'info', text: '已取消登录' });
      else setToast({ kind: 'error', text: err.message });
    } finally {
      setBusyFor(platform, null);
    }
  }, [states, refresh, setBusyFor]);

  const logout = useCallback(async (platform?: PlatformId) => {
    const target = platform || activePlatform;
    if (!target) return;
    try {
      await call('session.logout', { platform: target });
      setCatalogs(prev => { const next = { ...prev }; delete next[target]; return next; });
      setSelected(prev => ({ ...prev, [target]: new Set<string>() }));
      setScan({});
      await reloadStates();
      setToast({ kind: 'info', text: '已退出当前账号' });
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    }
  }, [activePlatform, reloadStates]);

  const exportLogs = useCallback(async () => {
    try {
      type ExportResult = { ok: boolean; path?: string; canceled?: boolean; error?: string };
      const r: ExportResult = bridge ? await bridge.exportLogs() : { ok: false, error: '没有 Electron 桥接' };
      if (r.canceled) return;
      if (!r.ok) { setToast({ kind: 'error', text: r.error || '导出失败' }); return; }
      setToast({ kind: 'info', text: '已导出：' + r.path });
    } catch (e) {
      setToast({ kind: 'error', text: (e as Error).message });
    }
  }, []);

  const body = useMemo(() => {
    if (page === 'settings') {
      return (
        <SettingsView
          info={info}
          onExportLogs={exportLogs}
          loggedIn={!!(states['chaoxing'] && states['chaoxing'].loggedIn)}
          onLogout={logout}
          settings={settings}
          onSetting={(p) => void updateSetting(p)}
          theme={themeInfo.theme}
          onTheme={(p) => void updateTheme(p)}
          onResetTheme={() => void resetTheme()}
          onCheckUpdate={() => { void checkForUpdates(true); }}
        />
      );
    }
    if (page === 'disclaimer') {
      return (
        <TextPage title="免责声明">
          <p>本项目仅用于学习与技术研究，不提供任何形式的商业服务。</p>
          <p>使用本软件产生的一切后果由使用者自行承担，包括但不限于账号被平台限制、课程成绩受影响、学校纪律处分。</p>
          <p>请遵守所在学校的规章制度与平台服务条款。作者不对任何间接或直接损失负责。</p>
          <p>软件不收集、不上传任何账号信息。所有 Cookie 都保存在本机数据目录，删除该目录即等同于退出登录。</p>
        </TextPage>
      );
    }
    if (page === 'support') {
      return (
        <TextPage title="支持作者">
          <p>小肥鱼刷课完全免费，不收集任何账号信息。</p>
          <p>如果它帮到了你，可以请作者喝杯水 ☕</p>
          <div className="qr-row">
            <figure className="qr">
              <img src={qrWechat} alt="微信收款码" onClick={() => setZoom(qrWechat)} />
              <figcaption>微信</figcaption>
            </figure>
            <figure className="qr">
              <img src={qrAlipay} alt="支付宝收款码" onClick={() => setZoom(qrAlipay)} />
              <figcaption>支付宝</figcaption>
            </figure>
          </div>
          <p className="dim">个人工具，不设付费版，也不做激活码。点图片可以放大。</p>
        </TextPage>
      );
    }
    if (page === 'about') {
      return (
        <TextPage title="关于">
          <div className="about">
            <img className="about__logo" src={logoGif} alt="" />
            <div>
              <div className="about__name">小肥鱼刷课<WhaleTail active={false} /></div>
              <div className="about__ver">版本 {info ? info.version : '-'} · 本地运行</div>
            </div>
          </div>

          <p><b>这是什么</b><br />
            一个跑在自己电脑上的网课进度工具。学习通、雨课堂两个平台都能用，
            登录、拉课表、刷课全在本机完成，不经过任何服务器，也不上传账号信息。</p>

          <p><b>能做什么</b><br />
            · 学习通：真实播放，无限制课程最高 <b>16x</b>；新装默认 2x，可选 1x / 1.5x / 2x 保险档（受限课程自动压到 2x、再不行 1x）<br />
            · 开始刷课前按所选倍速估算时长；刷课台的预计剩余会实时倒计时，多门课显示合计<br />
            · 设置里可以手动创建桌面快捷方式，直接指向当前便携版 exe（不随下载自动创建）<br />
            · 登录窗口可随时关闭并取消登录；关闭主窗口前会先收起登录窗口，不再挡住退出选择框<br />
            · 登录成功按当前账号分区的 Cookie / 雨课堂接口回执检测；登录页加载失败会重试并提示网络错误<br />
            · CDP 端口自动选空闲端口；首次宿主页就绪最多等 30 秒，降低刚启动时登录失败的概率<br />
            · 选课列表可按课程名、教师或课程号搜索；16x / 8x 播放卡住时先暂停缓冲、轻推位置唤醒，再不行才降速重试<br />
            · 浏览器缓存默认每 7 天自动清理，也可在设置里立即清理；只清可重建缓存，保留登录态、课表、设置、日志和诊断导出；设置里还能一键卸载软件与本地数据<br />
            · 刷课台左侧知识点列表可点击跳转，多门课分组显示课程名；用户手动跳过的节点不自动补刷，结束时在弹窗里提醒并可选补刷<br />
            · 视频/文档/PPT 已刷完但只剩题目未做的知识点会缓存 7 天，下次扫描这些课时直接跳过；记录在 runtime，不会被「停止后清缓存」或浏览器缓存清理删除<br />
            · 检测到其他设备正在使用学习通时立即暂停（不降速、不判失败）；设置 → 学习通和课程页底部的同款下拉都可切换自动等待重试（15/30/60 分钟退避，最多 3 次）或只暂停等手动继续<br />
            · 每个视频播完都会回查服务端（isPassed + playTime），没认可就整门课降速重刷；播放途中也会定时复核，累计观看时长已经达标时直接切到下一个任务点<br />
            · 雨课堂：伪造心跳上报，不用真的看完，一个视频十几秒<br />
            · 双平台可以同时刷，互不影响；每门课独立计算降速<br />
            · 一轮跑完会自动<b>全量收尾自检</b>：只对未通过的视频节点补刷最多两轮，仍失败的逐条列出；纯作业/题目只提示数量、不算视频失败也不补刷；手动跳过的节点单独提醒可选补刷<br />
            · 遇到验证码 / 网络异常会自动进入刷课台全屏或弹出可见验证窗口，处理完继续<br />
            · <b>内置浏览器</b>：不用另外装 Chrome，登录态按账号独立保存；平台会话未过期时，退出后再次打开仍然保留<br />
            · 刷课台里直接看实时浏览器画面，不再靠定时截图<br />
            · 刷课台内一键全屏，侧边栏同步收起；打开日志并向下滚动时视频片会自动收起，不遮挡界面<br />
            · 隐藏或最小化时从任务栏关闭，会先恢复并聚焦窗口，再弹出关闭方式选择框<br />
            · 托盘常驻，关窗可以选隐藏到后台继续刷</p>

          <p><b>怎么用</b><br />
            1. 侧边栏选平台 → 点「登录」，在弹出的窗口里扫码<br />
            2. 「刷新课表」→ 勾选课程（底部显示预计时长）<br />
            3. 「开始刷课」→ 切到刷课台：左边知识点清单、右边当前任务点 + 视频片 + 进度<br />
            4. 随时暂停 / 继续 / 终止；全部完成后弹「刷完了」</p>

          <p><b>首次启动默认</b><br />
            免责声明、开刷前提醒和启动时检查更新默认开启，学习通默认倍速 2x；已经保存的个人设置会保留原选择。</p>

          <p><b>刷课期间的注意事项</b><br />
            · 别在其它浏览器或手机上打开<b>同一门课的章节页</b> —— 学习通的章节凭证是按"账号+章节"发的，
            另一个页面进来后这边上报可能失效，表现就是视频播完进度不涨。看课表、成绩不受影响。<br />
            · 确实需要在别处使用学习通时，软件会暂停并可设置自动续刷；但仍建议不要同时占用，避免反复中断。不要开着 VPN 使用，否则视频无法加载或播放中断。<br />
            · 刷课使用软件内置的浏览器视图，不要另开同平台页面去操作它；要停就点界面上的「终止」。</p>

          <p><b>暂时不做的</b><br />
            · <b>刷题 / 答题</b>：章节测验、作业、考试一律不碰，遇到也只会跳过<br />
            · 不做静默升级：只在手动检查或开启启动检查时提示，确认后才下载，替换前保留旧版备份<br />
            · 浅色主题：目前只有深色，外观里可以调色但没做浅色方案</p>

          <p><b>需要什么</b><br />
            使用软件自带的<b>内置浏览器</b>，下载即用，不需要你另外装 Chrome 或 Edge。</p>

          <p><b>数据存在哪</b><br />
            <span className="theme-path">%APPDATA%\xiaofeiyu</span><br />
            Partitions（内置浏览器登录态）、catalog（课表缓存）、logs（日志）、设置与主题都在这里。
            删掉这个目录 = 彻底登出 + 清空所有痕迹。</p>

          <p><b>仓库</b><br />
            <a
              className="link"
              href={GITHUB_URL}
              onClick={(e) => { e.preventDefault(); void bridge?.openExternal(GITHUB_URL); }}
            >{GITHUB_URL}</a></p>
        </TextPage>
      );
    }
    if (page === 'community') {
      return (
        <TextPage title="问题反馈">
          <p>出问题时别只描述现象，带上诊断文件，我能直接看到内核日志和环境信息。</p>
          <p><b>怎么导出诊断文件：</b></p>
          <p>1. 打开「设置」→ 点「导出诊断信息」<br />
             2. 选个位置保存，会得到一个 zip<br />
             3. 把这个 zip 作为附件发给我</p>
          <div className="panel panel--hint" style={{ marginTop: 12 }}>
            <p>
              邮箱：
              <a
                className="link"
                href="mailto:Hicarose121020@163.com"
                onClick={(e) => { e.preventDefault(); void bridge?.openExternal('mailto:Hicarose121020@163.com'); }}
              >Hicarose121020@163.com</a>
              <button className="btn" style={{ marginLeft: 8, padding: '2px 8px', fontSize: 12 }} onClick={() => { void bridge?.copyText('Hicarose121020@163.com'); }}>复制</button>
            </p>
            <p>
              GitHub Issues：
              <a
                className="link"
                href={GITHUB_URL + '/issues'}
                onClick={(e) => { e.preventDefault(); void bridge?.openExternal(GITHUB_URL + '/issues'); }}
              >{GITHUB_URL}/issues</a>
              <button className="btn" style={{ marginLeft: 8, padding: '2px 8px', fontSize: 12 }} onClick={() => { void bridge?.copyText(GITHUB_URL + '/issues'); }}>复制</button>
            </p>
          </div>
          <p><b>邮件里顺手写清这几条，能省一轮来回：</b></p>
          <p>· 哪个平台、哪门课、卡在哪一步<br />
             · 是「一直不动」「报错」还是「刷完了但进度没涨」<br />
             · 大概什么时间出的问题（日志里按时间能对上）<br />
             · 你开没开代理（TUN 模式会影响视频加载）</p>
          <div className="row" style={{ marginTop: 16 }}>
            <button className="btn btn--primary" onClick={exportLogs}>导出诊断信息</button>
          </div>
        </TextPage>
      );
    }
    const p = uiPlatform(page as PlatformId);

    // 刷课中：主区切成刷课台。两个平台各看各的
    const stHere = runStateByP[p.id] || 'idle';
    const progHere = runProgressByP[p.id] || null;
    const showTask = !dismissedByP[p.id] &&
      (stHere === 'running' || stHere === 'paused' || stHere === 'stopping' || stHere === 'done' || stHere === 'failed');
    if (showTask) {
      const progCourseId = progHere ? progHere.courseId : '';
      return (
        <TaskView
          platform={p.id}
          account={states[p.id]?.activeAccount || 'default'}
          state={stHere}
          progress={progHere}
          plan={runPlanByP[p.id] || null}
          nodeStates={nodeStatesByP[p.id] || {}}
          humanHint={humanByP[p.id] || null}
          yieldInfo={yieldByP[p.id] || null}
          showVideo={!!settings.videoPane}
          onToggleVideo={() => void updateSetting({ videoPane: !settings.videoPane })}
          fullscreen={taskFullscreenForActive}
          onToggleFullscreen={() => toggleTaskFullscreen(p.id)}
          error={runErrorByP[p.id] ?? null}
          logs={runLogsByP[p.id] || []}
          courseProgress={progCourseId && scan[progCourseId] ? scan[progCourseId] : null}
          busy={!!runBusyByP[p.id]}
          onPause={() => void pauseRun(p.id)}
          onResume={() => void resumeRun(p.id)}
          onStop={() => void stopRun(p.id)}
          onJump={(courseId, key) => void jumpRun(p.id, courseId, key)}
          onBack={() => closeTaskView(p.id)}
        />
      );
    }

    return (
      <PlatformView
        platform={p}
        state={states[p.id]}
        catalog={catalogs[p.id] && catalogs[p.id].platform === p.id ? catalogs[p.id] : undefined}
        selected={selected[p.id] || new Set<string>()}
        busy={busyByP[p.id] || null}
        onToggle={(id) => toggle(p.id, id)}
        onToggleAll={(on, ids) => toggleAll(p.id, on, ids)}
        onRefresh={() => void refresh(p.id)}
        onLogin={() => void login(p.id)}
        onCancelLogin={() => void cancelLogin(p.id)}
        onOpenAccounts={() => setAccountModal(true)}
        run={runProps}
        scan={scan}
        onSyncAll={() => { void call('catalog.syncProgress', { platform: p.id, limit: 200 }).catch(() => { }); }}
      />
    );
  }, [page, info, states, catalogs, selected, busyByP, refresh, login, cancelLogin, toggle, toggleAll, runProps, scan, exportLogs, logout, settings, updateSetting, themeInfo, runStateByP, dismissedByP, runProgressByP, runPlanByP, nodeStatesByP, runErrorByP, runLogsByP, runBusyByP, taskFullscreenForActive, toggleTaskFullscreen, closeTaskView, jumpRun, yieldByP, retrySkipped]);

  if (!disclaimerOk) {
    return (
      <div className="app">
        <div className="titlebar"><span className="titlebar__title">小肥鱼刷课</span></div>
        <Sidebar
        page={page}
        onSelect={setPage}
        stateOf={(p) => states[p]}
        progressOf={progressOf}
        logoAnimated={settings.logoAnimated}
        collapsed={settings.sidebarCollapsed || taskFullscreenForActive}
        onToggleCollapse={() => void updateSetting({ sidebarCollapsed: !settings.sidebarCollapsed })}
        runState={anyRunning ? 'running' : 'idle'}
        appVersion={info ? info.version : '-'}
      />
        <main className="main"><DisclaimerGate onAccept={acceptDisclaimer} /></main>
      </div>
    );
  }

  return (
    <div className="app">
      <div className="titlebar"><span className="titlebar__title">小肥鱼刷课</span></div>
      <Sidebar
        page={page}
        onSelect={setPage}
        stateOf={(p) => states[p]}
        progressOf={progressOf}
        logoAnimated={settings.logoAnimated}
        collapsed={settings.sidebarCollapsed || taskFullscreenForActive}
        onToggleCollapse={() => void updateSetting({ sidebarCollapsed: !settings.sidebarCollapsed })}
        runState={anyRunning ? 'running' : 'idle'}
        appVersion={info ? info.version : '-'}
      />
      <main className="main">{body}</main>

      {updateModal ? (
        <div className="modal">
          <div className="modal__box">
            <div className="modal__title">
              {updateModal.info?.hasUpdate ? '发现新版本 v' + updateModal.info.latest : '检查更新'}
            </div>
            <div className="modal__body">
              {updateModal.info ? (
                <>
                  <p>当前 v{info ? info.version : '-'}，最新发布版本是 v{updateModal.info.latest}。</p>
                  {updateModal.info.asset ? (
                    <p className="dim">
                      安装包：{updateModal.info.asset.name} · {fmtBytes(updateModal.info.asset.size)}
                      {updateModal.info.asset.digest ? ' · 已提供 SHA256 校验' : ' · 发布页未提供校验摘要'}
                    </p>
                  ) : (
                    <p>这个版本没有可直接安装的 Windows 包，请打开 Releases 手动下载。</p>
                  )}
                  {updateModal.info.notes ? (
                    <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, maxHeight: 170, overflow: 'auto', margin: '8px 0' }}>
                      {updateModal.info.notes}
                    </pre>
                  ) : null}
                  <p className="dim">
                    点击「下载并安装」后才会下载；校验失败会停下，替换前会保留旧版 .bak 备份；新版启动即失败会自动恢复旧版。
                    程序没有代码签名，系统可能提示来源不明。
                  </p>
                  {updateBusy ? (
                    <div style={{ marginTop: 10 }}>
                      <div className="task__bar">
                        <div className="task__bar-fill" style={{ width: (updatePercent ?? 0) + '%' }} />
                      </div>
                      <p className="dim" style={{ marginTop: 6 }}>
                        {updatePhase === 'downloading' ? '正在下载更新包'
                          : updatePhase === 'verifying' ? '正在校验文件'
                            : updatePhase === 'extracting' ? '正在解压安装包'
                              : '正在替换程序并重启'}
                        {updatePercent != null && updatePhase !== 'installing' ? ' · ' + updatePercent + '%' : ''}
                      </p>
                    </div>
                  ) : null}
                  {updateModal.error ? <p style={{ color: '#ff8b86', marginTop: 8 }}>{updateModal.error}</p> : null}
                </>
              ) : (
                <>
                  <p>检查更新没有成功：{updateModal.error}</p>
                  <p className="dim">可以直接打开 Releases 页面手动下载新版本。</p>
                </>
              )}
            </div>
            <div className="modal__actions">
              {updateModal.info ? (
                <>
                  <button
                    className="btn"
                    disabled={updateBusy}
                    onClick={() => { setUpdateModal(null); setUpdatePhase('idle'); setUpdatePercent(null); }}
                  >
                    暂不更新
                  </button>
                  <button className="btn" disabled={updateBusy} onClick={() => { void bridge?.openExternal(updateModal.fallbackUrl); }}>
                    去 Releases
                  </button>
                  {updateModal.info.asset ? (
                    <button className="btn btn--primary" disabled={updateBusy} onClick={() => void startUpdateInstall()}>
                      {updatePhase === 'downloading' ? '下载中…'
                        : updatePhase === 'verifying' ? '校验中…'
                          : updatePhase === 'extracting' ? '解压中…'
                            : updatePhase === 'installing' ? '正在安装…'
                              : updateModal.error ? '重试下载并安装' : '下载并安装'}
                    </button>
                  ) : null}
                </>
              ) : (
                <>
                  <button className="btn" onClick={() => setUpdateModal(null)}>关闭</button>
                  <button
                    className="btn btn--primary"
                    onClick={() => { void bridge?.openExternal(updateModal.fallbackUrl); setUpdateModal(null); }}
                  >
                    打开 Releases
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      ) : null}

      {doneModal ? (() => {
        const dmPlatform = doneModal.platform || 'chaoxing';
        const manual = doneModal.manualSkipped || [];
        const failed = doneModal.failedNodes || [];
        const title = doneModal.selfCheckError
          ? '刷课结束，但收尾自检没有跑完'
          : failed.length
          ? '刷完了，但还有没完成的'
          : manual.length ? '刷完了，有手动跳过的知识点' : '刷完了';
        return (
          <div className="modal">
            <div className="modal__box modal__box--wide">
              <div className="modal__title">{title}</div>
              <div className="modal__body">
                {(doneModal.selfCheckFixed || 0) > 0 ? (
                  <p>收尾自检补刷成功 {doneModal.selfCheckFixed} 个视频知识点。</p>
                ) : null}
                {doneModal.selfCheckError ? (
                  <p>收尾自检中断：{doneModal.selfCheckError}。建议再点一次「开始刷课」检查未完成任务点。</p>
                ) : null}
                {(doneModal.otherPendingCount || 0) > 0 ? (
                  <p>另有 {doneModal.otherPendingCount} 个作业/题目类任务点未做：软件不会自动处理，也不计入视频失败。</p>
                ) : null}
                {failed.length ? (
                  <>
                    <p>自动补刷（最多两轮）后仍有 {failed.length} 个视频知识点未通过：</p>
                    <ul className="done-list">
                      {failed.slice(0, 80).map((x, i) => (
                        <li key={'f' + i}>{x.courseName ? x.courseName + ' · ' : ''}{x.title}</li>
                      ))}
                    </ul>
                    {failed.length > 80 ? <p className="dim">另有 {failed.length - 80} 个，未全部列出。</p> : null}
                  </>
                ) : (
                  <p>{manual.length
                    ? '自动处理的视频任务点都已通过；下面这些是你手动跳过的，软件不会自动补刷。'
                    : '本次选中的课程已经全部处理完，自检也确认过：视频任务点都已完成。'}</p>
                )}
                {manual.length ? (
                  <>
                    <p>手动跳过 {manual.length} 个（未刷）：</p>
                    <ul className="done-list">
                      {manual.slice(0, 80).map((x, i) => (
                        <li key={'m' + i}>{x.courseName ? x.courseName + ' · ' : ''}{x.title}</li>
                      ))}
                    </ul>
                    {manual.length > 80 ? <p className="dim">另有 {manual.length - 80} 个，未全部列出。</p> : null}
                    <p className="dim">可以点下方「补刷跳过的 {manual.length} 个」让软件补上，或直接点「确认完成」结束本次刷课。</p>
                  </>
                ) : null}
                {doneModal.allDone === false && !failed.length && !doneModal.selfCheckError ? <p>还有 {doneModal.remaining} 个视频知识点未完成。</p> : null}
                <p className="dim">失败列表只统计视频任务点；作业/题目类任务点不会自动处理，也不计入失败。</p>
              </div>
              <div className="modal__actions">
                {manual.length ? (
                  <button className="btn" disabled={!!runBusyByP[dmPlatform]} onClick={() => setDoneModal(null)}>确认完成</button>
                ) : null}
                {manual.length ? (
                  <button className="btn btn--primary" disabled={!!runBusyByP[dmPlatform]} onClick={() => void retrySkipped(dmPlatform)}>
                    补刷跳过的 {manual.length} 个
                  </button>
                ) : (
                  <button className="btn btn--primary" onClick={() => setDoneModal(null)}>知道了</button>
                )}
              </div>
            </div>
          </div>
        );
      })() : null}

      {closeAsk ? (
        <div className="modal">
          <div className="modal__box">
            <div className="modal__title">
              {anyRunning ? '还有任务在跑' : '要退出还是隐藏到托盘？'}
            </div>
            <div className="modal__body">
              {anyRunning
                ? <p>退出会中断任务，已完成的不会丢，下次可以接着刷。</p>
                : <p>隐藏到托盘后程序继续在后台运行，点托盘图标可以再打开。</p>}
            </div>
            <label className="modal__check">
              <input type="checkbox" checked={rememberClose} onChange={(e) => setRememberClose(e.target.checked)} />
              记住我的选择（可在设置里改）
            </label>
            <div className="modal__actions">
              <button className="btn" onClick={() => { setCloseAsk(false); void bridge?.closeAnswer?.('cancel'); }}>取消</button>
              <button
                className="btn"
                onClick={() => {
                  setCloseAsk(false);
                  if (rememberClose) void updateSetting({ closeAction: 'tray' });
                  void bridge?.closeAnswer?.('tray');
                }}
              >
                {anyRunning ? '继续后台运行' : '隐藏到托盘'}
              </button>
              <button
                className="btn btn--primary"
                onClick={() => {
                  setCloseAsk(false);
                  if (rememberClose) void updateSetting({ closeAction: 'quit' });
                  void bridge?.closeAnswer?.('quit');
                }}
              >
                {anyRunning ? '中断并退出' : '退出程序'}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {accountModal && activePlatform ? (
        <div className="modal">
          <div className="modal__box">
            <div className="modal__title">账号 · {uiPlatform(activePlatform).name}</div>
            <div className="modal__body">
              <div className="account-list">
                {((states[activePlatform] && states[activePlatform].accounts) || []).length === 0 ? (
                  <div className="dim">还没有保存的账号</div>
                ) : null}
                {((states[activePlatform] && states[activePlatform].accounts) || []).map((a) => {
                  const isActive = states[activePlatform] && states[activePlatform].activeAccount === a.id;
                  return (
                    <button
                      key={a.id}
                      className={'account-item' + (isActive ? ' account-item--on' : '')}
                      onClick={() => void switchToAccount(activePlatform, a.id)}
                    >
                      <span className="account-item__name">{a.label || a.id}</span>
                      <span className="account-item__id">{a.id}</span>
                      {isActive ? <span className="account-item__tag">当前</span> : null}
                    </button>
                  );
                })}
              </div>
              <p className="dim" style={{ marginTop: 10 }}>
                每个账号有独立的浏览器目录，登录态互不影响。添加账号会弹一次浏览器窗口让你登录。
              </p>
            </div>
            <div className="modal__actions">
              <button className="btn" onClick={() => setAccountModal(false)}>关闭</button>
              <button className="btn" onClick={() => { setAccountModal(false); void logout(activePlatform); }}>退出当前账号</button>
              <button className="btn btn--primary" onClick={() => void addAccount(activePlatform)}>+ 添加账号</button>
            </div>
          </div>
        </div>
      ) : null}

      {confirmStart ? (
        <div className="modal">
          <div className="modal__box">
            <div className="modal__title">开始刷课前，请先看一眼</div>
            <div className="modal__body">
              {activePlatform === 'yuketang' ? (
                <>
                  <p>刷课期间，<b>请不要在其它浏览器或手机上打开同一门课的视频页</b>。</p>
                  <p>雨课堂的心跳是按「账号 + 视频」记的，另一个页面同时播放会把进度覆盖掉，表现就是这边上报成功但进度不涨。</p>
                  <p>看课表、成绩、消息不受影响。</p>
                </>
              ) : (
                <>
                  <p>刷课期间，<b>请不要在其它浏览器或手机上打开同一门课的章节页</b>。</p>
                  <p>学习通的章节页是按「账号 + 章节」发凭证的，另一个页面进去后，这边上报可能失效，表现就是视频播完但进度不涨。</p>
                  <p>看课表、成绩、消息不受影响。</p>
                  <p>
                    如果确实需要在别处使用学习通，软件检测到后会暂停刷课，不降速、不判失败。
                    设置 → 学习通里的「用户占用时自动续刷」可以切换：开启时等待并自动重试，关闭时只暂停、等你回来点继续。
                    仍建议刷课期间不要在别处打开课程章节页，避免反复中断。
                  </p>
                </>
              )}
              <p><b>不要开着 VPN 使用</b>，否则视频无法加载或播放中断。</p>
            </div>
            <label className="modal__check">
              <input type="checkbox" onChange={(e) => { if (e.target.checked) void updateSetting({ conflictWarning: false }); }} />
              以后不再提醒（可在设置里打开）
            </label>
            <div className="modal__actions">
              <button className="btn" onClick={() => setConfirmStart(false)}>取消</button>
              <button className="btn btn--primary" onClick={() => void doStart()}>知道了，开始</button>
            </div>
          </div>
        </div>
      ) : null}

      {zoom ? (
        <div className="modal" onClick={() => setZoom(null)}>
          <img className="zoom-img" src={zoom} alt="" />
        </div>
      ) : null}

      {toast ? <div className={'toast toast--' + toast.kind}>{toast.text}</div> : null}

      {/* 内核日志浮层去掉了：挡视野，真要排查走「设置 → 导出诊断」 */}
    </div>
  );
}
