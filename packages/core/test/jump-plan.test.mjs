import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { resolvePlanStart, nextRemoteYieldDelayMs } = require('../dist/planStart.js');

const list = [
  { courseId: 'cx1', plan: [{ key: 'a1', title: 'A1' }, { key: 'a2', title: 'A2' }, { key: 'a3', title: 'A3' }] },
  { courseId: 'cx2', plan: [{ key: 'c2a', title: 'C2A' }, { key: 'c2b', title: 'C2B' }] },
];

test('plan start without jump runs all courses and self-checks everything', () => {
  const r = resolvePlanStart(list);
  assert.equal(r.startCourseIndex, 0);
  assert.equal(r.startNodeIndex, 0);
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.allowedByCourse, [null, null]);
});

test('manual jump skips prefix and limits self-check to target suffix', () => {
  const r = resolvePlanStart(list, { courseId: 'cx2', key: 'c2b' });
  assert.equal(r.startCourseIndex, 1);
  assert.equal(r.startNodeIndex, 1);
  assert.deepEqual(r.skipped.map(x => x.key), ['a1', 'a2', 'a3', 'c2a']);
  assert.deepEqual([...r.allowedByCourse[0]], []);
  assert.deepEqual([...r.allowedByCourse[1]], ['c2b']);
  const inFirst = resolvePlanStart(list, { courseId: 'cx1', key: 'a2' });
  assert.deepEqual(inFirst.skipped.map(x => x.key), ['a1']);
  assert.deepEqual([...inFirst.allowedByCourse[0]], ['a2', 'a3']);
  assert.equal(inFirst.allowedByCourse[1], null);
});

test('manual jump rejects completed or missing targets', () => {
  assert.throws(() => resolvePlanStart(list, { courseId: 'nope', key: 'a1' }), e => e.code === 'NOT_FOUND');
  assert.throws(() => resolvePlanStart(list, { courseId: 'cx1', key: 'missing' }), e => e.code === 'NOT_FOUND');
});

test('remote yield backoff starts at 15 minutes, doubles, and stops after 3 attempts', () => {
  const first = 15 * 60 * 1000;
  assert.equal(nextRemoteYieldDelayMs(1, first, 3), first);
  assert.equal(nextRemoteYieldDelayMs(2, first, 3), first * 2);
  assert.equal(nextRemoteYieldDelayMs(3, first, 3), first * 4);
  assert.equal(nextRemoteYieldDelayMs(4, first, 3), null);
});
