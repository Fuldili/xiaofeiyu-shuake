/**
 * 扫描计划里的时长估算。与平台运行器解耦，方便单测。
 */

export type EstimateRateMode = 'auto' | number;

/** 自动最高倍速（与学习通播放器的上限一致） */
export const DEFAULT_ESTIMATE_RATE = 16;

export interface RateAwarePlanItem {
  /** 旧字段：没有原始时长信息时（雨课堂）直接使用 */
  remainingSec: number;
  /** 学习通：1x 下还没看的视频总秒数 */
  videoSec?: number;
  /** 学习通：该知识点允许的最高倍速（rt / 禁拖动时为 2） */
  videoCap?: number;
  /** 文档等固定耗时 */
  fixedSec?: number;
}

/** 用户选择的最高倍速；auto 表示从播放器上限开始尝试 */
export function selectedEstimateRate(rateMode?: EstimateRateMode): number {
  if (typeof rateMode === 'number' && Number.isFinite(rateMode) && rateMode > 0) return rateMode;
  return DEFAULT_ESTIMATE_RATE;
}

/** 某个知识点在所选倍速下的预计秒数；有课程限制时不能超过 hardCap */
export function planItemSec(item: RateAwarePlanItem, rateMode?: EstimateRateMode): number {
  if (item.videoSec === undefined) return item.remainingSec;
  const cap = typeof item.videoCap === 'number' && item.videoCap > 0 ? item.videoCap : DEFAULT_ESTIMATE_RATE;
  const rate = Math.min(selectedEstimateRate(rateMode), cap);
  return Math.round(Math.max(0, item.videoSec) / rate + Math.max(0, item.fixedSec || 0));
}

export function planTotalSec(plan: readonly RateAwarePlanItem[], rateMode?: EstimateRateMode): number {
  return plan.reduce((sum, item) => sum + planItemSec(item, rateMode), 0);
}

/** 预计缓存键：不同倍速不能共用同一个结果 */
export function estimateRateKey(rateMode?: EstimateRateMode): string {
  return typeof rateMode === 'number' && Number.isFinite(rateMode) && rateMode > 0 ? String(rateMode) : 'auto';
}

/** 当前知识点实时倒计时：最多扣到 0，不把后面的知识点扣成负数 */
export function liveRemainingSec(baseRemainingSec: number, activeEstimateSec: number, elapsedSec: number): number {
  return Math.max(0, baseRemainingSec - Math.min(Math.max(0, activeEstimateSec), Math.max(0, elapsedSec)));
}
