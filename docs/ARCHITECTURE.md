# 架构

> 最后更新：2026-12-19 · 对应 v1.0.18（默认 2x、保险倍速档位与课程页同步下拉）

## 一、目标与非目标

**目标**：Windows 桌面客户端；登录一次 → 拉课表 → 勾课 → 内置浏览器后台刷视频 → 通知。支持学习通、雨课堂双平台同时刷，支持同平台多账号（各自独立 partition）。

**不做**：刷题/作业/考试、自动静默下载更新、macOS/Linux 发行、系统 Chrome/Edge 作为运行引擎。

## 二、进程模型

```
Electron 主进程 (packages/desktop/main/main.cjs)
├─ BrowserWindow → React 界面（file://renderer/dist/index.html）
├─ 每个 platform-account 一个宿主 WebContentsView（主窗口 contentView 的子视图）
│    ├─ partition: persist:<platform>-<account>
│    ├─ preload: host-preload.cjs → window.__cpHostKey
│    └─ 默认隐藏；登录时临时挂到 1000×720 BaseWindow，刷课时挂回主窗口视频片
├─ 更新模块 (update-main.cjs)：下载、SHA256 校验、解压、替换
├─ 诊断导出 IPC
└─ spawn(process.execPath, [core/dist/server.js], ELECTRON_RUN_AS_NODE=1)
     └─ core 进程
          ├─ 平台适配器 (chaoxing / yuketang)
          ├─ 浏览器会话（playwright-core connectOverCDP 本机随机端口）
          ├─ 任务控制器（每平台一个槽，可并行）
          └─ 缓存 / 登录记录
```

通信：

- main ⇄ core：stdin/stdout NDJSON。主进程通过 `{id,method,params}` 调 core；core 通过 `{id,ok,result/error}` 回应；core 发 `{type:'event',event,data}` 推事件。
- core → main 的宿主请求：`{type:'host', requestId, action, ...}`（如 `ensure` / `visible` / `clearPartition`），主进程回 `{type:'hostResult', requestId, ok, result}`。
- renderer ⇄ core：`window.cp.call(method, params)` 经 `cp:call` IPC 转发；core 事件经 `cp:event` 推给 React。
- CDP 端口同时供 core 接管宿主窗口和 E2E 自动化。线上默认让 Chromium 使用随机空闲端口并写入 `%APPDATA%\xiaofeiyu\DevToolsActivePort`，主进程等端口文件出现后再把实际端口通过 `CP_CDP_PORT` 传给 core；自动化测试可用 `CP_REMOTE_DEBUG=9333` 固定端口，避免 9333 被其它软件占用时整个登录链路不可用。

### 宿主视图身份（重要）

所有宿主视图和界面在 `connectOverCDP()` 的同一个 BrowserContext 里都是 Page，顺序不可靠；`session.page()` 若取“最后一个非 file 页面”，多平台/多账号时会串到别人的窗口。

正确做法：

1. 创建宿主 WebContentsView 时传 `webPreferences.preload = host-preload.cjs`，用 `additionalArguments` 注入 `--cp-host-key=<platform>-<account>`；
2. preload 通过 `contextBridge` 暴露只读 `window.__cpHostKey`；
3. core 的 `BrowserSession.hostPages()` 用 `page.evaluate(() => window.__cpHostKey)` 找出自己的页面并缓存；找不到就轮询 15 秒后报 `NO_BROWSER`，绝不 `ctx.newPage()`（会在 Electron 里新开错窗口）。

### 宿主视图显示策略

