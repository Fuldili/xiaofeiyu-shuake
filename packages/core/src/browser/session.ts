import { chromium, type BrowserContext, type Page } from 'playwright-core';
import { info } from '../log';
import { CoreError } from '../errors';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

type CdpCookie = { name: string; value: string; domain?: string; path?: string; secure?: boolean };

function cdpCookieUrl(c: CdpCookie): string {
  const host = String(c.domain || '').replace(/^\./, '');
  return (c.secure ? 'https://' : 'http://') + host + (c.path || '/');
}

let hostReqSeq = 0;
/** 请主进程建宿主窗口，然后连它的 CDP 端点 */
async function connectElectronHost(platform: string, account: string, visible: boolean, embedded: boolean): Promise<BrowserContext> {
  const reqId = ++hostReqSeq;
  try {
    process.stdout.write(JSON.stringify({ type: 'host', id: reqId, action: 'ensure', platform, account, visible, embedded }) + '\n');
  } catch { /* ignore */ }

  const port = Number(process.env.CP_CDP_PORT || 9333);
  let browser = null;
  for (let i = 0; i < 20 && !browser; i++) {
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 1500 });
    } catch {
      await sleep(300);
    }
  }
  if (!browser) throw new CoreError('NO_BROWSER', '内置浏览器没起来', '宿主窗口没有暴露 CDP 端点');
  const ctx = browser.contexts()[0];
  if (!ctx) throw new CoreError('NO_BROWSER', '内置浏览器没有可用的上下文');
  info('browser', '已接管内置浏览器（partition ' + platform + '-' + account + '）');
  return ctx;
}

export interface OpenOptions {
  platform: string;
  account?: string;
  /** 是否把宿主窗口显示出来。登录时为 true，后台刷课为 false。 */
  visible?: boolean;
  /** 任务需要人工验证时，如果界面在对应刷课台，就留在主窗口里显示（并自动全屏），不弹独立登录窗 */
  embedded?: boolean;
  /** 兼容旧调用：内置引擎不自建窗口，宿主窗口由桌面主进程管理。 */
  headless?: boolean;
}

export class BrowserSession {
  readonly platform: string;
  readonly account: string;
  readonly ctx: BrowserContext;
  private closed = false;
  private hostPage: Page | null = null;

  private constructor(opts: OpenOptions, ctx: BrowserContext) {
    this.platform = opts.platform;
    this.account = opts.account || 'default';
    this.ctx = ctx;
  }

  static async open(opts: OpenOptions): Promise<BrowserSession> {
    const account = opts.account || 'default';
    const ctx = await connectElectronHost(opts.platform, account, !!opts.visible, !!opts.embedded);
    ctx.setDefaultTimeout(45000);

    // 全 context 生效的注入：去掉 webdriver 特征
    await ctx.addInitScript(() => {
      try {
        Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
      } catch { /* ignore */ }
      try {
        // 某些播放器靠这玩意判断标签页是否前台
        Object.defineProperty(document, 'hidden', { get: () => false, configurable: true });
        Object.defineProperty(document, 'visibilityState', { get: () => 'visible', configurable: true });
      } catch { /* ignore */ }
      try {
        window.focus = () => { };
        (document as any).hasFocus = () => true;
      } catch { /* ignore */ }
      try {
        // 弹框会卡住自动化，统一吞掉
        window.alert = () => { };
        window.confirm = () => false;
        window.prompt = () => null;
      } catch { /* ignore */ }
    });

    const session = new BrowserSession({ ...opts, account }, ctx);
    info('browser', opts.platform + '/' + account + ' 已连接内置浏览器');
    if (opts.visible && !opts.headless) await session.setVisible(true, !!opts.embedded);
    return session;
  }

  /** 按 preload 暴露的宿主 key 找到自己的页面，避免多平台/多账号时串到别的窗口 */
  private async hostPages(): Promise<Page[]> {
    const want = this.platform + '-' + this.account;
    const out: Page[] = [];
    for (const p of this.ctx.pages()) {
      if (/^file:/i.test(p.url())) continue;
      try {
        if (await p.evaluate(() => (window as any).__cpHostKey) === want) out.push(p);
      } catch { /* 正在导航的瞬间可能取不到，下次再试 */ }
    }
    return out;
  }

  private async resolveHostPage(): Promise<Page> {
    if (this.hostPage && !this.hostPage.isClosed()) return this.hostPage;
    this.hostPage = null;
    for (let i = 0; i < 120; i++) {
      const pages = await this.hostPages();
      if (pages.length) {
        this.hostPage = pages[pages.length - 1];
        return this.hostPage;
      }
      // 宿主窗口如果被意外销毁，每 4 秒请主进程重新建一次
      if (i > 0 && i % 16 === 0) {
        try {
          process.stdout.write(JSON.stringify({ type: 'host', id: Math.floor(Math.random() * 1e6), action: 'ensure', platform: this.platform, account: this.account, visible: false }) + '\n');
        } catch { /* ignore */ }
      }
      await sleep(250);
    }
    throw new CoreError('NO_BROWSER', '内置浏览器窗口没有就绪', '稍后重试；如果一直失败，导出诊断信息给开发者');
  }

