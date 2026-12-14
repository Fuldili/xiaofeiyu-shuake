const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { _test } = require('../main/update-main.cjs');

test('update URL allowlist accepts GitHub and rejects HTTP/other hosts', () => {
  assert.equal(_test.isAllowedUpdateUrl('https://github.com/Fuldili/xiaofeiyu-shuake/releases/download/v1/a.exe'), true);
  assert.equal(_test.isAllowedUpdateUrl('https://objects.githubusercontent.com/x'), true);
  assert.equal(_test.isAllowedUpdateUrl('http://github.com/x'), false);
  assert.equal(_test.isAllowedUpdateUrl('https://evil.example/x.exe'), false);
  assert.equal(_test.isAllowedUpdateUrl('javascript:alert(1)'), false);
});

test('hasMzHeader detects PE files only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-mz-'));
  const good = path.join(dir, 'good.exe'); const bad = path.join(dir, 'bad.exe');
  fs.writeFileSync(good, Buffer.from([0x4d, 0x5a, 0x90, 0x00]));
  fs.writeFileSync(bad, 'hello');
  assert.equal(_test.hasMzHeader(good), true);
  assert.equal(_test.hasMzHeader(bad), false);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('findLargestExe picks the biggest PE and ignores uninstallers', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cp-test-find-'));
  fs.mkdirSync(path.join(dir, 'nested'));
  fs.writeFileSync(path.join(dir, 'small.exe'), Buffer.alloc(10, 1));
  fs.writeFileSync(path.join(dir, 'nested', 'big.exe'), Buffer.alloc(100, 1));
  fs.writeFileSync(path.join(dir, 'uninstall.exe'), Buffer.alloc(200, 1));
  fs.writeFileSync(path.join(dir, 'readme.txt'), Buffer.alloc(300, 1));
  const hit = _test.findLargestExe(dir);
  assert.equal(path.basename(hit.path), 'big.exe');
  assert.equal(hit.size, 100);
  fs.rmSync(dir, { recursive: true, force: true });
});
