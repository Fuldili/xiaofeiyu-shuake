import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { chromium, type BrowserContext, type Page } from 'playwright-core';
import type { BrowserInfo } from '@cp/shared';
import { lockFile, profileDir } from '../paths';
import { info, warn } from '../log';
import { locateBrowser, browserInstallHint } from './locate';
import { getBrowserProxy } from '../config';
import { CoreError } from '../errors';

const OFFSCREEN: any = { left: -32000, top: -32000, width: 1280, height: 860, windowState: 'normal' };
const ONSCREEN: any = { left: 160, top: 100, width: 1180, height: 820, windowState: 'normal' };

/** 这些开关决定「窗口在屏幕外还能不能正常播放 / 计时 / 上报」 */
const LAUNCH_ARGS = [
  '--window-position=-32000,-32000',
  '--window-size=1280,860',
  '--disable-blink-features=AutomationControlled',
  '--autoplay-policy=no-user-gesture-required',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  // LocalNetworkAccessChecks / PNA：开着的时候，公开站点请求「局域网 IP 段」的子资源会被拦。
  // 走 TUN 模式的代理（fake-ip 落在 198.18.0.0/15）时，视频 CDN 正好被判成这个段，
  // 表现就是 <video> 直接 error=4（SRC_NOT_SUPPORTED），而 curl 同一个 URL 是 206。
  '--disable-features=CalculateNativeWinOcclusion,LocalNetworkAccessChecks,PrivateNetworkAccessChecks,BlockInsecurePrivateNetworkRequests',
  '--mute-audio',
  '--no-first-run',
  '--no-default-browser-check',
  '--disable-notifications',
  '--lang=zh-CN',
];

/**
 * 刷课浏览器默认直连，不继承系统代理：
 * 挂着 HTTP 代理时，视频 CDN 可能被中转丢包/改写，导致 error=4。
 * 注意：TUN 模式（虚拟网卡）在网卡层拦截，这两个参数管不到，只能靠用户关 TUN。
 * 用户也可以在设置里改成「跟随系统代理」。
 */
function launchArgs(): string[] {
  const args = [...LAUNCH_ARGS];
  if (getBrowserProxy() === 'direct') {
    args.push('--no-proxy-server', '--proxy-bypass-list=*');
  }
  return args;
}

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

/** 浏览器引擎：chrome（默认，系统 Chrome）/ electron（内置） */
function getBrowserEngine(): 'chrome' | 'electron' {
  return process.env.CP_BROWSER_ENGINE === 'electron' ? 'electron' : 'chrome';
}

let hostReqSeq = 0;
/** 请主进程建宿主窗口，然后连它的 CDP 端点 */
async function connectElectronHost(platform: string, account: string, visible: boolean): Promise<BrowserContext> {
  const reqId = ++hostReqSeq;
  try {
    process.stdout.write(JSON.stringify({ type: 'host', id: reqId, action: 'ensure', platform, account, visible }) + '\n');
  } catch { /* ignore */ }

  const port = Number(process.env.CP_CDP_PORT || 9333);
  let browser = null;
  for (let i = 0; i < 40 && !browser; i++) {
    try {
      browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 3000 });
    } catch {
      await sleep(500);
    }
  }
  if (!browser) throw new CoreError('NO_BROWSER', '内置浏览器没起来', '宿主窗口没有暴露 CDP 端点');
  const ctx = browser.contexts()[0];
  if (!ctx) throw new CoreError('NO_BROWSER', '内置浏览器没有可用的上下文');
  info('browser', '已接管内置浏览器（partition ' + platform + '-' + account + '）');
  return ctx;
}

/** 上一次异常退出会留下带同一个 --user-data-dir 的 chrome 进程，先把它们清掉，否则 profile 被锁住起不来 */
function killByProfileDir(dir: string): number {
  if (process.platform !== 'win32') return 0;
  const needle = dir.replace(/'/g, "''");
  const script =
    "Get-CimInstance Win32_Process -Filter \"Name='chrome.exe' or Name='msedge.exe'\" | " +
    "Where-Object { $_.CommandLine -and $_.CommandLine.Contains('" + needle + "') } | " +
    "ForEach-Object { $_.ProcessId }";
  try {
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8', windowsHide: true, timeout: 25000,
    });
    const pids = out.split(/\r?\n/).map(s => Number(s.trim())).filter(n => Number.isFinite(n) && n > 0);
    for (const pid of pids) {
      try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 }); } catch { /* 已经退出了 */ }
    }
    return pids.length;
  } catch {
    return 0;
  }
}

