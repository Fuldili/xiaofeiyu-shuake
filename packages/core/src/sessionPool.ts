import type { PlatformId } from '@cp/shared';
import { BrowserSession } from './browser/session';

/**
 * 全局只保留「每个平台一个浏览器」。登录用 headless:false，刷课用 headless:true，
 * 同一个 profile 目录，所以 cookie 是共享的 —— 但两种模式不能在同一进程里动态切换，
 * 必须关掉再开（M2 的关键约束）。
 */
const sessions = new Map<string, BrowserSession>();

export interface AcquireOptions {
  visible?: boolean;
  headless?: boolean;
  /** 账号 id，对应 profiles/<platform>/<account> */
  account?: string;
  /** 强制走系统 Chrome（导出登录态用） */
  forceChrome?: boolean;
}

const keyOf = (platform: PlatformId, account: string) => platform + '::' + account;

export async function acquire(platform: PlatformId, opts: AcquireOptions = {}): Promise<BrowserSession> {
  const account = opts.account || 'default';
  const key = keyOf(platform, account);
  const living = sessions.get(key);
  if (living && !living.isClosed) {
    if (opts.visible) await living.setVisible(true);
    return living;
  }
  const session = await BrowserSession.open({ platform, account, visible: !!opts.visible, headless: !!opts.headless, forceChrome: !!opts.forceChrome });
  sessions.set(key, session);
  return session;
}

export async function release(platform: PlatformId, account = 'default'): Promise<void> {
  const key = keyOf(platform, account);
  const session = sessions.get(key);
  sessions.delete(key);
  if (session) await session.close();
}

export async function releaseAll(): Promise<void> {
  for (const k of Array.from(sessions.keys())) {
    const [p, a] = k.split('::');
    await release(p as PlatformId, a);
  }
}

export function isOpen(platform: PlatformId, account = 'default'): boolean {
  const s = sessions.get(keyOf(platform, account));
  return !!s && !s.isClosed;
}

export function get(platform: PlatformId, account = 'default'): BrowserSession | undefined {
  return sessions.get(keyOf(platform, account));
}