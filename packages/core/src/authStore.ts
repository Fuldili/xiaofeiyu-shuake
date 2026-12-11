import fs from 'node:fs';
import path from 'node:path';
import type { PlatformId } from '@cp/shared';
import { RUNTIME, ensureDirs } from './paths';

export interface AccountEntry {
  id: string;
  label?: string;
  at: string;
}

interface PlatformAuth {
  active: string;
  accounts: AccountEntry[];
}

type Store = Partial<Record<PlatformId, PlatformAuth>>;

const FILE = path.join(RUNTIME, 'auth.json');

/** 老格式是 { chaoxing: { account, at } }，读的时候顺手迁移成多账号结构 */
function read(): Store {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8').replace(/^\uFEFF/, ''));
    const out: Store = {};
    for (const key of Object.keys(raw || {})) {
      const v = (raw as any)[key];
      if (!v || typeof v !== 'object') continue;
      if (Array.isArray((v as any).accounts)) {
        out[key as PlatformId] = v as PlatformAuth;
      } else if (typeof (v as any).at === 'string') {
        out[key as PlatformId] = {
          active: 'default',
          accounts: [{ id: 'default', label: (v as any).account || undefined, at: (v as any).at }],
        };
      }
    }
    return out;
  } catch {
    return {};
  }
}

function write(s: Store): void {
  try {
    ensureDirs();
    fs.writeFileSync(FILE, JSON.stringify(s, null, 2), 'utf8');
  } catch { /* 写不进去不影响内存判断 */ }
}

let cache: Store | null = null;

function store(): Store {
  if (!cache) cache = read();
  return cache;
}

/* ---------------- 查询 ---------------- */

export function listAccounts(platform: PlatformId): AccountEntry[] {
  const p = store()[platform];
  return p ? [...p.accounts] : [];
}

export function activeAccount(platform: PlatformId): string {
  const p = store()[platform];
  return p && p.active ? p.active : 'default';
}

export function isLoggedIn(platform: PlatformId): boolean {
  const p = store()[platform];
  return !!p && p.accounts.length > 0;
}

export function accountOf(platform: PlatformId): string | undefined {
  const p = store()[platform];
  if (!p) return undefined;
  const hit = p.accounts.find(a => a.id === p.active);
  return hit ? hit.label : undefined;
}

/* ---------------- 变更 ---------------- */

/** 登录成功后登记（同一个 id 已存在则更新 label） */
export function markLoggedIn(platform: PlatformId, label?: string, accountId?: string): string {
  const s = store();
  const id = accountId || (s[platform] && s[platform]!.active) || 'default';
  const p: PlatformAuth = s[platform] || { active: id, accounts: [] };
  p.active = id;
  const exist = p.accounts.find(a => a.id === id);
  if (exist) {
    exist.at = new Date().toISOString();
    if (label) exist.label = label;
  } else {
    p.accounts.push({ id, label, at: new Date().toISOString() });
  }
  s[platform] = p;
  write(s);
  return id;
}

/** 只移除当前账号（其它账号保留） */
export function markLoggedOut(platform: PlatformId, accountId?: string): void {
  const s = store();
  const p = s[platform];
  if (!p) return;
  const id = accountId || p.active;
  p.accounts = p.accounts.filter(a => a.id !== id);
  if (p.active === id) p.active = p.accounts[0] ? p.accounts[0].id : 'default';
  if (!p.accounts.length) delete s[platform];
  else s[platform] = p;
  write(s);
}

export function switchAccount(platform: PlatformId, accountId: string): boolean {
  const s = store();
  const p = s[platform];
  if (!p || !p.accounts.some(a => a.id === accountId)) return false;
  p.active = accountId;
  s[platform] = p;
  write(s);
  return true;
}
