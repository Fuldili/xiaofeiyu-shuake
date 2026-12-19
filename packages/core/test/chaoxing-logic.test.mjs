import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { startRateFor, nextCourseRate, isAttachmentDone, shouldSkipNodeAsDone, decideNodeOutcome, nextStallRecovery, isRemoteUseUrl, classifyPendingAttachments } = require('../dist/adapters/chaoxing/runner.js');

test('remote-use redirect URLs are recognized without matching normal pages', () => {
  assert.equal(isRemoteUseUrl('https://detect.chaoxing.com/api/monitor_temp?refer=https%3A%2F%2Fi.mooc.chaoxing.com&mes=x&time=1&sign=x'), true);
  assert.equal(isRemoteUseUrl('https://detect.chaoxing.com/api/monitortemp?refer=x'), true);
  assert.equal(isRemoteUseUrl('https://i.mooc.chaoxing.com/space/index?t=1797608482029'), true);
  assert.equal(isRemoteUseUrl('https://mooc1.chaoxing.com/mycourse/studentstudy?chapterId=1'), false);
  assert.equal(isRemoteUseUrl('https://passport2.chaoxing.com/login'), false);
});

test('unfinished quiz/work nodes are separated from unfinished video nodes', () => {
  assert.deepEqual(classifyPendingAttachments([{ type: 'work', isPassed: false }]), { videoPending: false, workPending: true, otherPending: false, hasNonWorkContent: false });
  assert.deepEqual(classifyPendingAttachments([{ type: 'video', isPassed: true, attDuration: 60, playTime: 60000 }, { type: 'work', isPassed: false }]), { videoPending: false, workPending: true, otherPending: false, hasNonWorkContent: true });
  assert.deepEqual(classifyPendingAttachments([{ type: 'video', isPassed: false, attDuration: 60, playTime: 1000 }, { type: 'work', isPassed: false }]), { videoPending: true, workPending: true, otherPending: false, hasNonWorkContent: true });
  assert.deepEqual(classifyPendingAttachments([{ type: 'video', isPassed: true, attDuration: 60, playTime: 60000 }]), { videoPending: false, workPending: false, otherPending: false, hasNonWorkContent: true });
  assert.deepEqual(classifyPendingAttachments([{ type: 'document', isPassed: false }, { type: 'work', isPassed: false }]), { videoPending: false, workPending: true, otherPending: true, hasNonWorkContent: true });
});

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

test('high-rate stall recovery pauses, nudges, then gives up before slowing down', () => {
  assert.equal(nextStallRecovery(16, 5999, 0), 'none');
  assert.equal(nextStallRecovery(16, 6000, 0), 'hold');
  assert.equal(nextStallRecovery(16, 11999, 1), 'none');
  assert.equal(nextStallRecovery(16, 12000, 1), 'nudge');
  assert.equal(nextStallRecovery(16, 18000, 2), 'stop');
  assert.equal(nextStallRecovery(8, 6000, 0), 'hold');
  assert.equal(nextStallRecovery(4, 10000, 0), 'hold');
  assert.equal(nextStallRecovery(4, 20000, 1), 'nudge');
  assert.equal(nextStallRecovery(2, 999999, 0), 'none');
});
