import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { enqueueOp, bumpEpoch, epochOf, opKey, queueIdle } = require('../dist/platformOps.js');
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

test('same platform queue is serial, different platforms run in parallel', async () => {
  const events = [];
  const a = enqueueOp('chaoxing::default', async () => { events.push('a1-start'); await sleep(60); events.push('a1-end'); });
  const b = enqueueOp('chaoxing::default', async () => { events.push('a2-start'); await sleep(20); events.push('a2-end'); });
  const c = enqueueOp('yuketang::default', async () => { events.push('b-start'); await sleep(20); events.push('b-end'); });
  await Promise.all([a, b, c]);
  assert.ok(events.indexOf('b-start') < events.indexOf('a1-end'), 'different platforms should overlap');
  assert.ok(events.indexOf('a2-start') > events.indexOf('a1-end'), 'same platform should be serial');
});

test('epoch bump marks background work as stale', () => {
  const k = opKey('yuketang', 'acc');
  const before = epochOf(k);
  bumpEpoch(k);
  assert.notEqual(epochOf(k), before);
});

test('queueIdle resolves after queued work', async () => {
  let done = false;
  const k = opKey('test', 'queue');
  enqueueOp(k, async () => { await sleep(40); done = true; });
  await queueIdle(k);
  assert.equal(done, true);
});
