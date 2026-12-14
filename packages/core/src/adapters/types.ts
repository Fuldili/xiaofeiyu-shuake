import type { Catalog, PlatformId, PlatformMeta } from '@cp/shared';
import type { BrowserSession } from '../browser/session';

export interface AuthState {
  loggedIn: boolean;
  account?: string;
}

export interface Adapter {
  id: PlatformId;
  meta: PlatformMeta;
  /** 这个 URL 是不是登录页（判断掉登录用，纯函数） */
  isLoginUrl(url: string): boolean;
  /** 检查登录态；navigate=false 表示只读当前页面，不跳转 */
  auth(session: BrowserSession, opts?: { navigate?: boolean; page?: import('playwright-core').Page }): Promise<AuthState>;
  /** 拉课表 */
  listCourses(session: BrowserSession): Promise<Catalog>;
}

export const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));