- 宿主视图只有三种模式：`hidden` / `login` / `embed`，全部挂在主窗口或登录 BaseWindow 的 contentView 下，不再有独立刷课 BrowserWindow。
- 登录（任务外）：把同一个 WebContentsView 临时从主窗口摘下，挂到一个 1000×720 的无边框 BaseWindow，`focusable=true`，位置 `(120,120)`；缩放恢复 1.0。登录完成/会话关闭发 `visible:false` 时移回主窗口隐藏并销毁登录窗。
- 任务中人工验证：core 的 `ensure/visible` 消息带 `embedded:true`；主进程判断主窗口可见、未最小化且 `cp:activePlatform` 就是这个平台时，留在主窗口内显示（不弹 BaseWindow），由 TaskView 自动进入全屏、侧边栏收起，表单/验证码直接在刷课台里操作。主窗口隐藏/最小化或用户已切到别的平台时，自动回退到 1000×720 BaseWindow（登录窗保持 `loginVisible` + `skipTaskbar`）。
- 刷课：渲染进程把 `.task__video-card` 的 `getBoundingClientRect()`（**相对主窗口内容区**的 CSS 像素，不再加 `window.screenX/Y`）发给 `cp:hostBounds`；主进程把宿主视图挂到主窗口 contentView 并设置同样的局部矩形，然后做**整体缩放**：
  - 以 1280 CSS 像素宽为桌面逻辑视口：`zoom = cardWidth / 1280`，卡片因此呈现完整的 1280×720 页面版式，而不是 505 宽下的左上角裁切；
  - 卡片 CSS 固定 16:9 且最大 533.33×300，保证逻辑高宽比稳定；`did-navigate` 后会重新套用当前模式的缩放（Chromium 缩放按源站记忆，不重套会在跨域跳转后丢失）；
  - 视图在 `hidden` 时 `setVisible(false)`；主窗口隐藏/最小化时作为子视图自动一起隐藏；切平台时旧 TaskView 的 effect cleanup 立即调 `hostBounds(null)`，实测约 140ms 内不可见。
  - 由于 WebContentsView 不受 DOM `overflow` 裁剪，TaskView 只在视频片完整落在 `.task` 滚动视口（且不出主窗口）时才发送矩形；打开日志并向下滚动、视频片被滚出视口时立即发送 `rect:null` 隐藏，滚回时再挂回，避免视图浮在日志 / 顶部区域。