export interface OpenOptions {
  platform: string;
  account?: string;
  /** 是否把窗口放到可见位置。默认屏外。 */
  visible?: boolean;
  /** 无窗口模式：刷课时最省事，任务栏上根本不会有图标 */
  headless?: boolean;
  /** 强制用系统 Chrome（导出登录态时必须，不能走内置引擎） */
  forceChrome?: boolean;
}

export class BrowserSession {
  readonly platform: string;
  readonly account: string;
  readonly profileDir: string;
  readonly browser: BrowserInfo;
  readonly ctx: BrowserContext;
  readonly lock: string;
  readonly engine: 'chrome' | 'electron';
  private closed = false;

  private constructor(opts: OpenOptions, browser: BrowserInfo, ctx: BrowserContext) {
    this.engine = opts.forceChrome ? 'chrome' : getBrowserEngine();
    this.platform = opts.platform;
    this.account = opts.account || 'default';
    this.profileDir = profileDir(this.platform, this.account);
    this.browser = browser;
    this.ctx = ctx;
    this.lock = lockFile(this.platform, this.account);
  }

  static async open(opts: OpenOptions): Promise<BrowserSession> {
    const engine = opts.forceChrome ? 'chrome' : getBrowserEngine();
    // 内置引擎自带 Chromium，不需要用户装浏览器
    const browser = engine === 'electron' ? null : locateBrowser();
    if (engine === 'chrome' && !browser) {
      throw new CoreError('NO_BROWSER', '没有找到可用的浏览器', browserInstallHint());
    }
    const account = opts.account || 'default';
    const dir = profileDir(opts.platform, account);
    fs.mkdirSync(dir, { recursive: true });

    const lock = lockFile(opts.platform, account);
    if (fs.existsSync(lock)) {
      const killed = killByProfileDir(dir);
      if (killed) warn('browser', '清理了 ' + killed + ' 个占用 ' + dir + ' 的残留进程');
      try { fs.rmSync(lock, { force: true }); } catch { /* ignore */ }
    }

    let ctx: BrowserContext;
    if (engine === 'electron') {
      ctx = await connectElectronHost(opts.platform, account, !!opts.visible);
    } else {
      ctx = await chromium.launchPersistentContext(dir, {
        executablePath: (browser as BrowserInfo).path,
        headless: !!opts.headless,
        viewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
        args: launchArgs(),
        timeout: 60000,
      });
    }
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
        // 页面调 window.focus() 会把窗口抢到前台；窗口一旦被激活，
        // Windows 会自动隐藏的任务栏就被反复拉起来。直接掐掉。
        window.focus = () => { };
        (document as any).hasFocus = () => true;
      } catch { /* ignore */ }
      try {
        // 弹框同理，而且会卡住自动化
        window.alert = () => { };
        window.confirm = () => false;
        window.prompt = () => null;
      } catch { /* ignore */ }
    });

    try {
      fs.writeFileSync(lock, JSON.stringify({
        platform: opts.platform, account, profileDir: dir, startedAt: new Date().toISOString(),
      }, null, 2), 'utf8');
    } catch { /* 锁写不进去不影响启动 */ }

    const fallbackBrowser: BrowserInfo = browser || { path: 'electron', kind: 'chrome', source: 'builtin' };
    const session = new BrowserSession({ ...opts, account }, fallbackBrowser, ctx);
    info('browser', opts.platform + '/' + account + ' 已启动' + (opts.headless ? '（headless）' : '') + ' pid-profile=' + dir);
    if (opts.visible && !opts.headless) await session.setVisible(true);
    return session;
  }

  /** 宿主窗口里的页面（排除应用自己的界面页 file://） */
  private hostPages(): Page[] {
    return this.ctx.pages().filter(p => !/^file:/i.test(p.url()));
  }

  /** 拿一个可用的页面；没有就新建 */
  async page(): Promise<Page> {
    const pages = this.engine === 'electron' ? this.hostPages() : this.ctx.pages();
    const page = pages.length ? pages[pages.length - 1] : await this.ctx.newPage();
    await this.prepare(page);
    return page;
  }

  /** 截一张当前页面的 JPEG（刷课台的"视频片"用），失败返回 null */
  async captureJpeg(quality = 45): Promise<string | null> {
    try {
      // 内置引擎下 ctx 里还包含应用自己的界面页，必须过滤掉，否则会截到软件自身
      const pages = this.engine === 'electron' ? this.hostPages() : this.ctx.pages();
      if (!pages.length) return null;
      // 取最新打开的页面（刷课时最新的就是视频页）
      const page = pages[pages.length - 1];

      // 直接给整页画面（用户要的是"看到浏览器在干什么"，不是只看视频那一块）
      const buf = await page.screenshot({ type: 'jpeg', quality, caret: 'initial', timeout: 8000 }) as Buffer;
      if (!buf || buf.length < 800) return null;
      // 太大的帧直接丢，别把日志通道堵死
      if (buf.length > 220 * 1024) return null;
      return buf.toString('base64');
    } catch {
      return null;
    }
  }

  async newPage(): Promise<Page> {
    if (this.engine === 'electron') {
      // 内置引擎只有一个宿主窗口：复用它的页面，不再开新窗口
      const existing = this.hostPages();
      const page = existing.length ? existing[existing.length - 1] : await this.ctx.newPage();
      await this.prepare(page);
      return page;
    }
    const page = await this.ctx.newPage();
    await this.prepare(page);
    return page;
  }

  /** 让渲染器以为自己在前台：后台播放 / 计时器节流全靠这个 */
  async prepare(page: Page): Promise<void> {
    try {
      const cdp = await this.ctx.newCDPSession(page);
      await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => { });
      await cdp.detach().catch(() => { });
    } catch { /* 某些页面还没 attach 好，忽略 */ }
  }

  async setVisible(visible: boolean): Promise<void> {
    if (this.engine === 'electron') {
      try {
        process.stdout.write(JSON.stringify({ type: 'host', id: Math.floor(Math.random() * 1e6), action: 'visible', platform: this.platform, account: this.account, visible }) + '\n');
      } catch { /* ignore */ }
      return;
    }
    const bounds = visible ? ONSCREEN : OFFSCREEN;
    for (const page of this.ctx.pages()) {
      try {
        const cdp = await this.ctx.newCDPSession(page);
        const { windowId } = await cdp.send('Browser.getWindowForTarget');
        // 最大化状态下不能直接设 bounds，先恢复 normal
        await cdp.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } }).catch(() => { });
        await cdp.send('Browser.setWindowBounds', { windowId, bounds });
        await cdp.detach();
        if (visible) {
          await page.bringToFront().catch(() => { });
        }
        info('browser', (visible ? '窗口已显示' : '窗口已移出屏幕') + ' ' + this.platform);
        return;
      } catch (e) {
        warn('browser', '移动窗口失败: ' + (e instanceof Error ? e.message : String(e)));
      }
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.engine === 'electron') {
      // 内置引擎：把宿主窗口藏起来就行，别把浏览器整个销毁（下次还要用）
      try { await this.setVisible(false); } catch { /* ignore */ }
      try { await this.ctx.browser()?.close(); } catch { /* 只断开 CDP，不关窗口 */ }
      try { fs.rmSync(this.lock, { force: true }); } catch { /* ignore */ }
      info('browser', 'closed ' + this.platform + '（内置引擎，宿主窗口保留）');
      return;
    }
    try { await this.ctx.close(); } catch { /* 已经关了 */ }
    try { fs.rmSync(this.lock, { force: true }); } catch { /* ignore */ }
    // 兜底：context 关了但子进程残留的情况
    await sleep(300);
    killByProfileDir(this.profileDir);
    info('browser', 'closed ' + this.platform);
  }
}
