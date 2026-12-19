import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfy-skip-cache-'));
process.env.CP_DATA_DIR = dataDir;
const { recordCachedSkippedPoints, getCachedSkippedKeys, TASK_SKIP_CACHE_TTL_MS } = require('../dist/taskSkipCache.js');
const DAY = 24 * 60 * 60 * 1000;

test('task-point skip cache is scoped and expires after 7 days', () => {
  const t0 = 1_800_000_000_000;
  assert.equal(recordCachedSkippedPoints('chaoxing', 'acc1', 'c1', [{ key: 'k1', title: '视频章节' }, { key: 'k2', title: '文档章节' }], t0), 2);
  assert.deepEqual([...getCachedSkippedKeys('chaoxing', 'acc1', 'c1', t0 + 6 * DAY)].sort(), ['k1', 'k2']);
  assert.deepEqual([...getCachedSkippedKeys('chaoxing', 'acc1', 'c1', t0 + TASK_SKIP_CACHE_TTL_MS)].sort(), []);
  assert.deepEqual([...getCachedSkippedKeys('chaoxing', 'acc2', 'c1', t0 + DAY)].sort(), []);
  assert.deepEqual([...getCachedSkippedKeys('chaoxing', 'acc1', 'c2', t0 + DAY)].sort(), []);
  const file = path.join(dataDir, 'runtime', 'task-skip-cache.json');
  assert.equal(fs.existsSync(file), true);
});

test('re-discovering a cached point does not extend its original 7-day life', () => {
  const t0 = 1_900_000_000_000;
  recordCachedSkippedPoints('chaoxing', 'acc1', 'c3', [{ key: 'k3', title: '题目未做' }], t0);
  recordCachedSkippedPoints('chaoxing', 'acc1', 'c3', [{ key: 'k3', title: '题目未做' }], t0 + 3 * DAY);
  assert.deepEqual([...getCachedSkippedKeys('chaoxing', 'acc1', 'c3', t0 + 8 * DAY)], []);
});