- 登录模式优先：`hostBounds` 在 `mode==='login'` 时直接忽略，渲染层轮询不会把用户正在操作的登录窗抢回视频片。内嵌人工验证时 `mode` 仍是 `embed`，TaskView 继续发送**全屏视频片**矩形；`TaskView` 的 `humanHint` 不再停止发送矩形。
- 登录窗口：使用系统标题栏（可关闭），按当前显示器工作区选择内容尺寸并居中/夹紧到屏幕内；用户关闭登录窗时先在 `close` 事件里把宿主视图摘回主窗口隐藏区，再通知 core `session.cancelLogin` 取消等待。主界面等待登录时按钮变为「取消登录」，走同一个 `session.cancelLogin` RPC。
- 关闭弹窗遮挡：主窗口 `close` 触发关闭确认框、或按 `closeAction=tray` 隐藏到托盘前，先设置 `loginUiSuppressed` 并调用 `cancelAndHideLogins()`，销毁登录子窗口、隐藏宿主视图并取消所有在途登录；否则在途登录请求稍后发出的 `ensure` 还可能重新弹出登录窗。`cp:closeAnswer('cancel')`、托盘恢复、second-instance 和托盘点击会解除抑制，用户可重新登录。
- 登录检测与加载：`session.login` 先按当前 page 的 CDP 会话（`Network.getCookies`，只作用于该账号 partition）清理旧认证 Cookie，然后最多重试一次加载登录页；每 1.5 秒轮询 `adapter.auth({navigate:false})`。学习通只认当前分区里的 `_uid`/`SESSID`/`UID` Cookie，不要求页面离开 passport/OAuth 中转页；雨课堂直接在页面内请求课表接口，按 `status 200 + JSON + errcode 0` 判断，不因页面停在 `/web?...` 漏掉登录。登录成功后仍关闭窗口、用隐藏会话重新导航复核，再写账号表。
- 宿主页就绪：`connectElectronHost` 最多等待约 36 秒 CDP 连接；`resolveHostPage` 最多等 30 秒（每 4 秒重发一次隐藏 ensure）。
- 登录失败/超时：core 的 catch 必须发 `visible:false`，主进程销毁 BaseWindow 并把视图挂回主窗口隐藏，不留关不掉的白框；站点 `window.open` 仍由 `setWindowOpenHandler` 拦截（http(s) 在当前宿主页打开，记 `host popup`）。初始占位页仍为深色。
- 停止任务/会话关闭只发 `visible:false` 隐藏视图，不销毁 page；`ctx.browser().close()` 在 Electron 上按连接断开处理。`flushSessions` 仍按 `hosts` 的 key 刷盘。
- 单实例：未拿到 `requestSingleInstanceLock()` 的进程直接退出，`whenReady` 里也绝不创建 core/窗口；第二个实例只负责唤醒已有窗口。
- 模态弹窗遮挡：`WebContentsView` 是原生子视图，永远在渲染层 DOM 之上。渲染层的 ModalObserver 发现 `.modal` 出现时通过 `cp:setHostsSuppressed` 通知主进程收起 `embed` 视图；主进程在抑制期间忽略非空 `hostBounds`，弹窗关闭后由 TaskView 的轮询把视图按原矩形重新挂回。`askCloseViaRenderer` 在发送 `closeAsk` 前也会立即抑制一次，避免第一帧重叠。
- 隐藏 / 最小化时关闭：主窗口 `close` 事件在 `closeAction === 'ask'` 且检测到 `!win.isVisible() || win.isMinimized()` 时，先 `restore/show/focus`，再走 `askCloseViaRenderer()` 弹出关闭方式选择框；`quit` / `tray` 设置仍按各自行为处理。

## 三、内置浏览器

- 只有一个引擎：Electron 自带 Chromium（带 H.264/AAC，由 Electron 版本决定）；不再检测系统 Chrome/Edge，不再提供引擎/代理/登录态迁移开关。
- 每个账号的登录态存在 `%APPDATA%\xiaofeiyu\Partitions\<platform>-<account>`。
- 页面注入（context 级）：`navigator.webdriver` 去掉，`document.hidden` / `visibilityState` 固定为可见，`window.focus` 置空，`alert/confirm/prompt` 吞掉；每个 page 设 `Emulation.setFocusEmulationEnabled`。
- 登录流程：`session.login` 用可见会话打开 `loginUrl`；轮询 URL 与适配器 `auth()`；成功后释放可见会话，再用同一 partition 后台复核一次（防止 cookie 没落盘），写 `authStore` 并发 `auth.done`。
- 退出账号：`session.logout` 先释放会话，再 `hostBridge.callHost('clearPartition', scope:'all')`，主进程用 Electron `session.fromPartition().clearStorageData()` + `clearCache()`；成功后删账号记录与课表缓存。旧代码删 `profiles/.../Cookies` 的方式已废弃。
- 清缓存：`session.clearCache` 只清 `clearCache()`，保留 Cookies / LocalStorage。
- 登录态持久化：主进程在宿主分区创建时监听 `cookies.on('changed')`，把 `session` Cookie 用同一个 name/value/domain/path 写成 30 天过期的持久 Cookie；退出前 `flushSessions` 会再对全部分区做一次转换，并调用 `cookies.flushStore()`。学习通的登录 session cookie 因此可以在重启后保留；值不写入日志。
- 多账号：`authStore` 管理 active id 与名称；`catalogFile(platform, account)` 每账号一份；`TaskView` 必须把 `states[platform].activeAccount` 传给 `hostBounds`，否则非 default 账号的视图会对不上。
- 宿主页生命周期：Electron 里一个账号只有一个宿主 BrowserWindow，**关闭 page 等于关闭整个窗口**。core 的适配器/服务禁止对宿主 page 调 `page.close()`，改用 `session.releasePage()`；扫描缓存、进度同步、估算共用宿主页时必须走平台操作队列。

