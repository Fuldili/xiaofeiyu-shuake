import type { AppInfo, Catalog, PlatformState, RpcEvent, UpdateAsset } from '@cp/shared';

export interface UpdateProgress {
  phase: 'downloading' | 'verifying' | 'extracting' | 'ready' | 'installing' | 'error';
  received?: number;
  total?: number;
  percent?: number | null;
  error?: string;
}

export interface Bridge {
  call(method: string, params?: any): Promise<{ ok: boolean; result?: any; error?: string; code?: string }>;
  onEvent(cb: (msg: RpcEvent) => void): () => void;
  updateDownload(asset: UpdateAsset): Promise<{ ok: boolean; filePath?: string; sourceName?: string; size?: number; sha256?: string; error?: string }>;
  updateInstall(payload: { filePath: string; version?: string }): Promise<{ ok: boolean; restarting?: boolean; target?: string; error?: string }>;
  onUpdateProgress(cb: (msg: UpdateProgress) => void): () => void;
  notify(title: string, body: string): Promise<boolean>;
  openExternal(url: string): Promise<void>;
  openPath(p: string): Promise<string>;
  exportLogs(): Promise<{ ok: boolean; path?: string; canceled?: boolean; error?: string }>;
  copyText(text: string): Promise<boolean>;
  onCloseAsk(cb: () => void): () => void;
  closeAnswer(choice: 'quit' | 'tray' | 'cancel'): Promise<boolean>;
  titlebar(opts: { color: string; symbolColor: string; height: number }): Promise<boolean>;
  hostBounds(payload: { platform: string; account?: string; rect: { x: number; y: number; width: number; height: number } | null }): Promise<boolean>;
  hostInfo(): Promise<Array<{ key: string; visible: boolean; bounds: { x: number; y: number; width: number; height: number }; mode?: string; attached?: string; loginVisible?: boolean }>>;
  setActivePlatform?(platform: string | null): void;
  setHostsSuppressed?(suppressed: boolean): void;
  getTheme(): Promise<{ theme: any; css: string; error?: string }>;
  setTheme(patch: any): Promise<{ theme: any; css: string; error?: string }>;
  resetTheme(): Promise<{ theme: any; css: string; error?: string }>;
  openThemeFile(): Promise<string>;
  openThemeCss(): Promise<string>;
  openThemeDir(): Promise<string>;
  getSettings(): Promise<AppSettings>;
  setSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  createDesktopShortcut(): Promise<{ ok: boolean; path?: string; target?: string; replaced?: boolean; error?: string }>;
  clearCachesNow(): Promise<{ ok: boolean; freedBytes?: number; beforeBytes?: number; afterBytes?: number; busy?: boolean; error?: string }>;
  uninstallApp(): Promise<{ ok: boolean; error?: string }>;
}

export interface AppSettings {
  closeAction: 'ask' | 'quit' | 'tray';
  logoAnimated: boolean;
  notifyOnDone: boolean;
  clearCacheOnStop: boolean;
  autoResumeAfterUse: boolean;
  sidebarCollapsed: boolean;
  faceCapture: 'skip' | 'pause';
  rateMode: 'auto' | number;
  nodeGapSec: number;
  preventSleep: boolean;
  autoUpdate: boolean;
  conflictWarning: boolean;
  showDisclaimer: boolean;
  videoPane: boolean;
  cacheCleanDays: number;
}

declare global {
  interface Window {
    cp: Bridge;
  }
}

export const bridge: Bridge | null = typeof window !== 'undefined' ? (window.cp as Bridge) : null;

export async function call<T = any>(method: string, params?: any): Promise<T> {
  if (!bridge) throw new Error('没有 Electron 桥接（是不是直接在浏览器里打开了？）');
  const res = await bridge.call(method, params);
  if (!res.ok) {
    const err = new Error(res.error || '未知错误') as Error & { code?: string };
    err.code = res.code;
    throw err;
  }
  return res.result as T;
}

export type { AppInfo, Catalog, PlatformState };
