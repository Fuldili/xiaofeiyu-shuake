import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { startRateFor, nextCourseRate, isAttachmentDone, shouldSkipNodeAsDone, decideNodeOutcome } = require('../dist/adapters/chaoxing/runner.js');

test('course speed starts from configured max and stays per-course', () => {
  assert.equal(startRateFor({ rateMode: 'auto' }), 16);
  assert.equal(startRateFor({ rateMode: 8 }), 8);
  assert.equal(startRateFor({ rateMode: 0.75 }), 0.75);
  assert.equal(startRateFor({ rateMode: 'auto', rate: 4 }), 4);
  assert.equal(nextCourseRate(16), 2);
  assert.equal(nextCourseRate(4), 2);
  assert.equal(nextCourseRate(2), 1);
  assert.equal(startRateFor({ rateMode: 'auto' }), 16, 'next course starts from max again');
});

test('attachment done requires isPassed and 98% playback', () => {
  assert.equal(isAttachmentDone({ isPassed: true, attDuration: 100, playTime: 98000 }), true);
  assert.equal(isAttachmentDone({ isPassed: true, attDuration: 100, playTime: 97000 }), false);
  assert.equal(isAttachmentDone({ isPassed: false, attDuration: 100, playTime: 999999 }), false);
  assert.equal(isAttachmentDone({ isPassed: true, attDuration: 0, playTime: 0 }), false);
});

test('completed chapter is skipped only when all videos pass and only work is left', () => {
  const done = { type: 'video', isPassed: true, attDuration: 60, playTime: 60000, faceCount: 0 };
  assert.equal(shouldSkipNodeAsDone([done, { ...done, attDuration: 30, playTime: 30000 }, { type: 'work', faceCount: 0 }]), true);
  assert.equal(shouldSkipNodeAsDone([done, { ...done, isPassed: false }]), false);
  assert.equal(shouldSkipNodeAsDone([done, { type: 'doc', faceCount: 0 }]), false);
  assert.equal(shouldSkipNodeAsDone([{ type: 'work', faceCount: 0 }]), false);
});

test('node outcome handles work-only, docs-only, incomplete and uncredited videos', () => {
  assert.deepEqual(decideNodeOutcome({ videos: 0, videosOk: 0, docs: 0, work: true, cardsUncredited: false }), { ok: false, reason: 'work-only' });
  assert.deepEqual(decideNodeOutcome({ videos: 0, videosOk: 0, docs: 2, work: false, cardsUncredited: false }), { ok: true });
  assert.deepEqual(decideNodeOutcome({ videos: 2, videosOk: 1, docs: 0, work: false, cardsUncredited: false }), { ok: false, reason: 'video-incomplete' });
  assert.deepEqual(decideNodeOutcome({ videos: 2, videosOk: 2, docs: 0, work: false, cardsUncredited: true }), { ok: false, reason: 'not-credited' });
  assert.deepEqual(decideNodeOutcome({ videos: 2, videosOk: 2, docs: 1, work: true, cardsUncredited: false }), { ok: true });
});
