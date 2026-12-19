import fs from 'node:fs';
import path from 'node:path';
import type { PlatformId } from '@cp/shared';
import { RUNTIME, ensureDirs } from './paths';

export const TASK_SKIP_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const FILE = path.join(RUNTIME, 'task-skip-cache.json');

export interface TaskSkipPoint { key: string; title: string; }
export interface TaskSkipEntry {
  platform: PlatformId;
  account: string;
  courseId: string;
  key: string;
  title: string;
  savedAt: number;
}

interface CacheFile { version: number; entries: TaskSkipEntry[]; }
const entryId = (e: Pick<TaskSkipEntry, 'platform' | 'account' | 'courseId' | 'key'>) => e.platform + '|' + e.account + '|' + e.courseId + '|' + e.key;

function loadEntries(now = Date.now()): TaskSkipEntry[] {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8')) as CacheFile;
    const list = Array.isArray(raw.entries) ? raw.entries : [];
    return list.filter(e => e && typeof e.key === 'string' && now - Number(e.savedAt || 0) < TASK_SKIP_CACHE_TTL_MS);
  } catch { return []; }
}

function saveEntries(entries: TaskSkipEntry[]): void {
  try {
    ensureDirs();
    const text = JSON.stringify({ version: 1, entries }, null, 2);
    const tmp = FILE + '.tmp';
    fs.writeFileSync(tmp, text, 'utf8');
    try { fs.renameSync(tmp, FILE); } catch {
      fs.writeFileSync(FILE, text, 'utf8');
      try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    }
  } catch { /* 缓存写失败不影响刷课 */ }
}

/** 目前缓存只按平台 + 当前账号 + 课程保存；过期条目不会被读出。 */
export function getCachedSkippedKeys(platform: PlatformId, account: string, courseId: string, now = Date.now()): Set<string> {
  const keys = new Set<string>();
  for (const e of loadEntries(now)) {
    if (e.platform === platform && e.account === account && e.courseId === courseId) keys.add(e.key);
  }
  return keys;
}

/** 只在首次记录时写 savedAt，后续重复发现不会延长七天有效期。 */
export function recordCachedSkippedPoints(
  platform: PlatformId, account: string, courseId: string, points: TaskSkipPoint[], now = Date.now(),
): number {
  if (!points.length) return 0;
  const entries = loadEntries(now);
  const map = new Map(entries.map(e => [entryId(e), e]));
  let added = 0;
  for (const p of points) {
    if (!p.key) continue;
    const id = entryId({ platform, account, courseId, key: p.key });
    if (map.has(id)) continue;
    map.set(id, { platform, account, courseId, key: p.key, title: p.title || p.key, savedAt: now });
    added++;
  }
  if (added > 0) saveEntries([...map.values()]);
  return added;
}