### 平台操作队列（`platformOps.ts`）

- `opKey(platform, account)` 粒度的串行队列：同平台/同账号的 list、estimate、sync、login 串行，不同平台并行。
- `bumpEpoch(opKey)`：用户发起登录/刷新/估算/开始任务时作废同平台正在跑的长时间后台操作（进度同步、估算），循环里检查 `epochOf(opKey)` 后尽快让位。
- `queueIdle(opKey)`：登出、切换账号、清缓存、关闭平台前等待队列清空，防止后台任务操作旧账号或旧 page。

### 选课时长估算

- core `task.estimate`：按 `platform|account|排序后的课程id集合` 缓存 20 秒并合并同一 key 的并发请求；每次估算也在平台队列中执行，可被新的用户操作打断。
- renderer `usePlatformEstimate` 分别给学习通/雨课堂各跑一份（防抖 900ms）：切到另一个平台不会取消请求，结果回写对应平台；切回来直接显示，不再重复扫描。
- 开始刷课前不再等待全局 `estimateChain`，只等当前平台的操作收尾。

## 四、课表与扫描

- 课表优先：登录成功 → `catalog.list` 拉列表 → 读写 `catalog/<platform>-<account>.json`（老缓存 `catalog/<platform>.json` 仅作 default 账号的回退）。
- 学习通 `scanChaoxing`：章节 HTML 解析出 todo 知识点后，`fetchAttachments` 通过 `mapLimit(todo, 4, ...)` 并发取 cards；结果按输入顺序产出，计划顺序不变。`NODE_OVERHEAD_SEC` 等估算规则保持原样。
- 雨课堂 `scanYuketang`：一次拉章节/叶子进度，预计时长按 `estimateSeconds` 计算。
- 学习通常见限制：`cards` 的 `property.rt` 存在 → 最高 2x；否则尝试 4x/16x 阶梯。作业/测验标题按 `SKIP_TITLE` 跳过。
- 选课搜索：`filterCourses(courses, query)` 放在 `packages/shared`；按空白分词、全部词都命中课程名/教师/课程 id 才显示（不区分大小写）。`PlatformView` 只负责本地过滤和展示，搜索时「全选结果」只操作 `visibleCourses` 的 id；切换平台时清空 query。

## 五、任务引擎

```
StartTask -> 取同平台槽（防重入）-> bumpEpoch + queueIdle -> acquire 会话 -> auth 检查
  -> state=running -> runLoop(逐课程、逐知识点) -> 收尾自检 -> done/failed
  running --pause--> paused（abort；宿主视图仍由 TaskView 贴回）
  running --检测到用户正在使用--> paused(remote-use) -> 15/30/60 分钟自动尝试继续；手动继续立即恢复
  paused  --resume-> running（重扫进度）
  running/paused --stop--> stopping -> idle
```

