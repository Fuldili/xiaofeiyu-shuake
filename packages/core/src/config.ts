/** 运行时开关：目前只有「刷课浏览器走不走系统代理」 */
export type BrowserProxyMode = 'direct' | 'system';

let browserProxy: BrowserProxyMode = 'direct';

export function setBrowserProxy(mode: string): BrowserProxyMode {
  browserProxy = mode === 'system' ? 'system' : 'direct';
  return browserProxy;
}

export function getBrowserProxy(): BrowserProxyMode {
  return browserProxy;
}
