import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

function resolveDataRoot(): string {
  const custom = process.env.CP_DATA_DIR;
  if (custom && custom.trim()) return path.resolve(custom.trim());

  const appData = process.platform === 'win32' && process.env.APPDATA
    ? process.env.APPDATA
    : null;
  const root = appData ? path.join(appData, 'xiaofeiyu') : path.join(os.homedir(), '.xiaofeiyu');

  // 老版本叫 course-pilot，第一次跑命令行时也把数据搬过来
  if (appData) {
    const legacy = path.join(appData, 'course-pilot');
    try {
      if (!fs.existsSync(root) && fs.existsSync(legacy)) fs.renameSync(legacy, root);
    } catch { /* 搬不动就用新的空目录 */ }
  }
  return root;
}

export const DATA_ROOT = resolveDataRoot();
export const PROFILES = path.join(DATA_ROOT, 'profiles');
export const RUNTIME = path.join(DATA_ROOT, 'runtime');
export const LOGS = path.join(DATA_ROOT, 'logs');
export const CATALOGS = path.join(DATA_ROOT, 'catalog');

export function ensureDirs(): void {
  for (const d of [DATA_ROOT, PROFILES, RUNTIME, LOGS, CATALOGS]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

export function profileDir(platform: string, account: string): string {
  return path.join(PROFILES, platform, account);
}

export function lockFile(platform: string, account: string): string {
  return path.join(RUNTIME, platform + '-' + account + '.lock');
}

export function catalogFile(platform: string, account = 'default'): string {
  // 多账号各自一份课表缓存
  return path.join(CATALOGS, platform + '-' + account + '.json');
}

/** 老版本只有 platform.json，读不到新文件时回退到它 */
export function legacyCatalogFile(platform: string): string {
  return path.join(CATALOGS, platform + '.json');
}