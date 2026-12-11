import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type { BrowserInfo } from '@cp/shared';
import { info } from '../log';

type Kind = 'chrome' | 'edge' | 'bundled';

interface Candidate {
  path: string;
  kind: Kind;
  source: string;
}

function envCandidate(): Candidate | null {
  const custom = process.env.CP_CHROME_PATH;
  if (!custom) return null;
  const p = path.resolve(custom);
  if (!fs.existsSync(p)) return null;
  return { path: p, kind: /edge/i.test(p) ? 'edge' : 'chrome', source: 'CP_CHROME_PATH' };
}

function registryCandidate(exe: 'chrome.exe' | 'msedge.exe'): Candidate | null {
  if (process.platform !== 'win32') return null;
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\' + exe,
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\App Paths\\' + exe,
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\' + exe,
  ];
  for (const key of keys) {
    try {
      const out = execFileSync('reg', ['query', key, '/ve'], { encoding: 'utf8', windowsHide: true });
      const m = /REG_SZ\s+(.+?)\s*$/m.exec(out);
      if (!m) continue;
      const p = m[1].replace(/^"|"$/g, '').trim();
      if (p && fs.existsSync(p)) {
        return { path: p, kind: exe.startsWith('msedge') ? 'edge' : 'chrome', source: 'registry' };
      }
    } catch {
      /* 键不存在 */
    }
  }
  return null;
}

function fixedCandidates(): Candidate[] {
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const list: Candidate[] = [
    { path: path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'), kind: 'chrome', source: 'default-path' },
    { path: path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'), kind: 'chrome', source: 'default-path' },
    { path: path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), kind: 'edge', source: 'default-path' },
    { path: path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'), kind: 'edge', source: 'default-path' },
  ];
  if (local) {
    list.splice(2, 0, { path: path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'), kind: 'chrome', source: 'default-path' });
  }
  return list;
}

/**
 * 内置浏览器：打包后放在 resources/browser/ 下（Chrome for Testing 解压产物），
 * 开发时放仓库根目录 vendor/browser/。没放就跳过。
 */
function bundledCandidates(): Candidate[] {
  const roots: string[] = [];
  if (process.resourcesPath) roots.push(path.join(process.resourcesPath, 'browser'));
  roots.push(path.resolve(__dirname, '..', '..', '..', '..', '..', 'vendor', 'browser'));
  roots.push(path.resolve(process.cwd(), 'vendor', 'browser'));

  const rels = [
    'chrome-win64/chrome.exe',
    'chrome-win/chrome.exe',
    'chrome.exe',
    'msedge.exe',
  ];
  const out: Candidate[] = [];
  for (const root of roots) {
    for (const rel of rels) {
      const p = path.join(root, rel);
      out.push({ path: p, kind: 'bundled', source: 'bundled:' + root });
    }
  }
  return out;
}

/**
 * 查找顺序（M3）：
 *   环境变量 → 系统 Chrome → 系统 Edge → 应用内置 → 报错
 * Windows 10/11 一定自带 Edge，所以「一个都没有」几乎只发生在精简版系统上。
 */
export function locateBrowser(): BrowserInfo | null {
  const ordered: Candidate[] = [];
  const env = envCandidate();
  if (env) ordered.push(env);

  const chromeReg = registryCandidate('chrome.exe');
  if (chromeReg) ordered.push(chromeReg);
  const edgeReg = registryCandidate('msedge.exe');
  if (edgeReg) ordered.push(edgeReg);

  ordered.push(...fixedCandidates());
  ordered.push(...bundledCandidates());

  for (const c of ordered) {
    try {
      if (c.path && fs.existsSync(c.path)) {
        info('browser', 'found ' + c.kind + ' at ' + c.path + ' (' + c.source + ')');
        return { path: c.path, kind: c.kind === 'bundled' ? 'chrome' : c.kind, source: c.source, bundled: c.kind === 'bundled' };
      }
    } catch {
      /* 忽略不可访问的路径 */
    }
  }
  return null;
}

export function browserInstallHint(): string {
  return '没有找到可用的浏览器。请安装 Chrome（https://www.google.com/chrome/）后重新打开本程序；' +
    'Windows 10/11 自带的 Edge 也可以，如果连 Edge 都没有，说明系统被精简过。';
}
