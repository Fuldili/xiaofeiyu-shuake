/**
 * 跨进程共享的类型与协议。
 * 这个包必须保持零运行时依赖：Electron 主进程（CJS）、core（CJS）、渲染进程（Vite）都直接引用它。
 */

export type PlatformId = 'yuketang' | 'chaoxing';

export interface PlatformMeta {
  id: PlatformId;
  name: string;
  short: string;
  homeUrl: string;
  loginUrl: string;
  accent: string;
}

export const PLATFORMS: PlatformMeta[] = [
  {
    id: 'yuketang', name: '雨课堂', short: '雨',
    homeUrl: 'https://www.yuketang.cn/v2/web/index',
    loginUrl: 'https://www.yuketang.cn/web?next=/v2/web/index&type=3',
    accent: '#4c8dff',
  },
  {
    id: 'chaoxing', name: '学习通', short: '超',
    homeUrl: 'https://i.chaoxing.com',
    loginUrl: 'https://passport2.chaoxing.com/login',
    accent: '#2fbf71',
  },
];

export function platformMeta(id: PlatformId): PlatformMeta {
  const hit = PLATFORMS.find(p => p.id === id);
  if (!hit) throw new Error('unknown platform: ' + id);
  return hit;
}

/* ---------------- 课表 ---------------- */

export interface CourseProgress {
  done: number;
  total: number;
  pct: number;
}

/** 课程级限制，来自平台下发的课程配置（学习通 cards 的 rt / playingCapture / randomFaceCaptureTimeList） */
export type CourseFlag =
  | 'rate-2x'        // 该课程锁 2x
  | 'face-capture'   // 开启随机人脸抓拍，节点需要人工确认
  | 'drag-allowed'
  | 'ended';         // 课程已结束

export interface CourseRef {
  platform: PlatformId;
  /** 平台内稳定唯一键 */
  id: string;
  name: string;
  teacher?: string;
  /** 开课时间（ISO 日期），有的话用来排「最新开课优先」 */
  startedAt?: string;
  progress?: CourseProgress;
  flags: CourseFlag[];
  /** 引擎原样使用的定位参数：courseid / clazzid / cpi / classroomId ... */
  ref: Record<string, string>;
}

/** 选课列表搜索：按空白分词，所有词都要在课程名/教师/课程 id 里出现（不区分大小写）。 */
export function filterCourses(courses: CourseRef[], query: string): CourseRef[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return courses;
  return courses.filter(c => {
    const hay = [c.name, c.teacher || '', c.id].join('\n').toLowerCase();
    return tokens.every(t => hay.includes(t));
  });
}

export interface Catalog {
  platform: PlatformId;
  account: string;
  fetchedAt: string;
  courses: CourseRef[];
}

/** 课表缓存 + 登录态摘要，供 UI 首屏直接渲染 */
export interface AccountInfo {
  id: string;
  label?: string;
}

export interface PlatformState {
  platform: PlatformId;
  loggedIn: boolean;
  account?: string;
  /** 已保存的账号（多账号） */
  accounts?: AccountInfo[];
  activeAccount?: string;
  /** 浏览器进程是否开着（和登录态无关） */
  running?: boolean;
  catalog?: Catalog;
  catalogAt?: string;
  error?: string;
}

/* ---------------- 任务 ---------------- */

export type TaskState =
  | 'queued' | 'preparing' | 'running' | 'paused' | 'suspended'
  | 'verifying' | 'done' | 'partial' | 'failed' | 'aborted';

export type NodeState =
  | 'pending' | 'locate' | 'playing' | 'reading'
  | 'awaiting-human' | 'done' | 'skipped' | 'failed';

export interface NodeProgress {
  knowledgeId: string;
  title: string;
  state: NodeState;
  /** 0..1 */
  ratio: number;
  detail?: string;
}

export interface TaskProgress {
  taskId: string;
  platform: PlatformId;
  courseId: string;
  courseName: string;
  state: TaskState;
  /** 已用毫秒 */
  elapsedMs: number;
  /** 预估剩余毫秒，null 表示还没有可靠估计 */
  etaMs: number | null;
  currentNode?: NodeProgress;
  nodesTotal: number;
  nodesDone: number;
  nodesSkipped: number;
  nodesFailed: number;
  message?: string;
}

