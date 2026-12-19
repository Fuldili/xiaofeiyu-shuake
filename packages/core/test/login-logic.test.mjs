import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { hasChaoxingAuthCookie } = require('../dist/adapters/chaoxing/index.js');
const { isYuketangAuthProbe } = require('../dist/adapters/yuketang/index.js');

test('chaoxing login only accepts real non-empty auth cookies', () => {
  assert.equal(hasChaoxingAuthCookie([]), false);
  assert.equal(hasChaoxingAuthCookie([{ name: 'fid', value: 'x' }, { name: 'SESSID', value: '' }]), false);
  assert.equal(hasChaoxingAuthCookie([{ name: '_uid', value: '123' }]), true);
  assert.equal(hasChaoxingAuthCookie([{ name: 'SESSID', value: 'abc' }]), true);
  assert.equal(hasChaoxingAuthCookie([{ name: 'UID', value: 'u' }]), true);
});

test('yuketang login probe rejects login URL/HTML and accepts API errcode 0', () => {
  assert.equal(isYuketangAuthProbe({ status: 401, data: { errcode: 401002, errmsg: 'Cookie has no sessionid' } }), false);
  assert.equal(isYuketangAuthProbe({ status: 200, data: { errcode: 401002 } }), false);
  assert.equal(isYuketangAuthProbe({ status: 200, data: null }), false);
  assert.equal(isYuketangAuthProbe({ status: 403, data: { errcode: 0 } }), false);
  assert.equal(isYuketangAuthProbe({ status: 200, data: { errcode: 0, data: [] } }), true);
  assert.equal(isYuketangAuthProbe({ status: 200, data: { data: [{ classroomId: '1' }] } }), true);
});