  /** 属于这个会话的宿主页（供播放器等只操作自己平台的页面，别碰别的平台窗口）。 */
  async ownedPages(): Promise<Page[]> {
    return this.hostPages();
  }

  /** 内置浏览器只有一个宿主窗口：page.close() 会把整个窗口销毁，统一走 here 空操作。 */
  async releasePage(_page: Page | null | undefined): Promise<void> {
    // 故意不关闭：宿主窗口必须复用，下一次操作可能马上还要用
  }

  /** 拿一个可用的页面；没有就新建 */
  async page(): Promise<Page> {
    const page = await this.resolveHostPage();
    await this.prepare(page);
    return page;
  }

  async newPage(): Promise<Page> {
    // 内置引擎只有一个宿主窗口：所有流程都复用它
    return this.page();
  }

  /** 让渲染器以为自己在前台：后台播放 / 计时器节流全靠这个 */
  async prepare(page: Page): Promise<void> {
    try {
      const cdp = await this.ctx.newCDPSession(page);
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => { });
      await cdp.detach().catch(() => { });
    } catch { /* 某些页面还没 attach 好，忽略 */ }
  }

  /**
   * 带浏览器会话 Cookie 的 HTTP GET。
   * Playwright 的 ctx.request 在 Electron 分区里拿不到全部登录 Cookie，
   * 直接请求学习通 cards 接口会被重定向到登录页；这里从 CDP 取当前 URL 适用的 Cookie。
   */
  async requestGet(url: string, opts: { headers?: Record<string, string>; timeout?: number; page?: Page } = {}): Promise<{ status: number; text: string } | null> {
    try {
      const page = opts.page || await this.page();
      const cdp = await this.ctx.newCDPSession(page);
      let cookies: Array<{ name: string; value: string }> = [];
      try {
        const got = await cdp.send('Network.getCookies', { urls: [url] });
        cookies = (got.cookies || []) as Array<{ name: string; value: string }>;
      } finally {
        await cdp.detach().catch(() => { });
      }
      const headers: Record<string, string> = { ...(opts.headers || {}) };
      if (cookies.length) headers.Cookie = cookies.map(c => c.name + '=' + c.value).join('; ');
      const res = await this.ctx.request.get(url, { headers, timeout: opts.timeout || 20000 });
      return { status: res.status(), text: await res.text() };
    } catch {
      return null;
    }
  }

  /** 读取指定 page 所属分区（partition）的 Cookie；不能用 ctx.cookies，多账号时会把其它分区的 Cookie 混进来。 */
  async cookiesFor(urls: string[], page?: Page): Promise<CdpCookie[]> {
    try {
      const target = page || await this.page();
      const cdp = await this.ctx.newCDPSession(target);
      try {
        const got = await cdp.send('Network.getCookies', { urls });
        return (got.cookies || []) as CdpCookie[];
      } finally {
        await cdp.detach().catch(() => { /* ignore */ });
      }
    } catch { return []; }
  }

  /** 只清理当前 page 所属分区的指定 Cookie；用于重新登录前清掉过期认证 Cookie。 */
  async deleteCookiesByName(names: string[], page?: Page): Promise<number> {
    if (!names.length) return 0;
    const wanted = new Set(names);
    const urls = [
      'https://chaoxing.com', 'https://i.chaoxing.com', 'https://mooc1.chaoxing.com', 'https://passport2.chaoxing.com',
      'https://yuketang.cn', 'https://www.yuketang.cn',
    ];
    try {
      const target = page || await this.page();
      const cdp = await this.ctx.newCDPSession(target);
      try {
        const got = await cdp.send('Network.getCookies', { urls });
        const seen = new Set<string>();
        let removed = 0;
        for (const c of (got.cookies || []) as CdpCookie[]) {
          if (!wanted.has(c.name)) continue;
          const key = c.name + '|' + (c.domain || '') + '|' + (c.path || '/');
          if (seen.has(key)) continue;
          seen.add(key);
          try {
            await cdp.send('Network.deleteCookies', { name: c.name, url: cdpCookieUrl(c) });
            removed++;
          } catch { /* 单个 Cookie 删除失败不影响继续 */ }
        }
        return removed;
      } finally {
        await cdp.detach().catch(() => { /* ignore */ });
      }
    } catch { return 0; }
  }

  async setVisible(visible: boolean, embedded = false): Promise<void> {
    try {
      process.stdout.write(JSON.stringify({ type: 'host', id: Math.floor(Math.random() * 1e6), action: 'visible', platform: this.platform, account: this.account, visible, embedded }) + '\n');
    } catch { /* ignore */ }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    // 把宿主窗口藏起来，别把浏览器整个销毁（下次还要用）
    await this.setVisible(false);
    try { await this.ctx.browser()?.close(); } catch { /* 只断开 CDP，不关窗口 */ }
    info('browser', 'closed ' + this.platform + '（内置浏览器，宿主窗口保留）');
  }
}
