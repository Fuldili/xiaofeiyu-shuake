import { CoreError } from './errors';

export interface PlanStartCourse {
  courseId: string;
  plan: Array<{ key: string; title: string }>;
}

export interface PlanStartSkip {
  courseId: string;
  key: string;
  title: string;
}

export interface PlanStartResolution {
  startCourseIndex: number;
  startNodeIndex: number;
  skipped: PlanStartSkip[];
  /** 每门课参与收尾自检的 key：Set=只允许这些，null=全部允许；跳转时前缀课程为空 Set */
  allowedByCourse: Array<Set<string> | null>;
}

/** 自动让路后的等待时间：15 分钟起步，每次翻倍，超过次数后返回 null（停止自动尝试）。 */
export function nextRemoteYieldDelayMs(kicks: number, firstMs: number, maxTries: number): number | null {
  const n = Math.max(1, Math.floor(kicks));
  if (n > maxTries) return null;
  return firstMs * Math.pow(2, n - 1);
}

/** 把要执行的课程/知识点计划按 startAt 切成「前缀跳过 + 从目标开始执行」。 */
export function resolvePlanStart<T extends PlanStartCourse>(
  list: T[],
  startAt?: { courseId: string; key: string },
): PlanStartResolution {
  let startCourseIndex = 0;
  let startNodeIndex = 0;
  if (startAt) {
    const ci = list.findIndex(sc => sc.courseId === startAt.courseId);
    if (ci < 0) throw new CoreError('NOT_FOUND', '要跳转的课程已经没有待完成知识点');
    const ni = list[ci].plan.findIndex(p => p.key === startAt.key);
    if (ni < 0) throw new CoreError('NOT_FOUND', '要跳转的知识点已完成或不在待刷列表中');
    startCourseIndex = ci;
    startNodeIndex = ni;
  }
  const skipped: PlanStartSkip[] = [];
  for (let ci = 0; ci <= startCourseIndex; ci++) {
    const end = ci < startCourseIndex ? list[ci].plan.length : startNodeIndex;
    for (let i = 0; i < end; i++) skipped.push({ courseId: list[ci].courseId, key: list[ci].plan[i].key, title: list[ci].plan[i].title });
  }
  const allowedByCourse = list.map((sc, ci) => {
    if (!startAt) return null;
    if (ci < startCourseIndex) return new Set<string>();
    if (ci === startCourseIndex) return new Set(sc.plan.slice(startNodeIndex).map(p => p.key));
    return null;
  });
  return { startCourseIndex, startNodeIndex, skipped, allowedByCourse };
}
