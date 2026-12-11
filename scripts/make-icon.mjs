#!/usr/bin/env node
/**
 * 从 GIF 生成应用图标：
 *   packages/desktop/build/icon.ico  (16/32/48 用 BMP，256 用 PNG)
 *   packages/desktop/build/icon.png  (256×256)
 *   packages/desktop/build/frame-N.png （预览用，方便挑帧）
 *
 * 用法：node scripts/make-icon.mjs <源 gif> [帧号]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../packages/core/node_modules/playwright-core/index.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'packages/desktop/build');
const SRC = process.argv[2];
const FORCE_FRAME = process.argv[3] ? Number(process.argv[3]) : null;

if (!SRC || !fs.existsSync(SRC)) {
  console.error('用法: node scripts/make-icon.mjs <源 gif> [帧号]');
  process.exit(1);
}

fs.mkdirSync(OUT_DIR, { recursive: true });

const { locateBrowser } = await import('../packages/core/dist/browser/locate.js');
const browserInfo = locateBrowser();
if (!browserInfo) { console.error('没找到浏览器'); process.exit(1); }

const browser = await chromium.launch({ executablePath: browserInfo.path, headless: true });
const page = await browser.newPage();
// ImageDecoder（WebCodecs）只在 secure context 下可用：用 route 兜一个 127.0.0.1 页面
await page.route('**/*', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));
await page.goto('http://127.0.0.1/');

const b64 = fs.readFileSync(SRC).toString('base64');
const result = await page.evaluate(async ({ b64, forceFrame }) => {
  const bytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0));
  const dec = new ImageDecoder({ data: bytes, type: 'image/gif' });
  await dec.tracks.ready;
  const track = dec.tracks.selectedTrack;
  const total = track.frameCount;

  const render = async (index, size) => {
    const { image } = await dec.decode({ frameIndex: index });
    const canvas = new OffscreenCanvas(size, size);
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, size, size);
    // 等比缩放居中（正方形画布，GIF 本身 500×500）
    const scale = Math.min(size / image.displayWidth, size / image.displayHeight);
    const w = image.displayWidth * scale;
    const h = image.displayHeight * scale;
    ctx.drawImage(image, (size - w) / 2, (size - h) / 2, w, h);
    image.close();
    const blob = await canvas.convertToBlob({ type: 'image/png' });
    const buf = new Uint8Array(await blob.arrayBuffer());
    const rgba = ctx.getImageData(0, 0, size, size).data;
    let alphaSum = 0, colorVar = 0;
    for (let i = 0; i < rgba.length; i += 4) {
      alphaSum += rgba[i + 3];
      colorVar += Math.abs(rgba[i] - 128) + Math.abs(rgba[i + 1] - 128) + Math.abs(rgba[i + 2] - 128);
    }
    const pixels = size * size;
    return {
      png: Array.from(buf),
      rgba: Array.from(rgba),
      stats: { alpha: alphaSum / pixels / 255, variance: colorVar / pixels / 3 },
    };
  };

  const probe = async (index) => {
    const r = await render(index, 64);
    return r.stats;
  };

  const candidates = forceFrame != null ? [forceFrame] : [0, 16, 33, 50].filter(i => i < total);
  const probes = [];
  for (const i of candidates) probes.push({ index: i, ...(await probe(i)) });

  const good = probes.find(p => p.alpha > 0.05 && p.variance > 8) || probes[0];

  const previews = {};
  for (const p of probes) previews[p.index] = Array.from((await render(p.index, 256)).png);

  const sizes = {};
  for (const s of [16, 32, 48, 256]) sizes[s] = await render(good.index, s);

  return { total, probes, chosen: good.index, sizes, previews };
}, { b64, forceFrame: FORCE_FRAME });

await browser.close();

console.log('总帧数:', result.total);
for (const p of result.probes) {
  console.log('  帧 ' + String(p.index).padStart(2) + '  alpha=' + p.alpha.toFixed(3) + '  variance=' + p.variance.toFixed(1));
}
console.log('选用帧:', result.chosen);

// 预览：把候选帧都存下来，方便人眼挑
for (const key of Object.keys(result.previews || {})) {
  fs.writeFileSync(path.join(OUT_DIR, 'frame-' + key + '.png'), Buffer.from(result.previews[key]));
}
fs.writeFileSync(path.join(OUT_DIR, 'icon.png'), Buffer.from(result.sizes[256].png));

/* ---------- 组装 ICO ---------- */
function dibFor(rgba, size) {
  const xor = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y; // ICO 的 DIB 是自下而上
    for (let x = 0; x < size; x++) {
      const si = (srcRow * size + x) * 4;
      const di = (y * size + x) * 4;
      xor[di] = rgba[si + 2];     // B
      xor[di + 1] = rgba[si + 1]; // G
      xor[di + 2] = rgba[si];     // R
      xor[di + 3] = rgba[si + 3]; // A
    }
  }
  const maskRowBytes = Math.ceil(size / 8 / 4) * 4;
  const mask = Buffer.alloc(maskRowBytes * size);
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(xor.length + mask.length, 20);
  return Buffer.concat([header, xor, mask]);
}

const entries = [];
for (const size of [16, 32, 48]) {
  const png = Buffer.from(result.sizes[size].png);
  const rgba = result.sizes[size].rgba;
  entries.push({ size, data: dibFor(rgba, size) });
  void png;
}
entries.push({ size: 256, data: Buffer.from(result.sizes[256].png) });

const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2);
header.writeUInt16LE(entries.length, 4);

let offset = 6 + entries.length * 16;
const dirEntries = [];
const blobs = [];
for (const e of entries) {
  const d = Buffer.alloc(16);
  d.writeUInt8(e.size >= 256 ? 0 : e.size, 0);
  d.writeUInt8(e.size >= 256 ? 0 : e.size, 1);
  d.writeUInt8(0, 2);
  d.writeUInt8(0, 3);
  d.writeUInt16LE(1, 4);
  d.writeUInt16LE(32, 6);
  d.writeUInt32LE(e.data.length, 8);
  d.writeUInt32LE(offset, 12);
  offset += e.data.length;
  dirEntries.push(d);
  blobs.push(e.data);
}

fs.writeFileSync(path.join(OUT_DIR, 'icon.ico'), Buffer.concat([header, ...dirEntries, ...blobs]));
console.log('写出:', path.join(OUT_DIR, 'icon.ico'), fs.statSync(path.join(OUT_DIR, 'icon.ico')).size, 'bytes');
console.log('写出:', path.join(OUT_DIR, 'icon.png'));