/* ---------------- 进程信息 ---------------- */

export interface AppInfo {
  version: string;
  node: string;
  dataDir: string;
  platforms: PlatformId[];
}

/** 更新检查结果：只带版本信息和资产列表，下载/安装由桌面主进程执行。 */
export interface UpdateAsset {
  name: string;
  size: number;
  url: string;
  /** GitHub 返回的摘要，例如 sha256:... */
  digest?: string;
}

export interface UpdateInfo {
  current: string;
  latest: string;
  hasUpdate: boolean;
  url: string;
  notes: string;
  assets: UpdateAsset[];
  asset?: UpdateAsset | null;
}

/* ---------------- RPC 协议 ---------------- */

export interface RpcRequest {
  id: number;
  method: string;
  params?: any;
}

export type RpcResponse =
  | { id: number; ok: true; result: any }
  | { id: number; ok: false; error: string; code?: string };

export type RpcEvent = { type: 'event'; event: string; data: any };

export type CoreMessage = RpcResponse | RpcEvent;

export type ErrorCode =
  | 'NEED_LOGIN'
  | 'CAPTCHA'
  | 'NO_BROWSER'
  | 'BUSY'
  | 'NOT_FOUND'
  | 'NOT_IMPLEMENTED'
  | 'PLATFORM'
  | 'LOGIN_CANCELLED'
  | 'REMOTE_USE'
  | 'TIMEOUT'
  | 'INTERNAL';

/** 事件名常量，避免两边拼错 */
export const EV = {
  log: 'log',
  browserState: 'browser.state',
  catalogUpdated: 'catalog.updated',
  authDone: 'auth.done',
  taskProgress: 'task.progress',
  taskLog: 'task.log',
  taskState: 'task.state',
  taskPlan: 'task.plan',
  taskNode: 'task.node',
  taskHuman: 'task.human',
} as const;

/** 需要人工介入（验证码 / 网络异常）：界面弹提示，浏览器已切到可见窗口 */
export interface TaskHumanEvent {
  platform: PlatformId;
  reason: string;
}

/** 单个知识点结束（成功/跳过/失败） */
export interface TaskNodeEvent {
  platform: PlatformId;
  key: string;
  title: string;
  ok: boolean;
  reason?: string;
  /** 手动跳转时被越过的知识点：不执行，只标记 */
  skipped?: boolean;
}

/** 开始刷课时发一次：本次要处理的全部知识点（按执行顺序） */
export interface TaskPlanEvent {
  platform: PlatformId;
  courseId: string;
  courseName: string;
  nodes: Array<{ key: string; title: string; courseId: string; courseName: string }>;
}

/** 任务结束报告里引用一个具体知识点 */
export interface TaskNodeRef {
  courseId: string;
  courseName: string;
  key: string;
  title: string;
}

/** 任务控制器状态（M2 的简化模型：暂停 = 中断，继续 = 重开） */
export type RunState = 'idle' | 'running' | 'paused' | 'stopping' | 'done' | 'failed';

export interface TaskVideoProgress {
  /** 当前是该知识点的第几个视频 */
  index: number;
  total: number;
  currentTime: number;
  duration: number;
  rate: number;
}

export interface TaskProgressEvent {
  platform: PlatformId;
  courseId: string;
  courseName: string;
  /** 已处理的知识点数 */
  done: number;
  /** 本次计划处理的知识点数 */
  total: number;
  current: string;
  /** 预计剩余秒数（本次任务所有课程合计；按开始刷课所选倍速估算，并随运行实时更新） */
  remainingSec: number;
  /** 正在播的那个视频的实时进度 */
  video?: TaskVideoProgress;
  /** 当前课程的总体任务点进度（进入新课程时切换） */
  courseDone?: number;
  courseTotal?: number;
  /** 当前课程在本次任务里的知识点进度 */
  coursePlanDone?: number;
  coursePlanTotal?: number;
  /** 当前是第几门课 / 一共几门课（从 0 开始） */
  courseIndex?: number;
  courseCount?: number;
}

export interface TaskLogEvent {
  level: 'info' | 'warn' | 'error';
  msg: string;
  at: number;
}

export interface LogLine {
  at: string;
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  msg: string;
}