- 学习通与雨课堂各有一个槽，互不阻塞；同平台任务串行。
- `task.plan`：本次要扫描的知识点全集；`task.progress`：当前知识点 + 视频 currentTime/duration/rate，并额外带 `courseDone/courseTotal`（当前平台课程总任务点进度）、`coursePlanDone/coursePlanTotal`（本课程在本次任务中的知识点进度）、`courseIndex/courseCount`。每进入一门课先发一次 progress（不等第一个节点完成），`finishNode` 成功时按新增认可的 video/doc 数更新 `courseDone`；顶部标题、底部信息、本门课卡片都读这一组字段，切换课程时三处同步改变。
- `TaskView` 不再有截图/悬浮窗：`.task__video-card` 是主窗口里的占位矩形，宿主视图挂同一矩形并整体缩放；视频控制条和进度条仍是渲染层 DOM。
- 学习通播放中每 4 秒用 `fetchNodeStatus` 回查当前 video 的 `isPassed`；降速重刷时如果上次高倍速累计的观看时长已经让任务点完成，`playVideo` 暂停并返回 `mid-complete`，跳过收尾等待，直接处理下一个视频/知识点。查询失败或超时 4 秒就继续播放，不影响正常收尾的 cards 复核。
- 高倍速卡顿恢复：`playVideo` 每秒采样 `video.currentTime` 并带 3 秒超时；页面连续 15 秒没有采样响应直接判 `stalled`。16x/8x 位置 6 秒未推进（4x 为 10 秒）时，`nextStallRecovery` 依次给出 `hold`（暂停 2 秒让缓冲追上后继续原速）、`nudge`（轻推 `currentTime += 0.05` 唤醒解码器）、`stop`（共约 18/30 秒仍无效，返回 `stalled` 交给外层 16→8→4→2 降速重试）；位置一推进就重置恢复阶段；2x/1x 仍使用原来的 90 秒无进展阈值。
- 手动跳转：`StartOptions.startAt` 指定目标课程+知识点；`task.jump` 让当前循环以 `st.jumping=true` 停下（状态保持 stopping，界面不闪回选课），随后以 `startAt` 重新 `startTask`，`runLoop` 强制重扫并用 `resolvePlanStart` 计算前缀跳过集合、目标课程执行后缀。`TaskPlanEvent.nodes` 带 `courseId/courseName`；被跳过的前缀节点发 `task.node { skipped:true }`，不计入预计剩余；目标课程 runner 用 `onlyKeys` 只跑目标后缀。`startAt.reason` 区分 `manual`（用户点击跳转，前缀记入 `manualSkipped`）和 `resume`（自动/手动暂停后续刷，前缀仍参加自检）。
- 自动让路：学习通 runner 在 `assertPageUsable`、`waitFrame`、`fetchChapterHtml` 轮询和 `playVideo` 每秒采样中检查主页面 URL；命中 `detect.chaoxing.com/api/monitor_temp` 或 `i.mooc.chaoxing.com/space/index` 抛 `CoreError('REMOTE_USE')`。任务层捕获后 `markRemoteYield`：设 `paused` + `pauseReason='remote-use'`、保存 `resumeAt`、abort 当前循环，不降速、不判失败、不走人工验证/自检；`startTask` finally 里 `scheduleRemoteResume` 安排 15 分钟起步的指数退避（最多 3 次），到点以 `startAt.reason='resume'` 重新进入当前节点；用户手动「继续」立即恢复并清零计数。设置 `autoResumeAfterUse=false` 时只暂停、不安排定时器，等手动继续。UI 状态事件新增 `pauseReason/autoResumeAt`，显示「检测到用户正在使用，暂停刷课，用户停止使用将自动继续刷课」。 v1.0.16 将设置行移到「设置 → 学习通」（`#settings-chaoxing`）；v1.0.17/18 将该行改为与倍速策略相同的 `<select>` 下拉（自动等待重试 / 只暂停手动继续），选项下说明精简为四行用户可读文字；学习通课程页 RunPanel 在倍速下拉/开始刷课左侧也有同款下拉，onChange 直接 `updateSetting({ autoResumeAfterUse })`，与设置同步；confirmStart 弹窗补充自动续刷说明及不要开 VPN 的提示；新装默认 `rateMode=2`，倍速 presets 为 [1,1.5,2,4,8,16]，1/1.5/2 带「保险」标签，0.75 已移除。
- 全量收尾自检：所有已选课程都重新审计（不再按 startAt 截断）。`manualSkipped`（仅用户手动跳转的前缀）不自动补刷，保留到完成报告；其余 pending 视频节点自动补刷最多两轮（2x），每轮后重查服务端。`auditPendingNodes` 用 `classifyPendingAttachments` 把未通过视频与纯作业/题目节点分开；纯作业/题目只计入 `otherPendingCount`，不计入失败也不自动补刷。`taskState` 完成事件带 `manualSkipped/failedNodes/selfCheckFixed/selfCheckError/otherPendingCount`；完成弹窗显示失败、手动跳过和作业/题目数量，提供 `task.retrySkipped` 一键补刷（把跳过节点从 manualSkipped 移除后作为普通节点重刷）或直接确认完成。
- 任务点跳过缓存（v1.0.15）：`taskSkipCache.ts` 把“视频/文档/PPT 等非题目内容已通过、但还有作业/题目未做”的知识点按 platform+account+courseId+key 写入 `runtime/task-skip-cache.json`，TTL 7 天。记录时机：Chaoxing `onNodeFinished` 中 result.ok && result.work && (videos>0||docs>0)（已经完成的节点在 `shouldSkipNodeAsDone` 早退时也补 `work` 标记）；自检 `auditPendingNodes.cacheWorkKeys` 再兜底记录。下次 `runLoop` 扫描完成后、计算 plan/total 前按缓存 key 过滤，自检 audit 结果同样过滤掉缓存 key。缓存文件位于 runtime，不属于浏览器缓存；主进程自动/手动浏览器缓存清理只调用 `pruneTaskSkipCache()` 删除过期项，停止后清缓存只做 `ses.clearCache()`，都不删除有效记录。
- 暂停/终止/切平台/最小化都要保持“宿主视图跟得上”的约定；任何改动都要重新跑多账号 + 双平台 E2E。
- 开始刷课按钮左侧的倍速下拉**只对学习通显示**（自动 / 1x 保险 / 1.5x 保险 / 2x 保险 / 4x / 8x / 16x / 设置里的自定义值；新装默认 2x，0.75x 已移除），与设置持久化的 `rateMode` 是同一个值；只影响下一轮任务的初始最高倍速。雨课堂按原心跳方式，不显示倍速下拉，设置页也明确标注不参与倍速。
- 任务循环对异常做分会话处理：页面被关闭/崩溃（`NO_BROWSER`）先释放再重建宿主视图；登录态失效/验证码（`CAPTCHA`/`NEED_LOGIN`）自动进入 TaskView 全屏（`task--fullscreen`），同时按上面的条件内嵌显示或回退 1000×720 BaseWindow，页面离开登录/验证状态后自动重新入队继续；`humanHint` 清空（节点成功）后自动退出全屏、恢复侧边栏。手动全屏按钮只切换 TaskView 布局并同时收起 Sidebar（通过 `settings.sidebarCollapsed || taskFullscreenForActive`），不改写用户的侧边栏持久化设置。
- 主进程任务栏图标：`app.setAppUserModelId('com.xiaofeiyu.shuake')`；`applyTaskbarIdentity()` 设置 `win.setIcon(ico)`，打包版再调用 `win.setAppDetails({appId, appIconPath, appIconIndex, relaunchCommand})`（创建窗口和 `ready-to-show` 各一次，便携版 relaunch 命令优先用 `PORTABLE_EXECUTABLE_FILE`）。Windows 任务栏按 AppUserModelID 分组时会优先使用开始菜单里同 AppID 的快捷方式图标/名称；开发期曾生成一个指向 `electron.exe` 的 `Electron.lnk`，导致任务栏继续显示 Electron 默认图标，删除该快捷方式后恢复正常。现在开发态不调用 `setAppDetails`，避免再次生成 Electron 快捷方式；登录 BaseWindow 另设 `icon` 并强制 `setSkipTaskbar(true)`。
- 桌面快捷方式：主进程 `cp:createDesktopShortcut` 调用 `shell.writeShortcutLink` 写入桌面 `小肥鱼刷课.lnk`；打包版目标优先取 `PORTABLE_EXECUTABLE_FILE`（原始便携版 exe），没有时取 `process.execPath`，并带 `icon.ico` 与 `appUserModelId`。已有同名快捷方式时用 `replace` 更新；渲染层只在用户点击设置页按钮时触发，绝不在下载或启动时自动创建。
- 学习通每门课独立计算 `courseRate`：`startRateFor(opts)` 取初始最高速，`nextCourseRate()` 实现 16/8/4x → 2x → 1x；下一个课程重新取初始最高速。
- 收尾自检补刷同样应用 `maxPerCourse`（测试/限额用），不会无限补刷。
- 学习通任务判定和跳过规则集中在 `isAttachmentDone` / `shouldSkipNodeAsDone` / `decideNodeOutcome`，供单测覆盖：`isPassed`+98% `playTime` 才算完成；只剩视频/作业的完整章节跳过；只有文档/PPT也算成功；作业残留不算成功。

