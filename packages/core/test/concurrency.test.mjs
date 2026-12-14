import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { mapLimit } = require('../dist/util/concurrency.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test('mapLimit preserves order and caps concurrency at 4', async () => {
  let active = 0;
  let peak = 0;
  const items = Array.from({ length: 20 }, (_, i) => i);
  const out = await mapLimit(items, 4, async (n) => {
    active++;
    peak = Math.max(peak, active);
    await sleep((n % 4) * 5 + 5);
    active--;
    return n * 2;
  });
  assert.deepEqual(out, items.map(n => n * 2));
  assert.ok(peak <= 4, 'peak ' + peak);
  assert.ok(peak >= 2, 'expected parallel workers, peak ' + peak);
});

test('mapLimit handles empty, singleton and oversized limit', async () => {
  assert.deepEqual(await mapLimit([], 4, async (x) => x), []);
  assert.deepEqual(await mapLimit([7], 4, async (x) => x + 1), [8]);
  assert.deepEqual(await mapLimit([1, 2, 3], 99, async (x) => x * 3), [3, 6, 9]);
});

test('mapLimit rejects when a worker fails', async () => {
  await assert.rejects(() => mapLimit([1, 2, 3], 2, async (n) => {
    if (n === 2) throw new Error('boom');
    return n;
  }), /boom/);
});
