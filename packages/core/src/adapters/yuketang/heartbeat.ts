/**
 * 雨课堂心跳：模板提取 → 批量构造 → 发送。
 * 全部结论来自 yuketang/src/blast.mjs 的实测（材料性能学 108/108）。
 */
import type { Page } from 'playwright-core';

export interface HeartbeatItem {
  [k: string]: any;
}

/** 从请求体里解析出 heart_data */
export function parseHeartbeatBody(body: string | null | undefined): HeartbeatItem[] {
  if (!body) return [];
  try {
    const j = JSON.parse(body);
    return Array.isArray(j.heart_data) ? (j.heart_data as HeartbeatItem[]) : [];
  } catch {
    return [];
  }
}

/**
 * cc / sq / pg / d 都在模板里，必须是当前视频自己的那条。
 * 注意：页面刚加载时先发的是 et="loadstart" 那一条，里面同样带 cc，
 * 只看 et==="heartbeat" 会一直等不到（首次打开的实现就栽在这）。
 */
export function pickTemplate(items: HeartbeatItem[], leafId: string): HeartbeatItem | null {
  let fallback: HeartbeatItem | null = null;
  for (let i = items.length - 1; i >= 0; i--) {
    const it = items[i];
    if (String(it.v) !== String(leafId)) continue;
    if (!it.cc) continue;
    if (String(it.et) === 'heartbeat') return it;
    if (!fallback) fallback = it;
  }
  return fallback;
}

/**
 * 按 blast.mjs 的伪代码构造：cp 从起点线性推到 duration，ts 同步递增，sq 递增。
 * 服务端只累加 Δcp，不校验墙钟。
 */
export function buildHeartbeats(tpl: HeartbeatItem, duration: number, startSec: number, pieces = 40): HeartbeatItem[] {
  const d = Math.round(duration);
  const startCp = Math.max(0, Math.min(d - 1, Math.round(startSec)));
  const n = Math.max(6, pieces);
  const step = Math.max(1, (d - startCp) / n);
  const nowMs = Date.now();
  const t0 = nowMs - d * 1000;

  let sq = Number(tpl.sq) || 1;
  const items: HeartbeatItem[] = [];
  for (let k = 1; k <= n; k++) {
    const cp = Math.min(d, +(startCp + step * k).toFixed(1));
    const it: HeartbeatItem = JSON.parse(JSON.stringify(tpl));
    it.cp = cp;
    it.ts = String(Math.round(t0 + cp * 1000));
    it.sq = ++sq;
    it.et = 'heartbeat';
    it.sp = 1;
    it.d = d;
    items.push(it);
  }
  if (items.length) {
    items[items.length - 1].cp = d;
    items[items.length - 1].ts = String(nowMs);
  }
  return items;
}

export interface SendResult {
  total: number;
  ok: number;
  batches: number;
  lastStatus: number;
}

/** 每 6 条一批 POST，批间隔 600ms；返回非 200 的批次数用于判断登录态 */
export async function sendHeartbeats(
  page: Page,
  items: HeartbeatItem[],
  opts: { batchSize?: number; gapMs?: number; onBatch?: (done: number, total: number, status: number) => void } = {},
): Promise<SendResult> {
  const batchSize = opts.batchSize || 6;
  const gapMs = opts.gapMs ?? 600;
  const total = items.length;
  let ok = 0;
  let batches = 0;
  let lastStatus = 0;

  for (let i = 0; i < items.length; i += batchSize) {
    const chunk = items.slice(i, i + batchSize);
    const status = await page.evaluate(async ({ chunk }) => {
      try {
        const r = await fetch('/video-log/heartbeat/', {
          method: 'POST',
          credentials: 'include',
          headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
          body: JSON.stringify({ heart_data: chunk }),
        });
        return r.status;
      } catch {
        return 0;
      }
    }, { chunk }).catch(() => 0);

    batches++;
    lastStatus = status;
    if (status === 200) ok += chunk.length;
    opts.onBatch?.(Math.min(total, i + chunk.length), total, status);
    if (i + batchSize < items.length) await new Promise(r => setTimeout(r, gapMs));
  }

  return { total, ok, batches, lastStatus };
}
