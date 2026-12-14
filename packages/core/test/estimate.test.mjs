import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const {
  DEFAULT_ESTIMATE_RATE, selectedEstimateRate, planItemSec, planTotalSec,
  estimateRateKey, liveRemainingSec,
} = require('../dist/estimate.js');

test('estimate follows the selected speed instead of a fixed 4x', () => {
  const item = { remainingSec: 0, videoSec: 600, videoCap: 16, fixedSec: 18 };
  assert.equal(planItemSec(item, 1), 618);
  assert.equal(planItemSec(item, 2), 318);
  assert.equal(planItemSec(item, 8), 93);
  assert.equal(planItemSec(item, 'auto'), 56);
  assert.equal(planItemSec({ ...item, videoCap: 2 }, 8), 318, 'course cap 2x limits an 8x selection');
  assert.equal(planItemSec({ remainingSec: 123 }, 1), 123, 'Yuketang fallback is not scaled by rate');
});

test('multi-course totals use the selected speed for every course', () => {
  const a = { remainingSec: 0, videoSec: 600, videoCap: 16, fixedSec: 18 };
  const b = { remainingSec: 0, videoSec: 300, videoCap: 2, fixedSec: 25 };
  assert.equal(planTotalSec([a, b], 1), 618 + 325);
  assert.equal(planTotalSec([a, b], 8), 93 + 175);
});

test('rate cache keys separate automatic and numeric selections', () => {
  assert.equal(selectedEstimateRate('auto'), DEFAULT_ESTIMATE_RATE);
  assert.equal(selectedEstimateRate(1), 1);
  assert.equal(estimateRateKey('auto'), 'auto');
  assert.equal(estimateRateKey(1), '1');
});

test('live countdown only consumes the current node estimate', () => {
  assert.equal(liveRemainingSec(600, 318, 60), 540);
  assert.equal(liveRemainingSec(600, 318, 400), 282);
  assert.equal(liveRemainingSec(10, 400, 400), 0);
  assert.equal(liveRemainingSec(600, 0, 400), 600);
});
