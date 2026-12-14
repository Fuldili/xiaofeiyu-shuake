import type { PlatformId } from '@cp/shared';
import { BrowserSession } from './browser/session';

/**
 * 每个平台/账号复用一个内置浏览器宿主会话：登录时显示窗口，刷课时藏到后台，
 * 同一个 partition 共享 Cookie。
 */
const sessions = new Map<string, BrowserSession>();

export interface AcquireOptions {
  visible?: boolean;
  embedded?: boolean;
  headless?: boolean;
  /** 账号 id，对应 partition persist:<platform>-<account> */
  account?: string;
}

const keyOf = (platform: PlatformId, account: string) => platform + '::' + account;

export async function acquire(platform: PlatformId, opts: AcquireOptions = {}): Promise<BrowserSession> {
  const account = opts.account || 'default';
  const key = keyOf(platform, account);
  const living = sessions.get(key);
  if (living && !living.isClosed) {
    if (opts.visible) await living.setVisible(true, !!opts.embedded);
    return living;
  }
  const session = await BrowserSession.open({ platform, account, visible: !!opts.visible, headless: !!opts.headless, embedded: !!opts.embedded });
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