## 六、受控更新

1. `app.checkUpdate` 读 `https://api.github.com/repos/Fuldili/xiaofeiyu-shuake/releases/latest`（可用 `CP_UPDATE_API` 指向测试夹具），返回 `current/latest/hasUpdate/url/notes/assets/asset`；资产选择优先 exe，其次 zip，并保留 GitHub 的 `digest: sha256:...`。
2. UI 设置页有「自动更新」开关（默认开）：打开时启动 6 秒后只查版本；手动则点「版本更新 → 检查更新」。无论哪条路径，发现新版只弹窗，不自动下载。
3. 用户在弹窗点「下载并安装」才调用 `window.cp.updateDownload(asset)`。主进程 `update-main.cjs` 用 `net.fetch` 流式下载到 `%TEMP%/xiaofeiyu-update`，发 `cp:updateProgress`；校验 Content-Length/asset.size、SHA256（若提供）、zip 用 PowerShell 解压取最大 exe、验证 MZ 头。
4. 下载成功后 `window.cp.updateInstall({filePath})`：仅打包版可用；拒绝开发模式；确认路径在临时目录内；检查目标目录可写。
5. 替换：通过同步启动器（`execFileSync('powershell.exe', ['-EncodedCommand', ...])` → `Start-Process powershell.exe -ArgumentList ...`）拉起 `update-install.ps1`；不要用 `spawn(detached:true)`（本机实测不会执行），也不要直接挂 `-WindowStyle Hidden`。脚本等旧 Electron pid 和便携壳 parent pid 退出，备份当前 exe 到 `.bak`，重试复制新 exe，启动新版并等 8 秒；启动失败/退出码非 0 则从 `.bak` 恢复并重启。主进程 500ms 后 `hardQuit('update install')`。
6. 已知边界：没有代码签名；防杀软误报仍需发布侧处理。更新成功后 `.bak` 保留供手动回滚。

