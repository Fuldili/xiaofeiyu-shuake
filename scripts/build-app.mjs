#!/usr/bin/env node
/**
 * 把 monorepo 拼成一个可以直接给 electron-builder 的目录：release/app/
 *
 *   release/app/
 *   ├─ package.json
 *   ├─ main/            Electron 主进程 + preload
 *   ├─ renderer/dist/   界面（vite 产物）
 *   ├─ core/server.js   内核（esbuild 打成单文件）
 *   └─ node_modules/playwright-core/
 *
 * core 为什么用 esbuild 打成一个文件：
 *   electron-builder 只打包 package.json 里声明过的依赖，且会把子目录下的
 *   node_modules 当多余文件剔掉。core 依赖的 @cp/shared 因此总是丢，
 *   装到别人机器上就是 MODULE_NOT_FOUND。内联进单文件最省事，
 *   只有 playwright-core 留在外面当 external。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const APP = path.join(ROOT, 'release', 'app');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version || '0.1.0';

function must(p, label) {
  if (!fs.existsSync(p)) {
    console.error('缺少 ' + label + ': ' + p + '\n先跑 pnpm build');
    process.exit(1);
  }
  return p;
}

function cpDir(src, dst) {
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  // dereference：pnpm 的 node_modules 全是符号链接，Windows 上不 dereference 会 EPERM
  fs.cpSync(src, dst, { recursive: true, dereference: true, force: true });
}

fs.rmSync(APP, { recursive: true, force: true });
fs.mkdirSync(APP, { recursive: true });

// 1. 主进程
cpDir(must(path.join(ROOT, 'packages/desktop/main'), 'desktop/main'), path.join(APP, 'main'));

// 2. 界面
cpDir(must(path.join(ROOT, 'packages/desktop/renderer/dist'), 'renderer/dist'), path.join(APP, 'renderer/dist'));

// 3. 内核（单文件）
const startedAt = Date.now();
await build({
  entryPoints: [must(path.join(ROOT, 'packages/core/src/server.ts'), 'core/server.ts')],
  outfile: path.join(APP, 'core/server.js'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  external: ['playwright-core'],
  legalComments: 'none',
  // 默认 ascii 会把中文转成 \uXXXX，验证产物时 grep 不到，改成原样输出
  charset: 'utf8',
  logLevel: 'warning',
});
console.log('  core bundled in ' + (Date.now() - startedAt) + 'ms');

// 4. playwright-core（纯 JS，没有原生依赖）
cpDir(must(path.join(ROOT, 'packages/core/node_modules/playwright-core'), 'playwright-core'),
  path.join(APP, 'node_modules/playwright-core'));

// 5. app 的 package.json
fs.writeFileSync(path.join(APP, 'package.json'), JSON.stringify({
  name: 'xiaofeiyu',
  productName: 'XiaoFeiYu',
  version: VERSION,
  description: 'XiaoFeiYu — 小肥鱼刷课（学习通）',
  main: 'main/main.cjs',
  author: { name: 'XiaoFeiYu', email: 'noreply@example.com' },
  license: 'MIT',
  dependencies: {
    'playwright-core': '1.65.1',
  },
}, null, 2) + '\n', 'utf8');

// 6. 图标（electron-builder 的 buildResources 指向 app/build）
const iconSrc = path.join(ROOT, 'packages/desktop/build');
if (fs.existsSync(iconSrc)) {
  cpDir(iconSrc, path.join(APP, 'build'));
}

// 7. 内置浏览器占位
const vendorBrowser = path.join(ROOT, 'vendor/browser');
fs.mkdirSync(vendorBrowser, { recursive: true });
const readme = path.join(vendorBrowser, 'README.txt');
if (!fs.existsSync(readme)) {
  fs.writeFileSync(readme, [
    '把 Chrome for Testing 解压到这里，目录结构应为：',
    '  vendor/browser/chrome-win64/chrome.exe',
    '打包时会整体复制到 resources/browser，作为系统 Chrome / Edge 都找不到时的兜底。',
    '下载：https://googlechromelabs.github.io/chrome-for-testing/',
    '',
  ].join('\n'), 'utf8');
}

const size = (p) => {
  let total = 0;
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name);
      if (e.isDirectory()) walk(f); else total += fs.statSync(f).size;
    }
  };
  walk(p);
  return total;
};
const mb = (p) => (size(p) / 1024 / 1024).toFixed(1) + ' MB';

console.log('staged → ' + APP);
console.log('  core/server.js  ' + (fs.statSync(path.join(APP, 'core/server.js')).size / 1024).toFixed(0) + ' KB');
console.log('  renderer        ' + mb(path.join(APP, 'renderer')));
console.log('  playwright-core ' + mb(path.join(APP, 'node_modules/playwright-core')));