/**
 * 外观主题：所有视觉参数集中在这里，用户改 theme.json 就能直接生效。
 * 改完点「设置 → 外观 → 重新加载」即可看到效果，不用重启。
 */
export interface Theme {
  /** 侧边栏展开宽度 */
  sidebarWidth: number;
  /** 侧边栏收起宽度 */
  sidebarCollapsedWidth: number;
  /** 左上角 logo 边长 */
  logoSize: number;
  logoRadius: number;
  /** 顶部拖动条高度（也是内容区的上边距） */
  titlebarHeight: number;
  brandFontSize: number;
  brandLetterSpacing: number;
  /** 主色（鲸鱼、选中态、按钮） */
  accent: string;
  accentSoft: string;
  /** 页面背景渐变（从深到浅两个颜色） */
  bgTop: string;
  bgBottom: string;
  /** 侧边栏底色（可带透明度） */
  sidebarBg: string;
  /** 卡片底色 */
  cardBg: string;
  /** 通用圆角 */
  radius: number;
  /** 正文字号 */
  fontSize: number;
  /** 任务运行时鲸鱼是否跳动 */
  whaleAnimation: boolean;
  /** 鲸鱼尾巴大小（px） */
  whaleSize: number;
}

export const DEFAULT_THEME: Theme = {
  sidebarWidth: 278,
  sidebarCollapsedWidth: 64,
  logoSize: 64,
  logoRadius: 12,
  titlebarHeight: 44,
  brandFontSize: 21,
  brandLetterSpacing: 1,
  accent: '#1e3e76',
  accentSoft: 'rgba(30, 62, 118, .15)',
  bgTop: '#262f40',
  bgBottom: '#262f40',
  sidebarBg: 'rgba(8, 13, 19, .6)',
  cardBg: 'rgba(255, 255, 255, .035)',
  radius: 12,
  fontSize: 13,
  whaleAnimation: true,
  whaleSize: 26,
};

const VAR_MAP: Array<[keyof Theme, string, (v: any) => string]> = [
  ['sidebarWidth', '--sidebar-w', v => v + 'px'],
  ['sidebarCollapsedWidth', '--sidebar-collapsed-w', v => v + 'px'],
  ['logoSize', '--logo-size', v => v + 'px'],
  ['logoRadius', '--logo-radius', v => v + 'px'],
  ['titlebarHeight', '--titlebar-h', v => v + 'px'],
  ['brandFontSize', '--brand-font-size', v => v + 'px'],
  ['brandLetterSpacing', '--brand-ls', v => v + 'px'],
  ['accent', '--accent', v => String(v)],
  ['accentSoft', '--accent-soft', v => String(v)],
  ['bgTop', '--bg-gradient', () => ''],
  ['sidebarBg', '--sidebar-bg', v => String(v)],
  ['cardBg', '--card-bg', v => String(v)],
  ['radius', '--radius', v => v + 'px'],
  ['fontSize', '--font-size', v => v + 'px'],
  ['whaleSize', '--whale-size', v => v + 'px'],
];

/** 根据底色亮度选黑/白按钮，保证按钮和标题栏同色系但看得见 */
export function contrastOn(hex: string): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || ''));
  if (!m) return '#e6ebf2';
  const n = parseInt(m[1], 16);
  const r = (n >> 16) & 255, g = (n >> 8) & 255, b = n & 255;
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  return lum > 0.6 ? '#1b2330' : '#e6ebf2';
}

export function mergeTheme(partial: any): Theme {
  const out: any = { ...DEFAULT_THEME };
  if (partial && typeof partial === 'object') {
    for (const k of Object.keys(DEFAULT_THEME)) {
      const v = (partial as any)[k];
      if (v === undefined || v === null) continue;
      if (typeof (DEFAULT_THEME as any)[k] === 'number' && typeof v !== 'number') continue;
      out[k] = v;
    }
  }
  return out as Theme;
}

export function applyTheme(t: Theme): void {
  const root = document.documentElement;
  for (const [key, cssVar, fmt] of VAR_MAP) {
    try { root.style.setProperty(cssVar, fmt(t[key])); } catch { /* ignore */ }
  }
  // 背景渐变由两个颜色拼出来，界面上只给两个取色器
  root.style.setProperty('--bg-gradient', 'linear-gradient(160deg, ' + t.bgTop + ' 0%, ' + t.bgBottom + ' 100%)');
  root.style.setProperty('--bg-top-bar', t.bgTop);
  // 右上角三个系统按钮的配色也跟着主题走（失败不影响界面）
  try {
    void (window as any).cp?.titlebar?.({ color: t.bgTop, symbolColor: contrastOn(t.bgTop), height: t.titlebarHeight });
  } catch { /* ignore */ }
  document.body.style.fontSize = t.fontSize ? t.fontSize + 'px' : '';
  document.body.classList.toggle('no-whale-anim', t.whaleAnimation === false);
}

export function injectCustomCss(css: string): void {
  let el = document.getElementById('cp-custom-css') as HTMLStyleElement | null;
  if (!el) {
    el = document.createElement('style');
    el.id = 'cp-custom-css';
    document.head.appendChild(el);
  }
  el.textContent = css || '';
}