## 七、数据目录

```
%APPDATA%\xiaofeiyu\
├─ Partitions\<platform>-<account>\  内置浏览器存储：cookie/IndexedDB 等登录数据 + Cache/Code Cache 等可重建缓存
├─ catalog\<platform>-<account>.json 课表缓存
├─ runtime\auth.json                账号记录
├─ runtime\task-skip-cache.json      任务点跳过缓存（7 天；不是浏览器缓存）
├─ logs\YYYY-MM-DD.log               内核 NDJSON 日志；main.log 主进程日志
├─ settings.json                     界面与刷课偏好（不含 browserEngine/browserProxy）
├─ theme.json / theme.css            外观
└─ logs\diagnostics（按需导出）       诊断 zip
```

没有上传逻辑；删掉这个目录 = 彻底登出并清空全部本地痕迹。

### 存储体积与自动清理

- 体积大头是 `Partitions/<platform>-<account>/Cache`（网页/视频 HTTP 缓存）与 `Code Cache`（V8 代码缓存），每个账号分区各一份；其次是 `logs` 和根部的 GPU/Shader 缓存。旧本机备份实测约 608 MiB：Partitions 542 MiB（雨课堂单分区 Cache 247 MiB + Code Cache 164 MiB；学习通 120 MiB）、logs 52 MiB、GPU/Shader 约 14 MiB。
- `main.cjs` 的 `clearBrowserCaches()` 枚举 `Partitions` 目录 + hosts/已监听分区，对 `session.defaultSession` 与每个 `persist:<key>` 调用 `clearCache()`、`clearCodeCaches({})`、`clearStorageData({storages:['shadercache','cachestorage']})`、`clearSharedDictionaryCache()`、`clearHostResolverCache()`。它不删除 `logs/`、`runtime/auth.json`、`catalog/`、`settings.json`、`theme.*`，也不清理 Cookie/LocalStorage/IndexedDB；`runCacheClean` 另外只裁剪 `runtime/task-skip-cache.json` 中超过 7 天的过期项，保留有效跳过记录。
- 设置 `cacheCleanDays` 默认 7（可 0/3/7/14/30），`lastCacheCleanAt` 记录上次清理；启动 60 秒后检查一次，之后每小时检查，到期才清；刷课（running/paused/stopping）或登录窗打开中会跳过，等下一轮。`CP_DISABLE_CACHE_AUTO=1` 可关闭自动调度（测试用）。
- `cp:clearCaches` 供设置页「立即清理」调用，返回 `freedBytes`；同样写 `lastCacheCleanAt`。

