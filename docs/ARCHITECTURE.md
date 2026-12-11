# 架构

> 最后更新：2026-12-01 · 对应 M0

## 一、目标与非目标

**目标**：一个 Windows 桌面客户端，登录一次 → 拉课表 → 勾课 → 后台静默刷完 → 通知。

**非目标（v1）**：多账号同平台并行、刷题、macOS/Linux 发行、自动更新。

## 二、进程模型

```
Electron 主进程 (packages/desktop/main/main.cjs)
├─ BrowserWindow → React 界面
├─ spawn(process.execPath, [dist/server.js], ELECTRON_RUN_AS_NODE=1)
│    └─ core 进程 (packages/core)
│         ├─ 平台适配器 (yuketang / chaoxing)
│         ├─ 浏览器管理 (playwright-core → 系统 Chrome/Edge)
│         └─ 任务引擎（M1）
└─ IPC: renderer ⇄ main ⇄ core (NDJSON over stdio)
```

### 为什么 core 是独立进程

1. **可脱离界面复现**：`node packages/core/dist/cli.js catalog chaoxing` 直接跑，不必起 Electron。
2. **崩溃隔离**：Playwright 或页面卡死不影响 UI；core 挂了主进程能重拉。
3. **打包简单**：core 用 `ELECTRON_RUN_AS_NODE=1` 复用 Electron 自带的 Node，不需要额外打 node.exe，也不需要 native rebuild —— playwright-core 是纯 JS（CDP over WebSocket）。

### 协议

stdin/stdout 上的 NDJSON，一行一条 JSON。

- 请求：`{ id, method, params }`
- 响应：`{ id, ok: true, result }` / `{ id, ok: false, error, code }`
- 事件：`{ type: 'event', event, data }`

方法（M0）：

| method | 说明 |
|---|---|
| `app.info` | 版本、Node、数据目录、浏览器路径 |
| `app.states` | 各平台登录态 + 课表缓存 |
| `catalog.list` | 拉课表（会启浏览器，拉完即关） |
| `session.login` | 显示窗口等人登录，成功后自动移回屏外 |
| `session.close` | 关掉某平台的浏览器 |
| `task.start` | M1 接入 |

事件：`log` / `browser.state` / `catalog.updated` / `auth.done` / `task.progress`。

## 三、浏览器策略

### 必须用系统浏览器

Playwright 自带的 Chromium 构建**不含 H.264/AAC**，而学习通的视频是直连 mp4。用自带内核的表现是：页面正常、`video.duration` 一直是 NaN、进度永远不动。

查找顺序：`CP_CHROME_PATH` → 注册表 `App Paths` → 常见安装路径（Chrome 优先，Edge 兜底）。

### 单个浏览器，而不是两个

早期方案是「Electron 内嵌浏览器登录 + 独立 Chrome 刷课」，问题是两个 cookie 罐：雨课堂的鉴权有 localStorage token，跨进程搬运会持续踩坑。

现在：**登录就用刷课那个 Chrome 的可见窗口**。登录完 `Browser.setWindowBounds` 把它踢到 `(-32000, -32000)`，用户看到的是「窗口消失，任务在跑」。

### 屏外还能播的四个开关

```
--disable-backgrounding-occluded-windows
--disable-renderer-backgrounding
--disable-background-timer-throttling
--disable-features=CalculateNativeWinOcclusion
```

外加每个页面 `Emulation.setFocusEmulationEnabled`，以及 context 级注入把 `document.hidden` / `visibilityState` 钉死成前台。

### 进程卫生

- profile 目录：`%APPDATA%\xiaofeiyu\profiles\<platform>\default`
- 启动前如果发现锁文件，用 `Win32_Process` 按命令行里的 profile 路径找出残留 chrome，`taskkill /T /F` 清掉再起 —— 否则 profile 被锁，启动直接报错。
- 关闭走 `context.close()`，之后兜底再扫一次 profile 占用。
- 多账号 = 多 profile 目录，不做同 profile 切号。

## 四、课表优先（catalog-first）

产品上的「登录」不是让用户在软件里输账号密码，而是：

1. 打开平台首页的可见窗口；
2. 用户扫码/输密码（或本来就已登录，直接过）；
3. 客户端轮询 `url` 与登录态判定，成功后自动移回屏外；
4. 拉课表写缓存，界面立刻能勾课。

所以每个平台适配器必须提供三件事：

```ts
interface Adapter {
  isLoginUrl(url): boolean;                 // 判断掉登录
  auth(session, { navigate }): AuthState;   // 判定登录态 + 账号名
  listCourses(session): Catalog;            // 课表
}
```

学习通从 `i.chaoxing.com` 的 iframe 里抠 `stucoursemiddle` 链接（带 courseid/clazzid/cpi 与任务点进度）。
雨课堂从课程首页抠 `studentLog|classroom/<id>` 链接。（M1 会替换成接口直取，DOM 只作兜底。）

## 五、任务引擎（M1 设计，先定契约）

```
Task: queued → preparing(拉树/算时长) → running
        running ⇄ paused(用户) | suspended(自检熔断)
        running → verifying → done | partial
        任意 → failed | aborted
```

节点粒度：`pending → locate → playing → reading → awaiting-human → done | skipped | failed`。

自检 tick（15s）：无进展 90s → reload 重进；`Δcp/Δt < 0.7×rate` 持续 60s → 降档；setter 被改 > 3 次 → 重注入；落回登录页 → 暂停等重登；连续 3 节点失败 → 整个任务 suspended。

事件流落 `logs/events.ndjson`，UI 订阅同一份数据 —— 断点续跑和「剩余时长」是同一个数据源的两种读法。

## 六、数据目录

```
%APPDATA%\xiaofeiyu\
├─ profiles\<platform>\default\   Chrome 用户目录（cookie 在这）
├─ runtime\                       进程锁
├─ catalog\<platform>.json        课表缓存
└─ logs\YYYY-MM-DD.log            NDJSON 行日志
```

没有任何上传逻辑。删掉这个目录 = 彻底登出 + 清空所有痕迹。