### 一键卸载

- `uninstall-main.cjs` 的 `buildUninstallScript()` 生成 PowerShell 脚本并写入带 BOM 的临时 `.ps1`，通过同步启动器 + `Start-Process` 脱离 Electron 进程树；脚本等待当前 pid 退出后删除：程序文件（若目标目录同时是 `resources/app/package.json` 名为 `xiaofeiyu` 的完整安装目录，则删整个目录）、`DATA_DIR`、桌面 `小肥鱼刷课.lnk`（仅在快捷方式 TargetPath 叶名为 `XiaoFeiYu.exe` 时）；日志写 `%TEMP%/xiaofeiyu-uninstall.log`，完成后用 WScript.Shell Popup 提示。开发模式拒绝执行。
- 设置页「卸载」面板的按钮先弹确认框，列出程序本体、数据目录和快捷方式；确认后调用 `cp:uninstall`，主进程 600ms 后 `hardQuit('uninstall')`。

## 八、命令行与测试

- `node packages/core/dist/cli.js ...` 可单独跑纯 core 逻辑（如 doctor / app.info），但任何会操作内置浏览器的命令（catalog/login/run/login 等）需要桌面客户端正在运行，因为宿主窗口由 Electron 主进程创建，core 通过 CDP 连接它。
- `pnpm typecheck`：shared/core/desktop 类型检查。
- `pnpm test`：编译 core 后跑 Node 原生单测（并发助手、更新 URL 白名单、MZ 头、zip 查找 exe）。
- 发布前手工 E2E 清单见 `docs/HANDOFF-刷课.md`；至少覆盖：实时画面坐标、隐藏/停止、多账号、双平台登录窗口不串台、退出后重新登录无白屏、更新下载校验与安装重启。

## 九、已经删除的旧设计（避免误用）

- 系统 Chrome/Edge 查找、`CP_CHROME_PATH`、`browser/locate.ts`、`config.ts` 代理模式。
- 独立 Chrome 的屏外窗口 / `Browser.setWindowBounds` / profile 锁 / killByProfileDir。
- 登录态 Cookie 导入 / 导出 / `cp:importCookies` / `auth.exportCookies`。
- 系统浏览器登录态目录 `profiles\` 的所有读写逻辑。
- 定时截屏帧事件 `task.frame` / `TaskFrameEvent` / `captureJpeg`。

旧文档里若还提到这些，均为历史内容。
