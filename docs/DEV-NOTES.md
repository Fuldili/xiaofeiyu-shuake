# 开发笔记 / 环境坑

> 这些是 M0 搭建过程中真实踩到的，不是理论。
>
> **历史说明（2026-12-14）**：下面涉及系统 Chrome/Edge、`profiles/`、登录态迁移、`browserEngine`、`CP_CHROME_PATH` 的段落都是旧引擎时代的记录，现已废弃；当前架构以 `docs/ARCHITECTURE.md` 为准。第 38 节起是内置浏览器收尾阶段的新坑。
>
> **当前版本说明（2026-12-19）**：当前发布版本为 v1.0.18；v1.0.9–v1.0.18 的登录修复、搜索/跳转、缓存清理、自检、自动让路与倍速设置等变更见第 57–66 节。第 1–55 节中的旧引擎/旧功能描述仅作历史记录。

## 1. pnpm 10+ 默认不跑依赖的构建脚本

表现：`electron` 装上了，但 `node_modules/electron/dist/electron.exe` 不存在，启动报 "Electron failed to install correctly"。

处理：在本仓库的 `pnpm-workspace.yaml` 里放开（已经写好了）：

```yaml
onlyBuiltDependencies:
  - electron
```

已经装坏的话，直接手动补：

```powershell
cd packages/desktop/node_modules/electron
$env:ELECTRON_MIRROR='https://npmmirror.com/mirrors/electron/'
node install.js
```

## 2. ELECTRON_RUN_AS_NODE 会污染子进程

如果终端本身是从某个 Electron 应用里起的（比如 DSH 自己的控制台），环境里可能带着 `ELECTRON_RUN_AS_NODE=1`。
这时 `electron .` 会退化成 `node .`，主进程第一行 `require('electron')` 拿到的 `app` 就是 undefined。

处理：`dev.mjs` 里 spawn electron 前已经 `delete env.ELECTRON_RUN_AS_NODE`。
反过来，**core 子进程是我们主动设成 1 的**，那是特性不是 bug —— 用它复用 Electron 自带的 Node。

## 3. 复用旧的浏览器 profile

之前 `chaoxing/profile`、`yuketang/profile` 里有登录态。新客户端的数据目录是
`%APPDATA%\xiaofeiyu\profiles\<platform>\default`，不想重新扫码的话做一个目录联接：

```powershell
$root = Join-Path $env:APPDATA 'xiaofeiyu\profiles'
New-Item -ItemType Directory -Force -Path "$root\chaoxing" | Out-Null
cmd /c mklink /J "$root\chaoxing\default" "<PATH>"
```

雨课堂同理。注意 Chrome 的 cookie 用 DPAPI 加密，跟 Windows 用户绑定 —— 同一台机器同一用户下搬目录是有效的，换机无效。

## 4. 学习通换了首页

2026-12 起 `i.chaoxing.com` 落到「学工一体化平台」SPA（`/base`），iframe 里只有课表，没有课程卡片，点「课程」也不会跳走。
老的 `a[href*=stucoursemiddle]` 抓取在这页上是 0 命中。

现在直接打列表页：

```
https://mooc1.chaoxing.com/visit/courselistdata?courseType=1&courseFolderId=0&baseEducation=0&superstarClass=0&source=0&student=1
```

返回 169 个 `stucoursemiddle` 链接 / 76 门课。链接形如
`/mooc-ans/visit/stucoursemiddle?courseid=X&clazzid=Y&vc=1&cpi=Z` ——
**参数顺序和中间多出来的 `vc=1` 会变，必须用 URLSearchParams 解析，别写死正则。**

另外：这个列表页只给「开课时间」，不给任务点进度。进度要等进课程页读 cards（M1）。

## 5. 雨课堂课表有现成接口

未登录时 `GET /v2/api/web/courses/list` 返回 `401 {"errcode":401002,"errmsg":"Cookie has no sessionid"}`。
登录后同接口就是课表，不用抠 DOM。未登录还会被重定向到
`https://www.yuketang.cn/web?next=/v2/web/index&type=3`（扫码登录页），`isLoginUrl` 就是照这个写的。

当前这台机器的雨课堂 profile 已经过期（`Cookie has no sessionid`），需要在界面里重新扫码。

## 6. 自测方式（不开眼睛也能验）

```powershell
# 让主进程开 CDP 端口，然后用 playwright connectOverCDP 接管界面
$env:CP_REMOTE_DEBUG='9222'; pnpm -F @cp/desktop start
```

CLI 侧不需要界面：

```
pnpm cli doctor
pnpm cli catalog chaoxing
```

## 7. 已知限制（M0）

- 学习通课表没有任务点进度（列表页不给），预计时长待 M1。
- 雨课堂课表接口的字段结构还没在有登录态的情况下核对过，`pickCourses` 用的是深度扫描兜底。
- 只做了 Windows 路径与进程收割；macOS 要另行实现 `killByProfileDir`。

## 8. 任务栏被反复拉起（已解决）

**现象**：任务栏设成自动隐藏，刷课时 Chrome 图标一直闪，把任务栏反复顶出来。

**原因**：窗口虽然被挪到 `(-32000,-32000)`，但它仍然是一个「可见窗口」。课程页/播放器会调
`window.focus()` 把自己抢到前台，Windows 在自动隐藏模式下每次激活都会把任务栏滑出来。

**处理（两层）**：

1. 注入脚本里直接掐掉抢焦点的入口：
   ```js
   window.focus = () => {};
   document.hasFocus = () => true;
   window.alert = () => {}; window.confirm = () => false; window.prompt = () => null;
   ```
2. `run` 默认 **headless**：根本没有窗口，也就没有任务栏图标。要观察过程才加 `--visible`。

headless 已验证可用（2026-12-03）：

| 检查 | 结果 |
|---|---|
| H.264 解码 | `duration = 502.442`，`readyState = 4` |
| 实际播放 | 75 秒后 `currentTime = 75`（1x） |
| 进度上报 | 抓到 2 次 `multimedia/log`：`playingTime=0,isdrag=3` → `playingTime=56,isdrag=0` |

## 9. 视频 duration 一直是 NaN / error=4（本地代理导致）

**现象**：`<video>` 元素存在，但 `duration` 为空、`readyState=0`、`video.error.code=4`，
播放器弹「该视频格式不支持」；而同一个 URL 用 curl 拉是 `206 video/mp4`。

**根因**：本机开着 TUN 模式的代理，`s2.cldisk.com` 被解析到 fake-ip `198.18.0.49`。
Chrome 的 **Local Network Access / Private Network Access** 会把「公开站点 → 198.18.0.0/15」
的子资源请求拦掉，报 `net::ERR_FAILED`，媒体元素只能落到 error 4。

**处理**：启动参数里把这些检查关掉（已经写进 `session.ts`）：

```
--disable-features=CalculateNativeWinOcclusion,LocalNetworkAccessChecks,PrivateNetworkAccessChecks,BlockInsecurePrivateNetworkRequests
```

验证方法：加 `--disable-web-security` 能放行 → 说明是策略拦截而不是网络不通；再用
`--host-resolver-rules` 强制解析到同一个 IP 仍然失败，就可以排除 DNS。

## 10. 断网时不要死等

一集 998 秒的视频卡在第 14 秒、网络断了，老逻辑会等满 `--stall=420` 才放弃。
现在加了一条：**播放位置 90 秒不推进就判定卡死**，并且自动重试一次（隔 5 秒）。
日志里会看到 `播放位置 14s 已经 90s 没动，判定卡死`。

## 11. 登录和刷课不能共用一个浏览器实例

`headless` 是 Chromium 的启动参数，**不能动态切换**。所以：

```
点登录 → pool.acquire(visible:true, headless:false) → 用户扫码
      → 成功后 pool.release()（关浏览器，cookie 落盘）
点开始 → pool.acquire(headless:true) → 同一个 profile，cookie 已经在
```

实测（2026-12-03）：headed 关掉后连续 4 次 headless 开关，`auth()` 全部返回 true，
没有锁文件残留，也没有残留 chrome 进程。

## 12. 预估时长：用 cards 接口预扫，别进页面

进一个知识点要 15 秒，30 个就是 7 分半。直接打接口：

```
GET https://mooc1.chaoxing.com/mooc-ans/knowledge/cards
    ?clazzid=X&courseid=Y&knowledgeid=KN&num=0&ut=s&cpi=Z
    &v=2025-0424-1038-3&mooc2=1&isMicroCourse=false&editorPreview=0
```

返回体里 `mArg = {...};` 就是任务点信息，解析出 `attDuration` / `playTime` / `property.rt`，
一个 50~200ms。30 个知识点约 3 秒。

三个坑：

1. **必须用 Node 侧的 `ctx.request.get`**。在 `page.evaluate` 里 `fetch` 会因为页面在
   `mooc2-ans.chaoxing.com`、接口在 `mooc1.chaoxing.com` 被跨域拦掉。
2. `v=` 参数是前端版本号，改版会变；代码里带一个「去掉 v 再试一次」的兜底。
3. **预估和开跑必须串行**。两者共用同一个 profile 的浏览器，预估的 `finally` 里会
   `pool.release()`——如果此时刷课已经起来了，浏览器会被它关掉，表现为「点了开始没反应」。

## 13. 课表默认不勾选

学习通课表接口不返回每门课的任务点进度（只有开课时间），如果按「未完成的全选」，
76 门课全被勾上，进入页面就会对 76 门课逐个预扫描。

现在默认只自动勾「有进度数据且没刷完」的课；学习通没有进度数据 → 默认 0 门，
由用户自己点。另外预估加了 `>3 门就不估` 的上限。

## 14. 打包（electron-builder）踩的坑

### 14.1 electron-builder 会把子目录的 node_modules 剔掉

core 原来 `require('@cp/shared')`，打包后一律 `MODULE_NOT_FOUND`：

```
Error: Cannot find module '@cp/shared'
requireStack: [...\resources\app\core\rpc\server.js]
```

因为 electron-builder 只打包 `package.json` 里声明过的依赖，而且会把 `core/node_modules`
当成多余文件。`includeSubNodeModules` 在 v26 的 schema 里已经没了。

**解法**：用 esbuild 把 core 打成单文件（`@cp/shared` 直接内联），
只有 `playwright-core` 留成 external。`scripts/build-app.mjs` 里 20 行搞定。

### 14.2 asar 关掉

core 是子进程，用 `ELECTRON_RUN_AS_NODE` 直接跑磁盘上的 `server.js`。
塞进 asar 之后能不能 require 到是玄学，`asar: false` 最省心。

### 14.3 本机网络拿不到 NSIS

`github.com` 和 `npmmirror.com` 在这台机器上都连不通（`curl` 直接 000），
electron-builder 的 portable 目标要下 NSIS/winCodeSign，会一直卡住。
所以这里只能出 `win-unpacked` + zip：

```bash
pnpm run dist     # 产出 XiaoFeiYu-0.1.0.exe（单文件 portable）
```

`signAndEditExecutable: false` 是为了不去下 rcedit —— 代价是 exe 保留 Electron 默认图标和版本信息。

### 14.4 路径

`app.getPath('userData')` 由主进程算好，通过 `CP_DATA_DIR` 传给 core；
core 里所有路径都从 `DATA_ROOT` 派生，没有硬编码盘符。
打包后用 `<PATH>` 验过：数据落在 `%APPDATA%\xiaofeiyu`。



## 15. 任务点不通过的真正原因（M4 关键发现）

现象：视频 `playTime` 已经等于 `attDuration`（100%），但 `isPassed` 一直是 `false`，
章节树里那个知识点也还是「待完成」。真实课程卡在 60/64 就是这个。

原因：我们的播放循环在 `currentTime >= duration - 1` 就跳去下一个视频，
**早了 1 秒**。播放器没走到真正的 `ended`，就不会发最后那条 `isdrag=4` 的收尾上报，
服务端只记 playTime、不给通过。

修法：到了结尾再等它自己 `ended`（最多 6 秒），然后多等 2.5 秒让上报发出去。
改完真实课程 60/64 → **64/64**。

## 16. 图标：GIF → ICO 不装 PIL

`scripts/make-icon.mjs` 的做法：

1. Playwright 开一个 `http://127.0.0.1/`（route 兜一个空页面）——**必须是 secure context**，
   否则 `ImageDecoder`（WebCodecs）在 `about:blank` 上是 undefined。
2. `new ImageDecoder({ data, type: 'image/gif' })` 逐帧解码，按 alpha/方差挑一帧。
3. `OffscreenCanvas` 缩放到 16/32/48/256，16-48 存成 32bpp DIB（带 AND mask），256 存 PNG。
4. 手写 ICONDIR + ICONDIRENTRY 拼成 `.ico`。

## 17. rcedit 和 NSIS 现在能下了

M3 时 `github.com` 连不上，portable 目标直接卡死。这次网络恢复后：
`nsis-3.0.4.1.7z` / `nsis-resources-3.4.1.7z` / `7zip-win-x64` 都下成功了，
单个 `XiaoFeiYu-0.1.0.exe`（107 MB）能正常产出，图标和版本信息也写进去了
（`signAndEditExecutable: false` 已删掉）。

**图标找不到的坑**：electron-builder 认的 `projectDir` 是仓库根（因为有 pnpm-lock），
`directories.buildResources` 相对它解析，写 `build` 会指向不存在的 `<repo>/build`。
正确写法是 `packages/desktop/build`。

## 18. 数据目录迁移

产品改名后 `userData` 从 `%APPDATA%\course-pilot` 变成 `%APPDATA%\xiaofeiyu`。
主进程启动时如果新目录不存在、旧目录存在，直接 `fs.renameSync` 搬过去，
登录态和课表缓存都还在。core 的 `paths.ts` 里也做了同样的事（命令行场景）。

## 19. 雨课堂接入（M5）

### 19.1 不能直接打接口

`/mooc-api/v1/lms/learn/course/{chapter,schedule}` 直接请求会返回
`{"msg":"XTBZ IS REQUIRED","error_code":40000}`——服务端要一个前端生成的 `XTBZ` 头。

所以只能"借页面之手"：打开分数页 `/v2/web/studentLog/{classroom}?university_id=..&platform_id=..&tab=student_school_report`，
监听页面自己发的 chapter / schedule 响应。这两个参数目前有默认值（不同学校/课程可能需要调整）。

### 19.2 新页面必须 bringToFront，否则不发心跳

实测同一个会话里：先开过别的页面（拉章节树）再开视频页，
**不调用 `page.bringToFront()` 时一条心跳都没有（0 条）；调用后有 6 条。**
headless 下也一样。

### 19.3 模板心跳是 `et:"loadstart"`，不是 `"heartbeat"`

页面刚打开时先发一条 `et: "loadstart"` 的批量心跳，里面就带 `cc`。
只按 `et === "heartbeat"` 过滤会一直等不到（第一次实现就栽在这）。
现在 `pickTemplate` 两种都认，优先 heartbeat。

### 19.4 测试数据的现实

这个账号有 31 门雨课堂课，但只有「某已完成课程」有视频任务点，而且 **108/108 全完成**。
已完成的视频页面不会自动播、也就不发 loadstart 心跳，**没法验证"发给待完成视频"这条链路**。

已验证的部分：
- 章节树 + schedule 解析（108 个 leaf，done 108）
- runCourse 在 0 待完成时干净退出
- 心跳模板抓取 + 批量发送：手工对一个已完成 leaf 发 12 条，**12/12 返回 200，2 批**

未验证：对方改校验、`cc` 变动态签名。真出问题就回退到"真实播放 + 倍速"。

### 19.5 每个视频的耗时

打开视频页 + 等模板（~9s，等不到会 play 一次、再不行 reload）+ 7 批心跳（每批 600ms）≈ **25~30 秒/视频**。
所以雨课堂的"预计时长"按 `视频数 × 28 秒` 算，不是按视频真实长度。

## 20. 雨课堂实测（M6）

在实测课程（classroomId `<CLASSROOM_ID>`，108 个视频、0 完成）上真跑了 2 个：

```
[1/2] 材料断裂韧性的研究背景 (已有 0.0%)
  时长 693s  cc=57710872..  sq=7  已有 0%
  上报 40/40 条，7 批，最后状态 200
[2/2] 5.1 线弹性条件下的断裂韧性（1） (已有 0.0%)
  时长 473s  cc=C935FCEA..  sq=7  已有 0%
  上报 40/40 条，7 批，最后状态 200

结果  成功 2  失败 0  用时 0m44s
```

复核：`视频=108 已完成=2 待完成=106`，两个 leaf 都是 100%。

**用时对比**：雨课堂 22 秒/视频（693 秒的片子），学习通同样长度的片子要 100 秒以上（真实播放 4x）。
快 4~5 倍，符合"不需要真实播放"的预期。

**仍然存在的小问题**：每个视频第一次打开页面时拿不到 loadstart 心跳，日志里会出现
`模板还没到，reload 一次`，reload 之后就正常。所以实际是 "打开 → 等 11 秒 → reload → 再等 ~9 秒"。
bringToFront 只能缓解，没根治。想优化可以改成"页面加载后立刻 play 一次"再等，但当前 22 秒/视频可以接受。

## 21. 字体没下载到 → CSS 兜底

得意黑（Smiley Sans）的 release 资产在 GitHub CDN 上，这台机器 `http=000` 拿不到，
也没有 Python/fonttools 做子集化。按简报的兜底方案处理：

```css
.brand__name {
  font-family: "Segoe UI Semibold", "Microsoft YaHei UI", ...;
  font-size: 21px;
  font-weight: 700;
  letter-spacing: 1.2px;
}
```

以后要加真字体：把 `.woff2` 丢进 `renderer/src/assets/`，在 styles.css 里 `@font-face` + 改
`.brand__name` 的 font-family 即可，不需要改别的。

## 22. 无边框标题栏

`titleBarStyle: 'hidden' + titleBarOverlay` 之后，网页内容会铺满整个窗口（含标题栏区域），
必须自己留一条可拖动区，否则窗口拖不动：

```css
.titlebar { position: fixed; top: 0; height: 44px; -webkit-app-region: drag; }
.app { margin-top: 44px; height: calc(100% - 44px); }
```

系统的最小化/最大化/关闭按钮由 overlay 画在最上层，仍然可点。

## 23. 外观 DIY 系统（M7）

`%APPDATA%\xiaofeiyu\theme.json` + `theme.css` 两个文件，主进程读、渲染进程应用：

```
theme.json → mergeTheme() → applyTheme()  // 写 CSS 变量到 documentElement
theme.css  → <style id="cp-custom-css">   // 原样注入
```

- 所有可视参数都走 CSS 变量（`--sidebar-w`、`--logo-size`、`--accent`…），改 JSON 就是改变量
- 只写想改的字段即可，其余回落默认值（`mergeTheme` 按 DEFAULT_THEME 的键逐个挑）
- 设置页「重新加载」= 重新读文件并应用，不用重启；「恢复默认」= 重写两个文件
- **BOM 坑**：记事本另存 UTF-8 会带 BOM，`JSON.parse` 直接抛。主进程读之前 `replace(/^\uFEFF/, '')`

## 24. 内核日志面板关不掉的修复

原因是面板 `left: 208px` 是写死的（侧边栏后来变 360），而且面板盖住了右下角的按钮。

修法：
- `left: var(--side-w)`，`.app:has(.sidebar--collapsed)` 时自动变 64
- 按钮 `z-index: 80` > 面板 `70`，所以按钮永远在面板上面，能再点一次关掉

## 25. 代理：让 Chrome 直连

```
--no-proxy-server
--proxy-bypass-list=*
```

实测刷课的 chrome.exe 命令行里能看到这两个参数。
**注意**：TUN 模式（虚拟网卡）不认这两个参数，它在网卡层拦截，只能让用户关 TUN。

## 26. 内置浏览器可行性验证（W3）

结论：**可行，而且比现在的方案更稳**。

做的实验（`_tmp/ebrowser/`）：

```
Electron 起一个 show:false 的 BrowserWindow
+ --remote-debugging-port=9555
→ playwright-core connectOverCDP('http://127.0.0.1:9555')
→ 页面里放一个本地 H.264 片（ffmpeg testsrc 生成）
```

实测输出：

```json
{"canH264":"probably","canAAC":"probably","duration":6,"readyState":4,"error":null}
{"rate":16,"t":6,"ended":true,"err":null}
```

也就是说：
- Electron 自带的 Chromium **支持 H.264 / AAC**（官方便携版就带专有编解码器）
- `playbackRate = 16` 正常
- **隐藏窗口（show:false）里视频照常解码播放**，screenshot 也能截
- 用 CDP 接管和接管系统 Chrome 完全一样的写法

迁移方案（如果要做）：
1. 主进程起一个隐藏 BrowserWindow，`session.fromPartition('persist:<platform>-<account>')` 天然隔离账号
2. core 不再 `chromium.launchPersistentContext`，改成 `connectOverCDP` 连这个窗口
3. 好处：不依赖用户装 Chrome、不怕 Chrome 大版本更新、体积不变（Electron 本来就在包里）
4. 代价：`session.ts` 要改约 200 行，还要回归 iframe 视频、截图、无痕切换

风险点：Electron 的 CDP 端点只有一个浏览上下文，多窗口/多账号要开多个 BrowserWindow + 多个调试端口，或者用 CDP 的 target 切换——这部分要额外验证。

## 27. W4 倍速阶梯（2026-12-11）

设置里的速度现在只是**最高速度**，运行时按「高 → 2x → 1x」阶梯自动降：

```
courseRate = 设置的数值（auto=16）
节点播完 → 回查 cards.isPassed
  没被认可 且 courseRate > 2  → courseRate = 2，本节点重刷
  还没被认可 且 courseRate = 2 → courseRate = 1，本节点重刷
  1x 仍不行 → 跳过该节点（多半是作业/题目任务点），继续下一章
```

- 降速状态是**每门课独立**的：runCourse 内部自己维护 courseRate，
  刷完 A 课（被压到 2x）再刷 B 课会重新从设置的上限开始
- 设置界面：下拉选「自动 / 自定义」，自定义是 1~16 的数字输入框
- 打包已改成完全离线（electronDist 指向本地 electron），没网也能出包

## 28. 内置浏览器方案（待实施）

已验证可行（见 §26）。落地分三步，每步都能单独回滚：

1. **宿主窗口**：主进程加 `--remote-debugging-port`，按 `platform-account`
   建隐藏 BrowserWindow（partition = `persist:<platform>-<account>`）
2. **core 接管**：session.ts 从 `chromium.launchPersistentContext` 换成
   `connectOverCDP`，页面按 partition 找；账号隔离交给 Chromium 的 partition
3. **交互模型**：
   - 刷课中：窗口隐藏，刷课台显示截图（现在的视频片）
   - 暂停：窗口显示并把鼠标事件放开，用户可手动点章节
   - 增加「选择章节」入口：暂停时在刷课台列出章节，点某个就把它插到计划最前面

开关：设置里加 `browserEngine`（chrome / electron），默认 chrome，
新引擎稳定后再翻默认值。

## 29. 托盘真凶（2026-12-11 第二次修）

现象：点×后进程不退出，托盘里也没有图标（卡死状态）。

根因：`win.on('close')` 里同步调 `dialog.showMessageBoxSync`，Windows 上返回值经常是 **-1**；
旧代码把 -1 落到最后一行 `win.hide()`，于是"点了退出却只是缩到托盘"。

第一次修（延迟 + 忽略 -1）反而更糟：-1 时直接 return，什么都不做 → 窗口关不掉、托盘也没建。

最终方案：**不用原生对话框**。
- 主进程 `close` → preventDefault → 发 `cp:closeAsk` 给渲染进程
- 渲染进程弹自己的 modal（取消 / 隐藏到托盘 / 退出程序）
- 选择结果通过 `cp:closeAnswer` 回给主进程 → hardQuit / hide
- 15 秒没回应就按退出处理，避免卡死

实测：点× → 应用内弹框 → 选「退出程序」→ 进程数 0。

## 30. 重复刷已看过的视频

两个原因：
1. 节点级：视频都已完成但还剩作业时，整节点跳过（已有）
2. 视频级：`attDuration` 和媒体真实时长常差零点几秒，按整数精确匹配会漏 →
   改成 **±2 秒容差**匹配已认可的视频，命中就跳过并打日志
   `这个视频服务端已认可（时长 245s），跳过`

## 31. 误报"浏览器已断开"（2026-12-11）

watcher 每 30 秒检查 `living.ctx.browser()`，之前只要`pool.get()`拿不到会话
（阶段切换时会释放会话）就会判定断开并重建。

改成：
- 没有会话 → 直接跳过，不算断开
- 连续 2 次判定断开才重建，第一次只记一条"连接有点异常，再确认一次"
- 重建日志区分"确实断开了"

## 32. 内置浏览器登录验证

`browserEngine=electron` 下调用 `session.login`：

```
host window created: chaoxing-default visible=true
core: 已接管内置浏览器（partition chaoxing-default）
CDP 页面: [界面, https://passport2.chaoxing.com/login]
```

也就是说内置引擎下会真的弹出可见窗口并加载登录页，用户在里面扫码即可。
登录态存在 Electron 的 partition 里（`persist:chaoxing-default`），与系统 Chrome 的 Cookie 互不影响。

## 33. 人工验证弹窗（模拟验证通过）

触发条件：任务异常信息命中 `验证码|captcha|antispider|人机|滑块`。
命中后：
1. `EV.taskHuman` 广播给界面
2. 把浏览器切成**可见窗口**（chrome 引擎会弹出一个真 Chrome，内置引擎会亮出宿主窗口）
3. 刷课台顶部显示橙色横幅

实测（用 CP_FORCE_HUMAN=1 模拟，测完已删）：

```
横幅: ["需要你处理：模拟：学习通要求输入验证码 —— 已打开浏览器窗口，处理完会自动继续"]
```

用户处理完后，任务的下一轮重试会继续；连续 3 次仍失败才彻底停下。

## 34. 内置浏览器（继续推进）

这一轮补齐的部分：

1. **页面隔离**：CDP 上下文里同时有应用自己的界面页（`file://…/index.html`）和宿主窗口页。
   `session.page()` / `newPage()` / `captureJpeg()` 都加了过滤（`hostPages()`），
   否则自动化会开到软件自己的界面上、截图会截到软件本身。
2. **生命周期**：内置引擎下 `close()` 只断开 CDP 并把窗口藏起来，**不销毁浏览器**
   （下一次会话直接复用，避免反复创建窗口）。
3. **显示/隐藏**：`setVisible()` 内置引擎走 IPC 让主进程 show/hide 宿主窗口，
   不再用 CDP 的 Browser.setWindowBounds。
4. **界面提示**：内置引擎下平台页头部会显示「内置浏览器 · 需单独登录一次」。

实测两种引擎的基础链路：

```
{"engine":"chrome","catalog":{"courses":76},"task":"started"}
{"engine":"electron","catalog":{"code":"NEED_LOGIN"},"task":"NEED_LOGIN"}
```

内置引擎返回 NEED_LOGIN 是预期的——它的 partition 还没有登录态，
点「登录」会弹出可见窗口让你扫码。

### 还差的

- 登录后完整刷一遍：需要真人在内置窗口里扫一次码，我这边没法代扫。
- 真·内嵌实时画面（BrowserView）：仍是 2 秒截图。

## 35. 内置引擎的两个致命问题（2026-12-11 修）

### ① 刷课直接崩溃

`runCourse` 每个节点结束会清理页面：

```js
for (const p of session.ctx.pages()) if (p !== mainPage) await p.close()
```

内置引擎下 `ctx.pages()` 里还有**软件自己的界面页**（`file://…/index.html`），
这一句直接把界面关掉 —— 表现就是"刷课失败还直接崩溃"。

修法：跳过 `file://` 页面。实测内置引擎起任务后界面仍然存活：

```
任务后界面存活: {"url":"renderer/dist/index.html","body":true}
```

### ② 关掉软件要重新登录

`hardQuit` 里是 `destroyHosts()` 之后立刻 `app.exit(0)`，
Chromium 没机会把 partition 的 Cookie 刷到磁盘。

修法：退出前先隐藏窗口 → `session.fromPartition('persist:…').flushStorageData()`
→ 再销毁窗口 → 再 exit。日志会打 `flushed sessions: <keys>`。

## 36. 登录态迁移（系统浏览器 → 内置浏览器）

结论：内置浏览器是独立 partition，登录态天然不共享。与其让用户重扫，
不如**把系统 Chrome 的 Cookie 导过去**。

实现：
1. `auth.exportCookies {platform}` —— core 用 `forceChrome` 起一次系统 Chrome 的会话，
   读 `ctx.cookies()`（注意：不能走内置引擎，否则读的是 partition 自己）
2. 渲染层把这个列表交给主进程 `cp:importCookies`
3. 主进程逐条 `session.fromPartition('persist:<platform>-<account>').cookies.set()`，
   然后 `flushStorageData()`

界面入口：设置 → 登录态迁移 → 「把系统浏览器的登录态导入内置浏览器」。

实测：点一次之后，内置引擎立刻能读到 **76 门学习通课程**（之前是 NEED_LOGIN）。

## 37. 内置引擎 404（雨课堂空白页）

Electron 默认 UA 带 `Electron/45.5.0`，雨课堂直接返回 404 → 空白页。
修法：`app.userAgentFallback` + 每个宿主窗口 `setUserAgent` 都换成正常 Chrome UA。

## 38. 工作区迁移后 pnpm 链接仍指向旧目录（2026-12-14）

表现：`pnpm run typecheck` 报 `packages/shared/node_modules/typescript/bin/tsc` 不存在；`node_modules` 里的 junction 指向已删除的 `D:\DSH_NO.2\...`。
处理：在项目根用 `CI=true pnpm install --frozen-lockfile` 重建依赖链接；不要手工改 node_modules。

## 39. 内置浏览器宿主窗口必须按身份选，不能取“最后一个 page”

所有宿主 BrowserWindow 在 `connectOverCDP()` 的同一个 BrowserContext 里；多平台/多账号时 `ctx.pages()` 的顺序不可靠，`session.page()` 取最后一个非 `file:` 页面会把雨课堂登录导航到学习通的宿主窗口，用户看到的就是 **雨课堂登录纯白框**。
修复：`host-preload.cjs` 通过 `additionalArguments` 给每个宿主窗口注入 `--cp-host-key=<platform>-<account>` 并用 contextBridge 暴露 `window.__cpHostKey`；core 的 `BrowserSession.hostPages()` 按 key 查找并缓存页面，找不到就轮询，禁止用 `ctx.newPage()` 兜底。
同时：新建宿主窗口也要设置 1000×720（之前只对“已存在的窗口”设了尺寸，首次登录仍是 640×360）。

## 40. 内置引擎的退出登录 / 清缓存仍删系统 profile

`session.logout` 和 `session.clearCache` 以前删 `%APPDATA%\xiaofeiyu\profiles\...`；内置引擎实际登录态在 `Partitions/<platform>-<account>`，导致“退出当前账号”之后点登录会自动用旧 Cookie 直接登回去。
修复：core 通过 hostBridge 发 `clearPartition` 给主进程，由 Electron `session.fromPartition('persist:...')` 执行 `clearStorageData()` / `clearCache()`；退出账号用 all，清缓存用 cache（保留登录）。

## 41. 更新替换脚本的启动方式

- Node 在 Windows 上 `spawn('powershell.exe', args, { detached: true, stdio: 'ignore', windowsHide: true })` 在这台机器上会导致 PowerShell 不执行脚本就退出（0）；`detached` 是元凶。
- `powershell.exe -WindowStyle Hidden -Command ...` 直接调用也可能挂起；不要把这个参数传给直接 spawn 的 powershell。
- 可用方案：主进程先用 `execFileSync('powershell.exe', ['-EncodedCommand', ...])` 同步起一个小启动器，启动器里 `Start-Process powershell.exe -ArgumentList <helper args> -WindowStyle Hidden`；Start-Process 拉起的子进程能跨父进程退出存活。
- 替换脚本等旧 Electron PID 和便携壳父 PID 都退出后再复制；备份 `.bak`，启动后等 8 秒，退出码非 0 则从 `.bak` 恢复再启动。

## 42. 更新包与校验

GitHub Release 资产有 `digest: sha256:...` 时一并校验；zip 包用 `Expand-Archive` 解到临时目录再取最大 exe，验证 MZ 头。下载路径只允许 github.com / objects.githubusercontent.com / release-assets.githubusercontent.com；测试时用 `CP_UPDATE_ALLOW_LOCAL=1` 放行回环地址。

## 43. 切平台时选课估算中断、切回重复扫描（2026-12-15）

- 根因一：Electron 下每个账号只有一个宿主 BrowserWindow；旧代码把宿主 page 当普通标签页频繁 `page.close()`（适配器、`syncProgress`、`listChapters`、`scanChaoxing`）。关 page 等于关窗口，后续操作被迫重建宿主窗口，扫描/登录看起来“断了”。现在统一改调 `session.releasePage()`（空操作），并在 `BrowserSession.resolveHostPage()` 里对被意外销毁的宿主窗口每 2 秒重发一次 `ensure` 自动补建。
- 根因二：`task.estimate` 原来共用一个全局 `estimateChain`，跨平台串行；UI 的估算 effect 只服务当前平台，切走时 `alive=false` 丢弃结果，切回又发一次。现在：
  - 新增 `packages/core/src/platformOps.ts`：`opKey(platform, account)` 粒度的串行队列 + `bumpEpoch/epochOf` 中断信号 + `queueIdle`。同平台账号内的登录、估算、进度同步、章节列表串行；不同平台互不阻塞。
  - `task.estimate` 按平台/账号/课程集缓存 20 秒、合并并发请求；运行在平台队列里，可被新的用户操作打断；`startTask` 不再等待全局 `estimateChain`。
  - renderer 增加 `usePlatformEstimate`，学习通/雨课堂各一份，只在“该平台选课 key / 平台任务状态”变化时防抖 900ms 请求，切平台不取消、结果回写对应平台。
  - `login/logout/switchAccount/clearCache/closePlatform` 和后台 `syncProgress` 协同队列：写操作前后 bump epoch / 等队列，长同步在循环课程之间让位。
- 实测：雨课堂选 1 门后立刻切学习通再切回，估算仍在后台完成并显示（43 个待完成知识点，预计 20 分钟）；连着切 6 次平台，结果不变、没有重扫、宿主窗口未重建。修掉 page.close 后，雨课堂进度同步 31 门课用 74 秒完成并更新 5 门（修复前 3.5 分钟、更新 0 门）。

## 44. 连续登录时的关不掉白框（2026-12-15）

- 已修掉几条会直接造成白框的路径：
  - 登录失败/超时的 catch 里现在释放会话并向主进程发 `visible:false` 隐藏宿主窗口；不再留下无边框、关不掉的等待窗口。
  - 宿主窗口不再被后台进度同步/估算的 `page.close()` 关掉（见第 43 节）。
  - 宿主 BrowserWindow 创建即设深色底色占位；站点 `window.open` 被 `setWindowOpenHandler` 拦截：http(s) 在当前宿主页打开，记 `host popup`，不再弹未托管窗口。
  - 主进程单实例锁加固：没拿到锁的进程在 `whenReady` 直接 return，不 spawn core、不创建窗口。
- 实测：学习通登录窗口等待期间再启动雨课堂登录（已有 cookie 自动成功），两个宿主窗口分别 `visible` 正常，无 `about:blank` 白页；学习通 3.5 秒超时后两个窗口都回到隐藏，任务状态不受影响。
- 注：修此问题时本机学习通登录态正好过期，扫码后可再跑一次“学习通扫码成功 → 立即登录雨课堂”的完整真人链路。

## 45. 开始刷课按钮左侧的倍速选择（2026-12-15）

- `RunPanel` 的「开始刷课」左侧加 `select.run__rate`：自动最高 / 1x / 2x / 4x / 8x / 16x；设置里已有自定义数值（如 5）会动态补进选项。
- 与 `settings.rateMode` 是同一个持久化值：`onRateMode` 调 `updateSetting({rateMode})`；设置页的数值框同步变化。`doStart` 仍把 `settings.rateMode` 传给 `task.start`，只影响下一轮任务的初始倍速。
- 实测：切到 4x 后设置页数字框变成 4，再切回自动最高，选择器恢复 `auto`；任务运行时该下拉为禁用状态。

## 46. 人工验证/浏览器异常自动处理（2026-12-15）

- 学习通/雨课堂适配器在页面落到登录/风控/验证页时抛 `CAPTCHA`/`NEED_LOGIN`；页面被关闭或崩溃时尽快抛 `NO_BROWSER`（包括等待循环内部，不再白等 24 秒）。
- 任务循环统一处理：
  - 开任务的初始课程扫描也纳入重试（最多 3 次），同样支持人工验证；任务中段的课程循环保持重试。
  - `NO_BROWSER`/一般错误：释放并重建会话，2 秒后重试（主进程 `ensure` 会自动重建被关掉的宿主窗口）。
  - `CAPTCHA`/`NEED_LOGIN`：把会话切成可见 1000×720，通过 `task.human` 发提示，每 2 秒检查页面是否离开登录/验证态，处理完自动重新切回后台并继续（最长等待 15 分钟）。
  - UI 在 `task.human` 收到原因时弹全局 toast，提示在另一个平台时也能看见；`TaskView` 显示提示条；人工等待期间渲染层暂停 400ms 的 `hostBounds` 贴片，避免把用户要操作的窗口抢回视频片。节点成功后再发空 reason 清掉提示。
- 实测（雨课堂真实账号）：
  - 强关任务宿主 page 后 4 秒内宿主窗口被重建，任务继续 running，待完成任务点数量正确推进。
  - 用路由把视频页替换成带“请完成验证”的测试页：约 30 秒后任务自动打开 1000×721 可视化窗口，UI 出现“需要你处理”；把页面导航回正常首页后，任务自动继续并在第一个视频成功后清除提示（实测 done 0 → 1，26 秒）。
  - 真实雨课堂任务点单节点跑通（待完成 43 → 37，单节点进度 done 1/38）。

## 47. 收尾自检单课程上限 & 单元测试（2026-12-15）

- 收尾自检（学习通/雨课堂的补刷）现在也把 `maxPerCourse` 传给补刷调用，避免测试/CLI 用 `max=N` 时补刷阶段把整门课又刷一遍。
- 新增可测试的纯函数并补单测：
  - `chaoxing/runner.ts`：`startRateFor`（每门课的初始倍速）、`nextCourseRate`（2x → 1x 阶梯）、`isAttachmentDone`（isPassed + 98% playTime）、`shouldSkipNodeAsDone`（整章完成且只剩作业/题目）、`decideNodeOutcome`（视频/文档/作业混排最终判定）。
  - `platformOps.test.mjs`：同平台串行、跨平台并发、epoch 作废旧任务、queueIdle。
- 运行结果：`pnpm run typecheck` 通过；`pnpm test` 13 项全过（3 项并发纯函数、3 项队列、4 项学习通判定、3 项更新辅助）；`pnpm build` 通过。
- 学习通真实刷课用例（双平台同时刷、真实视频降速重试、多视频/PPT/作业混排）本轮未能在真账号上跑完：学习通 cookie 已失效，多次弹出扫码窗口等待用户扫码未果。代码侧用单测覆盖了判定/倍速逻辑，登录后补跑真实用例即可。

## 48. 学习通核心逻辑本地夹具回归（2026-12-15）

学习通真实 cookie 失效后，用独立 Electron 窗口 + Playwright 路由搭了一个不访问真实网站的夹具，直接驱动编译后的 `runCourse()`，验证真实 runner 的页面流程与判定（不是只测纯函数）：

- 夹具脚本：`D:\DSH\work\course-e2e\cx-fixture-site.cjs`、`cx-fixture-e2e.cjs`（独立 `cx-fixture-app` 窗口；不纳入常驻 `pnpm test`，运行约 3 分钟）。
- 模拟页面包含真实的入口/章节 iframe、`toOld()` 创建 cards iframe、`window.mArg` 任务点、视频 iframe、PPT iframe、作业标记；视频元素用可控时钟模拟播放并按当前倍速上报 `/multimedia/log`，服务端按回执驱动 cards 复核（16x 时故意返回 `isPassed=false`，2x 返回 true）。
- 实测结果（全部断言通过）：
  - 已看完的两个视频：整节点直接跳过（`already-done`，2/2）。
  - 双视频章节：第 1 个已完成跳过，第 2 个播放后复核 2/2。
  - 仅文档/PPT：滚动阅读后节点成功（docs=1，ok）。
  - 仅作业：`work-only`，计入 skipped，不影响后续节点。
  - 16x 不被认可：自动降到 2x 重刷同节点，2x 回执通过后节点成功，日志出现“改用 2x，本节点重刷”。
  - 下一门课：A 课降速到 2x 后，B 课日志仍为“这门课从 x16 开始”。
- 加上前面的 13 项单测，学习通核心逻辑（跳过/多视频/文档/作业/降速/每课重置）已有代码级和 runner 级证据；仍需用户扫码后补跑真实网站上的双平台同时刷与真人登录流程。

## 49. 重新登录后的真实并发观察（2026-12-15）

- 用户重新扫码后，16:37:57Z 学习通登录成功、16:38:14Z 雨课堂登录成功（真实账号，名称不记录）；学习通 course list/estimate 均可正常读取。
- 真实双平台并发：学习通与雨课堂各一门课程的任务同时处于 running；雨课堂在本轮 22 秒内完成 1 个节点（待完成队列 35 → 34），学习通宿主窗口在另一个页面继续播放视频，互不关闭/打断。雨课堂测试任务在首节点完成后由脚本停止；学习通任务继续由用户操作。
- 学习通真实现场触发了降速分支：一段 1299 秒视频在 x16 播完，日志出现“服务端没认可这次播放（isPassed=false），这个知识点会降到 2x 重刷”；随后任务被中断（“已中断，本节点不计入结果”），因此真实 2x 重刷完成未在本轮等到，2x 成功路径由第 48 节夹具覆盖。
- 说明：本次真实并发由测试脚本启动的雨课堂任务与用户界面正在运行的学习通任务共同形成；测试脚本在设计上只停止自己启动的雨课堂任务，没有停止学习通任务。此后学习通任务由用户继续操作/停止。

## 50. 刷课台改为 WebContentsView 内嵌 + 缩放 + 多课程进度同步（2026-12-15）

### 宿主 BrowserWindow → WebContentsView

- 旧方案：每个宿主是独立无边框 BrowserWindow，刷课时按屏幕坐标贴到 `.task__video-card` 上方。已确认的坑：① 屏幕坐标加 `window.screenX/screenY` 与窗口内容坐标混用会向左/上偏；② 只改窗口大小，页面仍按小视口重排，站点固定宽度下只显示左上角；③ 切平台时旧窗口有独立显示生命周期，收起有可见延迟。
- 新方案：宿主改为 `WebContentsView`，正常挂在主窗口 `contentView`；**登录/人工验证**时同一个视图临时换挂到 1000×720 无边框 `BaseWindow`（只有一个 BaseWindow，不再有独立刷课 BrowserWindow）。
- `cp:hostBounds` 的 rect 改为**主窗口内容区局部 CSS 像素**（不再加 screenX/Y）；`cp:hostInfo` 增加 `mode`、`attached`、`loginVisible` 便于诊断。
- 缩放：以 1280 CSS px 宽为逻辑视口，`zoom = cardWidth / 1280`；卡片 CSS 固定 16:9（`width:min(100%,533.33px);max-height:300px`），逻辑视口刚好约 1280×720。`did-navigate` 后重套当前缩放（Chromium 按源站记忆 zoom，跨域跳转会丢）。
- 同步时不再每次 `setVisible(false/true)` 抖动；挂在 main 且已可见时只更新 bounds/zoom，只有隐藏→显示才重新置顶。切平台 cleanup 调 `hostBounds(null)` 直接 `setVisible(false)`。
- 关闭登录窗时把视图移回主窗口隐藏；登录超时/失败 catch 会发 `visible:false`，删除 BaseWindow。

### 实测

- 主窗口 1212×786、DPR=2；`.task__video-card` 的 `getBoundingClientRect()` 为 `{x:639,y:204.05,width:505,height:284.06}`，宿主视图 bounds 为 `{x:639,y:204,width:505,height:284}`，误差来自取整；
- 内嵌雨课堂视频页（`/ai-workspace/.../video/...`）：guest `innerWidth=1280, innerHeight=719`，`devicePixelRatio=0.789`（2 × 0.3945）；屏幕截图 `D:\DSH\work\course-e2e\embed-video-shot2.png` 可见完整页面（左侧知识点 + 右侧视频播放器），不是左上角裁切；
- 切平台：`hostBounds(null)` 后 hostInfo 143ms 内 `visible:false`；切回 69ms 内 `visible:true`；
- 登录：`session.login('yuketang')` 期间 `mode=login, attached=login, bounds=0,0,1000,720, loginVisible=true`，登录成功后回 `hidden/attached=main`；学习通登录 3 秒超时后 BaseWindow 删除、`loginVisible=false`，无残留白窗；
- 人工验证页（路由替换视频页为“请完成验证”）在切入 login 模式后继续等待用户、导航回正常页后任务自动继续并清除提示（`done 0→1`，27 秒）；
- 雨课堂视频页仍在 zoom 状态下正常完成视频上报与页面内播放（不是只修了显示问题）。

### 多课程进度文本

- `TaskProgressEvent` 新增：`courseDone/courseTotal`、`coursePlanDone/coursePlanTotal`、`courseIndex/courseCount`。
- task loop 每开始一门课先发 progress（不再等首个节点完成才切课程名）；`finishNode` 更新当前课程的 plan 计数和成功时新增认可的任务点数（学习通按非 already 的视频 + 文档数，雨课堂按成功 leaf +1）；自检补刷也接 `onNodeFinished` 更新当前课程文本。
- 顶部标题 hint、底部 footer、本门课卡片全部使用当前课程字段，并保留「总进度」；多课程标签 `1/2`、`2/2` 同步变化。
- 真实雨课堂多课程验证（第一门课程已 108/108 无待办，第二门课程有 29 个待办）：
- 第一门：`1/2 · 第一门课程 · 本门课 108/108（100%）`；
- 自动切到第二门：`2/2 · 第二门课程 · 本门课 78/108（72%） · 本课本次 0/29`，本门课卡片同样显示 `本门课 · 2/2 · 第二门课程 | 78/108 | 72% · 本课本次 0/29`，底部含总进度。

### 倍速 UI（按平台区分）

- RunPanel 仅 `platform==='chaoxing'` 渲染倍速下拉；雨课堂保持原样（无倍速选择）。
- 学习通档位：自动最高、0.75x 保险、1x、1.5x 保险、2x、4x、8x、16x，外加设置里的自定义值。
- 设置页学习通同步全部档位 + 自定义；自定义数字输入 0.5–16、步进 0.05；选自定义默认 12（避免和预设 16 撞值），选中的值实时写 `settings.rateMode`；设置页雨课堂新增一行明确“保持原心跳方式，不使用学习通的倍速选择”。
- 实测：学习通 RunPanel 出现 8 个选项；雨课堂无 `.run__rate`；设置选择 1.5 后 `getSettings().rateMode=1.5`，切自定义后输入 6.25 生效，恢复 auto 成功。

### 回归状态

- `pnpm run typecheck`、`pnpm test`（13 项，新增 0.75x 初始倍速断言）、`pnpm build` 均通过。
- 雨课堂真实：登录/超时窗口、内嵌缩放、切平台隐藏/恢复、人工验证、多课程文本、真实视频播放均通过。
- 学习通本轮后续登录态再次失效（`passport2.chaoxing.com/login`），未能在新的内嵌方案下重跑真实学习通视频；其 runner 逻辑无改动，上一轮 13 项单测 + 第 48 节夹具（跳过/多视频/PPT/作业/16x→2x 重试/下一门 x16）仍适用。

## 51. 刷课台内全屏、内嵌人工验证、任务栏图标（2026-12-15）

### 刷课台内全屏

- `TaskView` 新增 `fullscreen` / `onToggleFullscreen`，头部显示「全屏 / 退出全屏」按钮；`App` 用 `taskFullscreenByP` 按平台记忆手动开关，`taskFullscreenForActive` 只在刷课台可见时生效。
- Sidebar 传入 `collapsed={settings.sidebarCollapsed || taskFullscreenForActive}`：只覆盖渲染，不写入用户设置；退出全屏后恢复原侧边栏设置。
- `.task--fullscreen` 隐藏知识点左列、三张统计卡、日志，把 `.task__card` 变 flex 列、视频片 `flex:1 1 auto; aspect-ratio:16/9; max-width:100%; max-height:none; align-self:center`，视频片随窗口自动放大；退出后回到 533×300、505×284 等原尺寸。
- 手动全屏实测：主窗口 1212×786 下视频片从 505×284 放大到 876×493（完整 16:9），guest viewport 始终为 1280×720（zoom = 片宽/1280）；宿主 bounds 与 DOM rect 误差 1px 以内；侧边栏 collapsed、列表 `display:none`；退出后全部恢复。
- 人工验证自动全屏：`humanByP[activePlatform]` 变非空时自动设置 `taskFullscreenByP=true`（记录 `taskFsAutoRef` 以便区分）；`humanHint` 清空后自动退出。手动点开关会清掉自动标记，优先尊重用户。

### 人工验证优先留在刷课台

- `BrowserSession.OpenOptions` / `AcquireOptions` 新增 `embedded?: boolean`；`connectElectronHost` 的 `ensure` 消息、`setVisible` 消息都带 `embedded`。
- 任务中两处人工验证获取改为 `pool.acquire(..., { visible: true, headless: false, embedded: true, account })`。
- 主进程 `canEmbedHuman(platform)` 条件：主窗口存在、可见、未最小化，且当前 `cp:activePlatform === platform`。满足时 `showEmbeddedHuman()` 把视图挂回主窗口并 `win.focus()`，由 TaskView 全屏展示验证页面；否则走原来的 1000×720 BaseWindow（登录、切到别的平台、最小化/隐藏时仍是这个回退）。
- 渲染层每次 `activePlatform` 变化通过新 `preload.setActivePlatform` → `ipcMain.on('cp:activePlatform')` 通知主进程；`TaskView` 不再在 humanHint 时停止 hostBounds，因此内嵌人工验证时能拿到全屏视频片矩形。
- 实测强制验证页：`HUMAN_UI` 时 `host={mode:embed, attached:main, visible:true}`，TaskView `task--fullscreen=1`、sidebar collapsed=1，视频片约 776×436；把验证页导航回首页后节点成功（done 0→1），自动 `fullscreen=0, sidebar=0`。

### 任务栏图标（根因在 v1.0.5 查明并修复）

- 打包 exe 图标和窗口 icon 都正确（`ExtractAssociatedIcon` / `WM_GETICON` 查到小肥鱼）；但 Windows UI Automation 读出的任务栏按钮是 `Electron - 1 个运行窗口`、AppID `com.xiaofeiyu.shuake`。
- 根因：`%APPDATA%\Microsoft\Windows\Start Menu\Programs\Electron.lnk` 指向开发 electron.exe（创建于开发期），却和本应用共用一个 AppID；Windows 按 AppUserModelID 分组时优先使用该快捷方式的图标/显示名。
- 处理：删除这个 Electron 快捷方式（备份在 `D:\DSH\work\course-e2e\Electron.lnk.bak`），重启后任务栏按钮显示 `XiaoFeiYu - 1 个运行窗口` 和小肥鱼图标（实机截图确认）。
- `applyTaskbarIdentity(win)` 现在开发态只调用 `setIcon`，**不调用 `setAppDetails`**，避免再次写入指向 electron.exe 的快捷方式；打包版才绑定 appId/relaunchCommand。登录 BaseWindow 另外传 `icon: windowIconPath()` 并显式 `setSkipTaskbar(true)`。

### 用户自用目录同步

- v1.0.4 已按 `robocopy /MIR` 同步到 `D:\Program Files\XiaoFeiYu`（该目录不是单文件便携壳，而是旧的解包版 exe + resources/locales；`resources/app/package.json` 与 exe SHA256 都与 `win-unpacked` 一致）。以后每次发版照此执行：先停掉正在运行的实例，再镜像覆盖。
- 打包版从 `D:\Program Files\XiaoFeiYu` 启动后，主日志两次出现 `setAppDetails ok: ...resources\build\icon.ico`，`app.info.version=1.0.4`；当时任务栏仍显示 Electron 图标，根因与最终修复见第 51 节。

## 52. v1.0.5：滚动裁剪、中途完成即跳过、发布准备（2026-12-15）

### 日志滚动时 host view 浮层

- 原因：`.task` 是滚动容器，但 WebContentsView 是主窗口子视图，不受 DOM `overflow` 裁剪；日志展开并向下滚动后视频片滚出视口，视图还停在旧矩形/负坐标，于是浮在日志和顶部区域上。
- `TaskView` 的 hostBounds 同步增加完整可见性判断：视频片必须完整位于 `.task` 滚动视口和主窗口内才发送矩形；否则发送 `rect:null` 收起视图。滚动事件与 250ms 轮询都会触发。
- 实测：强制把 `.task` 滚到视频片完全离开视口（cardTop 为负）后 `hostInfo.visible=false / mode=hidden`；滚回顶部后恢复 `mode=embed` 和原矩形。
- 全屏模式下 `.task--fullscreen` 不滚动；人工验证时内嵌视图仍按全屏视频片矩形显示，处理完自动缩回。

### 学习通中途完成即跳过

- 学习通 `playVideo` 新增 `taskDone?: () => Promise<boolean>` 回调，每 4 秒查询一次；`doNode` 以 `fetchNodeStatus` 当前 cards 的 `isPassed` 作为“当前 video 任务点已完成”的依据。
- 认可后暂停当前视频，返回 `reason='mid-complete'`；不再等 2.5s 收尾，也不再等 4s 视频间隔（改为 0.5s），直接处理下一个视频/知识点。`cards` 复核仍会执行，失败时按原逻辑降速重刷。
- 查询 4 秒超时或出错时返回 false，继续正常播放；不影响原有收尾判定。
- 夹具回归（`D:\DSH\work\course-e2e\cx-mid-e2e.cjs`）：30 秒视频，视频页加载 6 秒后服务端认可；日志出现「该视频任务点已被认可，提前结束播放（已看 0m04s）」，随后节点 888 与下一节点 777 均完成。原 5 节点夹具仍可回归。

### 发布准备

- 清理文档中的姓名、学校名、真实课程名与真实账号；源码里的学校名硬编码改为通用「大学/学院」前缀清洗。
- README / CHANGELOG / 架构 / 开发笔记同步到 v1.0.5；GitHub 截图使用脱敏示例数据。
- 历史提交中曾包含姓名/学校/真实课程名；v1.0.7 已统一清洗（见第 54 节）。

## 53. v1.0.6：弹窗遮挡、学习通登录态、隐藏关闭（2026-12-15）

### 弹窗被视频片遮挡

- 复现：任务运行中在刷课台触发关闭确认框，视频片（WebContentsView）盖住了确认框文字。
- 原因：WebContentsView 是主窗口原生子视图，渲染层的 `.modal` 即使 z-index 再高也在它下面。
- 修复：渲染层 `MutationObserver` 监听 `.modal` 出现/消失，经 `preload.setHostsSuppressed` → `cp:setHostsSuppressed` 通知主进程；主进程在抑制期间隐藏 `mode='embed'` 的视图，并忽略非空 `hostBounds`。`askCloseViaRenderer` 在发 `closeAsk` 前也立即抑制一次避免首帧重叠。
- 实测（开发版）：任务运行中通过 WM_CLOSE 打开确认框，`MODAL_COUNT=1` 时 `hostInfo` 的雨课堂视图 `visible=false`；点取消后 `modal=0`、`hostInfo.visible=true`、矩形恢复 `639,204 505×284`。

### 学习通重启后要重新登录

- 查 Cookie SQLite：`Partitions/chaoxing-default/Network/Cookies` 重启后只剩 `fid`、`xxtenc` 两个持久 Cookie；雨课堂则有 `sessionid`/`csrftoken` 两个持久 Cookie。说明学习通关键登录 Cookie 是 session cookie，`flushStorageData()` 管不到。
- 主进程 `watchSessionCookies(key)` 在宿主分区创建时监听 `cookies.on('changed')`：发现 `session=true` 的 Cookie 就用相同 name/value/domain/path 调用 `cookies.set({ expirationDate: 30 天后 })`，把它转为持久 Cookie；退出前 `persistSessionCookiesForKey` 再兜底一次，并调用 `cookies.flushStore()`。
- 实测日志在任务启动后出现 `persisted session cookies: yuketang-default (3)` / `(8)` / `(1)`，Cookie 数据库里新增了持久 Cookie（如 hcaptcha 的 `__cf_bm`）。学习通旧会话 Cookie 已在此前丢失，需要本次升级后再登录一次才生效；之后登录期间会被同样转换。

### 隐藏/最小化时从任务栏关闭

- 中间版本曾把 `!win.isVisible() || win.isMinimized()` 做成直接退出；用户明确要求这种情况下应成为焦点并弹出关闭方式选择，最终行为：`closeAction === 'ask'` 时在 `close` 事件里先 `restore` / `show` / `focus`，再走 `askCloseViaRenderer()`；`quit` / `tray` 仍按设置执行。
- 实测（开发版，最小化后 WM_CLOSE）：`GetForegroundWindow()` 等于应用主窗口句柄，`IsIconic=false`、窗口可见，页面 `.modal` 数量为 1，内容为「要退出还是隐藏到托盘？」。窗口恢复并成为前台后，关闭框正常显示。

### 其它

- 版本升至 v1.0.6；软件内关于页、README、CHANGELOG、架构文档同步。README 新增登录态持久化、弹窗/关闭行为说明与 FAQ。
- 历史提交中的姓名/学校/真实课程名已由 v1.0.7 的 Git 历史清洗移除。

## 54. v1.0.7：首次启动默认项与 Git 历史清洗（2026-12-15）

### 首次启动默认

- `packages/desktop/main/main.cjs` 与 `packages/desktop/renderer/src/App.tsx` 的 `DEFAULT_SETTINGS` 都改为：`autoUpdate: true`、`conflictWarning: true`、`showDisclaimer: true`。
- 已保存的 `settings.json` 不会被覆盖；新安装首次启动时才取这组默认值。
- README、CHANGELOG 和软件内「关于」页同步说明；版本号升到 v1.0.7，重新打包同步到 `D:\Program Files\XiaoFeiYu`。

### Git 历史清洗

- 用 `git filter-branch --tree-filter` 重写全部引用（main + 标签），替换历史文档/注释中的学校名、真实课程名等文字；当前提交树与重写前一致。
- 重写后用 `git log -S` 等扫描确认新历史不再出现这些词；移除了 `refs/original`，清理 reflog 并做 `git gc --prune=now`。
- 已 force-push `main` 与现有标签，随后创建 v1.0.7 标签和 Release。
- 旧对象的历史备份只保存在本机 `D:\DSH\work\course-e2e` 的 bundle 中，没有上传。GitHub 侧旧缓存/旧 Release 附件仍可能在一段时间内按旧连接可达，彻底清除需要平台侧配合。

## 55. v1.0.8：预计时长按倍速计算与实时倒计时（2026-12-15）

### 问题原因

- `scanChaoxing` 计算每个知识点的 `remainingSec` 时写死 `rt ? 2 : 4`，不读取开始前选择的倍速，因此选 1x 仍按约 4x 估算。
- `session.ctx.request` 在 Electron 分区里拿不到完整登录 Cookie，学习通 cards 接口被重定向到登录页，`parseMarg` 读不到附件，估算只剩节点固定开销；这也会让中途复核和自检的 cards 查询拿不到真实状态。
- 刷课循环只在知识点完成时减去整项 `remainingSec`，视频播放过程中进度不变；`task.estimate` 的缓存键也没有倍速，切换倍速后仍可能命中旧结果。

### 修复

- 新增纯函数模块 `packages/core/src/estimate.ts`：`selectedEstimateRate`、`planItemSec`、`planTotalSec`、`estimateRateKey`、`liveRemainingSec`。
- `BrowserSession.requestGet` 通过 CDP `Network.getCookies` 取当前 URL 适用的 Cookie，再发 HTTP 请求；扫描附件与 runner 的 `fetchNodeStatus` 都改走它，避免 cards 接口落到登录页。
- 扫描计划保留原始字段：`videoSec`（1x 剩余视频秒数）、`videoCap`（与 runner 的 hardCap 一致：存在 rt 或禁拖动时为 2，否则 16）和 `fixedSec`（文档 + 节点固定开销）。
- `task.estimate` 增加 `rateMode`，缓存键和 in-flight 去重按平台 + 课程 + 倍速区分；开始前的预计总时长按所选倍速重算（雨课堂维持固定心跳估算，不受倍速影响）。
- 学习通开始前预计下拉旁的提示文案标明「按 1x / 2x / 自动最高估算」。
- `runLoop` 初始剩余改为所有课程计划在所选倍速下的总和；当前知识点开始时启动每秒定时器，从总剩余中扣实际流逝时间并发送 `task.progress`，知识点结束后按该节点真实估算值扣除并清空计时器；任务 finally 中清理定时器。
- `TaskProgressEvent.remainingSec` 说明改为多课程合计、随运行实时更新。

### 测试

- 新增 `packages/core/test/estimate.test.mjs`，覆盖 1x/2x/8x/auto、课程 2x 限速、雨课堂 fallback、多课程合计、缓存键和实时倒计时。
- 实测（同一门 18 个待完成知识点的课程）：1x `10240s`、2x `5425s`、8x `1805s`、auto `1203s`；接口修复后 cards 返回 mArg，视频时长被计入。
- 质量门：`pnpm run typecheck`、`pnpm test`（17 项通过）、`pnpm build`。
- 版本升到 v1.0.8；打包后同步 `D:\Program Files\XiaoFeiYu` 并创建 GitHub Release。

## 56. v1.0.9：设置页可选创建桌面快捷方式（2026-12-18）

### 实现

- 主进程新增 `cp:createDesktopShortcut`：用 Electron `shell.writeShortcutLink` 在桌面写入 `小肥鱼刷课.lnk`；便携版目标优先取 `PORTABLE_EXECUTABLE_FILE`，避免把快捷方式指向临时解包目录里的 exe；已有同名快捷方式用 `replace` 更新。
- preload 暴露 `window.cp.createDesktopShortcut`，`bridge.ts` 增加返回类型；设置页「通用」新增「桌面快捷方式」一行，只有用户点击按钮才创建，创建后按钮变为「重新创建快捷方式」，不写设置文件、不自动创建。
- 版本号升到 v1.0.9；README、CHANGELOG、关于页与架构文档同步。

### 验证

- 质量门：`pnpm run typecheck`、`pnpm test`、`pnpm run build`、`node scripts\scrub.mjs`。
- 打包版实测：点击设置页按钮能生成 `.lnk`，用 `WScript.Shell` 读取其 `TargetPath`/`Arguments`/`WorkingDirectory`/`IconLocation`，目标必须是原始便携版 exe 而非临时目录；测试后恢复或清理测试快捷方式。
- README 三张截图更新到 v1.0.9；设置页截图应显示三项默认开启以及新增的桌面快捷方式行。

## 57. v1.0.10：首次登录可靠性、登录窗关闭与关闭弹窗遮挡（2026-12-18）

### 现场症状与复现

- 用户反馈：通过微信/QQ 分发后，部分新用户首次点学习通/雨课堂登录出现「内置浏览器没起来 / 窗口没有就绪」、白框、登录页加载后登录无反应、登录框不消失，并挡住关闭软件时弹出的「退出 / 隐藏到托盘」选择框。
- 复现 1（确定）：登录窗是 `frame:false` 的无边框 BaseWindow、`parent:main`、无关闭按钮。用雨课堂登录窗打开后向主窗口发 `WM_CLOSE`，渲染层已出现关闭确认 `.modal`，但 `hostInfo` 显示雨课堂登录窗仍 `loginVisible:true` 且压在确认框上；15 秒内无法点击任何按钮，只能等超时或杀进程。
- 复现 2（未登录探测）：雨课堂登录页 `cookie` 为空，页面内请求 `/v2/api/web/courses/list?identity=2` 返回 `401`、`errcode=401002`、`errmsg="Cookie has no sessionid"`；学习通登录页未登录时 `cookie` 也为空。
- 代码层根因：
  1. 登录轮询写死 `if (adapter.isLoginUrl(page.url())) continue;`：扫码成功后只要页面还停在登录 URL、二维码中转页或 OAuth 页（雨课堂微信扫码常见），`auth()` 永远不执行，只能等 5 分钟超时；登录窗于是长期不消失。
  2. 雨课堂 `auth()` 在登录 URL 上直接返回未登录，且之前只认 `probe.status === 200`，第三方 OAuth 页返回 200 HTML 时还可能误判。
  3. 旧登录 Cookie 可能留在分区里，重新登录时会被当成「刚登录成功」，复核失败后窗口又立刻消失或登录不生效。
  4. 登录页 `page.goto` 失败被 `.catch(()=>{})` 吞掉，只剩白框；宿主页 `resolveHostPage` 只等 15 秒，冷启动/首次创建分区慢时会报「没有就绪」。
  5. CDP 端口固定 9333，被其它软件占用时 Electron 调试端点不可用，core 直接「内置浏览器没起来」。

### 修复

- 登录窗口改为 `frame:true` + `useContentSize:true`，按显示器工作区选择 1000×720 以内的内容尺寸并居中；用户点右上角关闭时在 `close` 事件中先把宿主视图摘回主窗口隐藏区，再 `setImmediate` 销毁窗口并调用 `session.cancelLogin`，视图可复用。
- 新增 `session.cancelLogin` RPC（支持单平台或全部在途登录）；主界面等待登录时按钮变为「取消登录」。`loginInner` 每 1.5 秒轮询都检查取消标记，复核阶段也检查。
- `askCloseViaRenderer()` 与 `closeAction=tray` 路径在弹关闭框/隐藏前设置 `loginUiSuppressed` 并 `cancelAndHideLogins()`；`ensureHostWindow`/`setHostVisible` 在抑制期间不再显示登录窗；取消关闭框、托盘恢复、second-instance、托盘点击时复位。
- 登录前清理当前账号分区的旧认证 Cookie：`BrowserSession.deleteCookiesByName` 用该 page 的 CDP `Network.getCookies` + `Network.deleteCookies`（不能用全局 `ctx.clearCookies`，会把其它账号分区一起清掉）。
- 学习通登录检测改为 `session.cookiesFor` 读取当前分区内 `chaoxing.com` 的 `_uid`/`SESSID`/`UID` Cookie（非空）；雨课堂登录检测改为直接调用课表接口，`isYuketangAuthProbe` 只在 `status 200`、返回 JSON 对象且 `errcode===0`（或缺省）时为真；登录页 URL 不再直接决定结果。
- 登录页加载最多重试一次（每次 45 秒），失败抛可读错误「登录页加载失败，请检查网络后重试」。
- CDP 端口：默认 `--remote-debugging-port=0`，启动时删除旧的 `DevToolsActivePort`，`app.whenReady` 轮询读取 Chromium 写入的实际端口后再 `startCore()`；`CP_REMOTE_DEBUG` / `CP_CDP_PORT` 仍可固定端口供测试。
- `resolveHostPage` 最长等待 30 秒（120×250ms，每 16 次重发隐藏 ensure）；`connectElectronHost` 改为 20 次 × 1.5s 连接 + 300ms 间隔。

### 实测

- 开发版动态 CDP 端口：主进程日志出现 `cdp port 49758`，core 正常接管内置浏览器，`app.info` 返回 1.0.10。
- 取消登录：点主界面「取消登录」→ host 变为 `visible:false, mode:hidden, attached:main`，按钮恢复「登录」，toast 为「已取消登录」。
- 原生关闭按钮：向标题 `雨课堂 · 登录` 的窗口发 `WM_CLOSE` → 登录窗关闭、core 取消、按钮恢复；再次打开登录正常复用宿主视图。
- 关闭弹窗遮挡：登录窗打开时给主窗口发 WM_CLOSE → 关闭确认框出现且登录窗 `loginVisible:false`；点「取消」后 modal 消失，按钮恢复；确认不会再把登录窗留在确认框之上。
- 分区 Cookie 清理：在雨课堂分区用 CDP 写入 HttpOnly 的 `sessionid=fake-cookie-test`，取消后重新进入登录，新的 CDP 查询只剩 `csrftoken`，`sessionid` 已被清理；其它分区未受影响。
- 单测新增 `login-logic.test.mjs` 2 项；总单测 19 项通过；`pnpm run typecheck`、`pnpm run build` 通过。
- README / CHANGELOG / 架构 / 关于页同步到 v1.0.10；README 三张截图更新为 v1.0.10。
- 打包版实测（安装目录 v1.0.10，无 CP_REMOTE_DEBUG 环境变量）：`DevToolsActivePort` 实际端口 63096，`app.info.version=1.0.10`；取消登录、原生关闭、主窗口关闭弹窗、分区 Cookie 清理与桌面快捷方式回归均通过。
- 产物：`release/out/XiaoFeiYu-1.0.10.exe`，113,127,788 字节，SHA-256 `23CCABD39E87D8291EBA89AC6F184073847FC5A27A092D86778AE487B080A80D`；`SHA256SUMS.txt` 同步在仓库根目录和 `release/out`。
- 新增 `docs/DISTRIBUTION.md`：基于 2026-12-18 调研的国内分发/存储建议（AtomGit Release 主通道、CNB Release 镜像、小飞机网盘备用、Gitee 源码镜像、对象存储/备案要点、传播渠道与上线清单）。

## 58. v1.0.11：选课搜索与 16x 播放卡顿恢复（2026-12-18）

### 选课搜索

- 新增共享纯函数 `filterCourses(courses, query)`：按空白分词，所有词都要命中课程名、教师或课程 id，不区分大小写；空查询返回全部。
- `PlatformView` 的 `.listbar` 新增搜索框（`.course-search`），实时过滤课程；无结果时显示空态提示；搜索时全选标签变为「全选结果」，`onToggleAll` 只对当前 `visibleCourses` 的 id 生效，隐藏课程的已选状态不受影响；切换平台时清空 query。
- 新增 `packages/core/test/course-search.test.mjs` 覆盖空查询、名称/教师/id、多关键词与无结果。

### 16x 播放卡顿

- 用户反馈：16x 刷课时偶尔视频位置停住、页面不动，日志里的累计测速因 elapsed 继续增加而不断变小，并非程序主动降速；旧逻辑要等 90 秒才判卡死并降速。
- `playVideo` 采样改为 `withTimeout(vf.evaluate(...), 3000)`；页面连续 15 秒采样无响应直接判 `stalled`，避免 `evaluate` 永久挂起。
- 新增 `nextStallRecovery(rate, stuckMs, kicks)`：16x/8x 以 6 秒为步长、4x 以 10 秒为步长；位置未推进时按阶段执行：
  1. `hold`：暂停 2 秒让缓冲追上，再继续播放（保持原倍速，不降速）；
  2. `nudge`：位置仍未推进时，在当前时间上轻推 0.05 秒并 `play()`，尝试唤醒解码器；
  3. `stop`：约 18 秒（4x 30 秒）仍无进展，返回 `stalled` 交给外层降速重试（16→8→4→2）；
  4. 只要 `currentTime` 推进超过 0.25 秒，`softKicks` 归零。
- 单测 `chaoxing-logic.test.mjs` 增加恢复阶段断言，`uninstall-helper.test.cjs` 校验卸载脚本中的路径/pid/快捷方式目标判断，单测总数 22 项。
- 版本升到 v1.0.11；README、CHANGELOG、关于页、架构同步；截图更新到 v1.0.11（课程页展示搜索框）。

## 59. v1.0.11 补：用户数据体积分析、自动清理缓存与一键卸载（2026-12-18）

### 用户数据为什么接近 800 MB

- 不是开发机特有。实测旧备份 `D:\DSH\backups\xiaofeiyu-userdata-20261215-040327`：约 608 MiB / 2150 文件。
  - `Partitions` 542.5 MiB：`yuketang-default` 414.4 MiB（`Cache` 247.35 + `Code Cache` 164.01）、`chaoxing-default` 120.3 MiB（`Code Cache` 75.49 + `Cache` 42.97）、`chaoxing-acc-test` 7.9 MiB。
  - `logs` 51.8 MiB（单日日志在长进程里超过 8 MiB，轮转只在打开写流时检查一次）；GPU/Shader 等根部缓存约 14 MiB；catalog/设置/登录记录只有几百 KB。
- 结论：大头是内置浏览器按账号分区的 HTTP/视频缓存和 V8 Code Cache，不是课表或账号；长期使用、多账号、看长视频都会增长。

### 缓存清理

- `main.cjs`：`cacheCleanDays` 默认 7（0/3/7/14/30），`lastCacheCleanAt` 记录上次清理；启动 60 秒后检查一次、每小时再检查；到期且无 running/paused/stopping 任务、无登录窗口时执行。`CP_DISABLE_CACHE_AUTO=1` 可关调度供测试。
- `clearBrowserCaches()` 对 defaultSession 与 `Partitions` 下每个分区调用 `clearCache`、`clearCodeCaches({})`、`clearStorageData({storages:['shadercache','cachestorage']})`、`clearSharedDictionaryCache`、`clearHostResolverCache`；不动 `logs`、`runtime`、`catalog`、`settings`、`theme`、Cookie/LocalStorage/IndexedDB。
- `cp:clearCaches` 给设置页「立即清理」按钮使用，返回清理前后大小与 `freedBytes`；设置页「自动清缓存」下拉和「缓存清理」行。
- 实测（开发版，临时合成课表）：点击立即清理释放 35.0 MB；`auth.json` 字节数前后不变，`main.log` 从 47,633 增至 47,729 字节（只追加未删除）。
- 实测自动调度（开发版，`lastCacheCleanAt=0`、`cacheCleanDays=7`）：启动约 60 秒后出现 `cache clean (auto)` 日志并更新 `settings.lastCacheCleanAt`；当时缓存已被手动清空所以 `freedBytes=0`。

### 一键卸载

- 新增 `packages/desktop/main/uninstall-main.cjs`：生成带路径参数的 PowerShell 卸载脚本，写入带 BOM 的临时 `.ps1`，用已验证可行的「同步 EncodedCommand 启动器 → Start-Process」脱离 Electron 进程树；等 pid 退出后删程序文件/安装目录、`DATA_DIR`、桌面快捷方式（仅在 `.lnk` 目标叶名为 `XiaoFeiYu.exe` 时），写 `%TEMP%\xiaofeiyu-uninstall.log`，用 WScript.Shell Popup 提示成败。
- 安全约束：只在 `app.isPackaged` 下允许；便携 exe 通常只删 exe 本身，只有目标目录确实是 `resources/app/package.json` 且 `name=xiaofeiyu` 的完整目录时才递归删目录；无关文件和其它快捷方式不碰。
- 设置页新增「卸载」面板与确认弹窗，列出将删除的程序本体、`%APPDATA%\xiaofeiyu`（含日志/诊断）、桌面快捷方式；确认后调用 `cp:uninstall`，主进程 600ms 后退出。
- 验证：
  - UI：设置页新增「自动清缓存 / 缓存清理 / 彻底卸载」；清理按钮返回 35.0 MB；卸载确认框可打开并取消。
  - 沙箱实测 `launchUninstallHelper`（假 pid、临时 data/exe/两个快捷方式）：脚本删除 data、exe、目标为 `XiaoFeiYu.exe` 的快捷方式与日志 `DONE`；无关文件和指向其它目标的 `other.lnk` 保留。
  - 注意：直接对无 BOM UTF-8 文件用 Windows PowerShell `-File` 执行会因中文编码解析失败；实际路径使用 BOM `.ps1`，已规避。
- 打包版实测（安装目录 v1.0.11，`CP_DISABLE_CACHE_AUTO=1`）：`app.info.version=1.0.11`，真实登录态和 76 门课可见；设置页出现「自动清缓存 / 缓存清理 / 彻底卸载」，立即清理返回 0 B（缓存已在前一轮清空），日志保留；卸载确认框可打开并取消，未执行真实卸载。
- 产物：`release/out/XiaoFeiYu-1.0.11.exe`，113,167,780 字节，SHA-256 `36F4D599DC009AE62C0C9ADC0741DC1C39BF17F39F0769C0BA486F999580BFE2`；`SHA256SUMS.txt` 同步在仓库根目录和 `release/out`。
- README 三张截图更新到 v1.0.11：课程页用合成 12 门示例课展示搜索框（实测过滤/全选结果/切换平台清空）；设置页展示新缓存清理行和默认勾选；刷课台沿用旧示例图仅替换版本标签。测试用的 auth/catalog/settings 已从备份恢复。

## 60. v1.0.12：刷课台知识点手动跳转与多课程分组（2026-12-18）

### 设计

- 用户需求：刷课台左侧知识点列表可点击跳转；多课程任务在每门课第一个知识点上方显示课程名标签（类似 DSH 模型列表分组）。
- 数据模型：`TaskPlanEvent.nodes` 每项增加 `courseId/courseName`；`TaskNodeEvent` 增加 `skipped?`。前端 `TaskView` 按 `courseId` 变化插入 `.task__course-label`，仅在多课程时显示分组标题。
- 跳转：新增 `task.jump` RPC → `jumpTask(platform, courseId, key)`：当前任务置 `jumping`、状态 stopping、abort 当前循环（保持界面停在刷课台）；待旧循环收尾后以原 `lastOptions + startAt` 重新 `startTask`。
- `runLoop` 在 `startAt` 时强制重新扫描（`getScan(..., true)`）；共享纯函数 `resolvePlanStart(list, startAt)` 计算：目标课程/节点下标、前缀跳过列表、目标后缀及自检 allow 集合。前缀节点发 `task.node {ok:true, skipped:true}`；`done` 初始值 = 前缀节点数，预计剩余只算目标后缀及后续课程；`courseStats.planDone` 初始包含目标课程内的前缀跳过数。
- 执行：目标课程通过 `onlyKeys` 只跑目标后缀（学习通/雨课堂 runner 都支持 `onlyKeys`）；后续课程正常执行。收尾自检从目标课程开始：目标课程按 allow 集合过滤 pending/again 或 Yuketang leaves，后续课程照常；被跳过的前缀不会被自检补回来。
- 前端：`TaskView` 列表项改成可点击按钮，未完成或 skipped 且任务 running/paused、非 busy 时可点；已完成项禁用；skipped 项显示「–」和 `task__item--skipped`；点击调用 `task.jump`，`runBusyByP` 在请求期间为 true。列表标题旁加「点击可跳转」提示。
- 设置里「停止后清缓存」说明已澄清：停止时只清当前激活账号的 HTTP/视频缓存（`session.clearCache` → main `clearPartition scope=cache` → `ses.clearCache()`）；它与 v1.0.11 的定时/手动全量可重建缓存清理独立，不冲突，也不清 Code Cache/日志/登录态。实测调用 `session.clearCache(chaoxing)` 日志出现 `cleared partition chaoxing-default scope=cache`，学习通仍为已登录且 76 门课可见。

### 验证

- 新增 `packages/core/test/jump-plan.test.mjs` 3 项（无跳转全量、跨课程/同课程前缀与 allow 集合、无效目标 NOT_FOUND）；单测总数 25 项通过；typecheck/build/scrub 通过。
- UI 布局与跳转链路尚未在真实多课程刷课任务上端到端观察；需用户实测点击跳转与课程分组（建议选两门短课测试）。
- 版本升到 v1.0.12；README/CHANGELOG/关于页/架构同步。
- 打包产物：`release/out/XiaoFeiYu-1.0.12.exe`，113,171,301 字节，SHA-256 `E0C386751BC0475B509E09D0DF34493AE0E63EF7354E95CE2C1125EB59A36A5D`；`D:\Program Files\XiaoFeiYu` 已同步 1.0.12。
- 打包版实测：`app.info.version=1.0.12`；空闲时调用 `task.jump` 返回 `{ok:false, code:'PLATFORM', error:'当前没有可跳转的任务'}`；学习通仍为已登录、76 门课可见（登录窗口与缓存修复未回退）。真实多课程刷课中的点击跳转和分组渲染仍需用户实测。

## 61. v1.0.13：检测用户正在使用自动让路、全量自检与手动跳过提醒（2026-12-19）

### 用户确认的信号

- 学习通允许多设备同时登录；只有同时打开多门课程时会把旧课程页挤掉，账号不会退出。
- 被挤时旧页面先出现 `https://detect.chaoxing.com/api/monitor_temp?...`（`mes=您的账号于...登入章节页面。多终端登录...`），随后落到 `https://i.mooc.chaoxing.com/space/index?t=...`。
- 旧行为：刷课页被挤回首页后 runner 不知道，只看到视频停滞，走 16→8→4→2 降速重试；登录态仍在。
- 用户要求：检测到用户正在使用时暂停，用户停止使用后自动继续；不要弹“被挤回首页”文案。
- 用户手动跳过的节点不自动补刷，但结束时必须列出并允许用户选择补刷或直接确认完成。

### 实现

- 学习通 runner 新增 `REMOTE_USE_RE = /detect\.chaoxing\.com\/api\/monitor_?temp|i\.mooc\.chaoxing\.com\/space\/index/i`、`isRemoteUseUrl()` 和 `remoteUseError()`；在 `assertPageUsable`、`waitFrame`、`fetchChapterHtml` 轮询、`playVideo` 每轮采样检查 URL，命中抛 `CoreError('REMOTE_USE')`；runCourse 主 catch 对 `REMOTE_USE` 原样上抛，不按节点异常吞掉。
- 任务层 `markRemoteYield`：`st.paused=true`、`pauseReason='remote-use'`、保存 `resumeAt`、abort 当前 AbortController；初始扫描 catch 直接 return，课程任务 catch break；不降速、不计失败、不触发重建/人工验证/自检。
- 自动让路：startTask finally 发现 `paused + remote-use` 时 `scheduleRemoteResume`。首次等待 15 分钟（可用 `CP_YIELD_FIRST_WAIT_MS` 改，测试用），失败后 30、60 分钟，最多 3 次；`autoResumeFromYield` 以 `startAt.reason='resume'` 从当前节点重新开始。手动「继续」立即恢复并清零计数；`finishNode` 成功也清零计数；stop/jump/新任务会清定时器。
- `TaskState` 事件新增 `pauseReason/autoResumeAt/manualSkipped/failedNodes/selfCheckFixed/selfCheckError`。渲染层 `yieldByP` 显示用户指定文案「检测到用户正在使用，暂停刷课，用户停止使用将自动继续刷课」+ 下次自动尝试时间；`doneModal` 显示自检补刷成功数、失败列表、手动跳过列表，按钮「补刷跳过的 N 个」和「确认完成」。
- `startAt.reason`：`jumpTask` 标 `manual`；自动/手动 resume 标 `resume`。`runLoop` 仅对 manual 前缀写入 `st.manualSkipped`；resume 前缀不写，自检会核对。`resolvePlanStart` 的 prefix 仍用于 UI 跳过显示和计划偏移。
- 全量自检：Chaoxing/Yuketang 自检循环都从 `ci=0` 遍历全部已选课程；先剔除 `manualSkipped` 作为 `manualPending`，其余节点自动补刷最多两轮（2x）；两轮后仍未通过归入 `failedNodes`，手动跳过归入 `manualSkippedPending`。`selfCheckError` 标记自检中断；`allDone = failedNodes.length===0 && !selfCheckError`。手动跳过的节点不计入 `remaining`（remaining 只统计失败节点）。
- `task.retrySkipped` → `retryManualSkipped(platform)`：按 manualSkipped 所在课程构造 `courseIds + onlyKeys`，从 map 中移除这些 key 后以 `keepSkips:true` 启动；失败时按普通节点自检，不再被当作手动跳过。
- 相关文件：`packages/core/src/adapters/chaoxing/runner.ts`、`packages/core/src/task.ts`、`packages/core/src/planStart.ts`、`packages/core/src/rpc/server.ts`、`packages/core/src/service.ts`、`packages/shared/src/index.ts`、`packages/desktop/renderer/src/App.tsx`、`styles.css`。

### 验证

- typecheck/build/测试/scrub 通过；单测 27 项（新增 `isRemoteUseUrl` 和 `nextRemoteYieldDelayMs`）。
- 学习通夹具 E2E：`D:\DSH\work\course-e2e\cx-remote-use-e2e.cjs` 在 cards iframe 出现后把主页面跳到 `https://i.mooc.chaoxing.com/space/index?t=1`，`runCourse` 抛出 `REMOTE_USE 检测到用户正在使用学习通，暂停刷课`；脚本退出码 0。
- 原有学习通夹具回归 `cx-fixture-e2e.cjs`：`ASSERTIONS ALL PASSED`（已看过的节点、文档、作业残留、16x→2x 降速、下一门重新 x16 等未回退）。
- 渲染层 UI 模拟：`v113-ui-sim.cjs` 通过主进程 `webContents.send('cp:event', ...)` 注入 paused(remote-use) 和 done(manualSkipped+failedNodes) 事件；截图 `v113-yield-sim.png` / `v113-done-sim.png` 验证了文字、列表和按钮。
- **尚未进行真实账号端到端验证**：自动让路需要用户实际在另一台设备打开章节页触发 monitor_temp；自动续刷 15/30/60 分钟退避也需要真实等待或设置 `CP_YIELD_FIRST_WAIT_MS` 缩短测试。平台没有发现“其他设备仍在使用”的被动查询接口，当前自动继续是按等待时间保守重试，不是真正探测用户空闲；若用户仍在使用，自动尝试可能再次挤掉对方的课，这一点需真实验证后再调整。
- 真实完成弹窗中的“补刷跳过的 N 个”仍依赖真实任务与真实账号，未在真实数据上点击验证；UI 模拟已验证按钮渲染。
- 版本 v1.0.13；打包产物 `release/out/XiaoFeiYu-1.0.13.exe`，113,178,341 字节，SHA-256 `DBC5283776F1BBB0B8C75E5207265F2D7FC39BDDD2E099F0BDBCABB993A294DD`；`SHA256SUMS.txt` 已同步；`D:\Program Files\XiaoFeiYu` 已同步 1.0.13。

## 62. v1.0.14：自动续刷开关与作业/题目不计入视频失败（2026-12-19）

### 用户反馈

- 希望在设置里加开关，控制“检测到用户占用后自动等待重试”还是“只暂停，等手动继续”。
- 担心完成弹窗的失败列表会包含没做的题目/作业，导致自动补刷两轮仍显示未完成。

### 实现

- 设置：`AppSettings/DEFAULT_SETTINGS` 增加 `autoResumeAfterUse`（主进程、渲染层默认 true）；设置 → 通用新增行「用户占用时自动续刷」，开=自动等待并重试续刷，关=只暂停等我手动点继续；说明标注对下次开始刷课生效。
- 透传：`doStart` 的 `prefs` 增加 `autoResumeAfterUse`；`TaskPrefs` 增加同名字段；`scheduleRemoteResume` 在 `st.lastOptions.prefs.autoResumeAfterUse === false` 时只记录日志、不设置 `autoResumeAt`、不创建定时器、不增加重试计数。用户手动继续仍走 `resumeTask`，从当前节点恢复。
- 视频/题目分离：chaoxing runner 新增纯函数 `classifyPendingAttachments(atts)`，返回 `{videoPending, workPending}`；视频未过（!isPassed 或 playTime<98%）才 videoPending，workPending 只认 `type==='work' && !isPassed`。新增 `auditPendingNodes()` 返回 `{videoKeys, workKeys}`；`listPendingVideoNodes()` 保留为只返回 videoKeys 的兼容包装。
- 自检：Chaoxing self-check 改用 `auditPendingNodes`，只用 videoKeys 参与自动补刷/失败列表，workKeys 汇总为 `otherPendingCount`；完成事件新增 `otherPendingCount`，完成弹窗单独显示「另有 N 个作业/题目类任务点未做：不自动处理，也不计入视频失败」，并明确“失败列表只统计视频任务点”。Yuketang 分支 otherPendingCount 保持 0。
- 例子：纯 work 未做 → 只在 otherPendingCount 提示；video 已过 + work 未做 → 同样只提示作业；video 未过 + work 未做 → 只列为视频失败并补刷，视频通过后 work 不再算失败。
- 文档：README 增加开关与作业/题目 FAQ；ARCHITECTURE 更新；关于页更新；设置截图重新拍摄以显示新开关；版本 v1.0.14。

### 验证

- `pnpm run build:core`、typecheck、build、scrub、`pnpm test` 通过；单测 28 项（新增 `unfinished quiz/work nodes are separated from unfinished video nodes`）。
- 设置截图：`v114-settings-shot.cjs` 验证 v1.0.14 设置页有「用户占用时自动续刷」行，截图已替换 README 设置图。
- 未用真实账号验证：关闭自动续刷后实际被挤时只暂停不重试；自动/手动续刷配合新开关的端到端行为；真实账号下纯题目节点的 actual audit 计数。
- 打包产物：`release/out/XiaoFeiYu-1.0.14.exe`，113,177,956 字节，SHA-256 `C8513CA0A11702C5155C1147C6BD53EA5FCAD68DFD6C7F233F001251740F2480`；SHA256SUMS/README/docs/DISTRIBUTION 已同步；`D:\Program Files\XiaoFeiYu` 已同步 1.0.14；未 commit/push/发布。

## 63. v1.0.15：7 天任务点跳过缓存（2026-12-19）

### 需求

- 每次刷课结束、手动终止或软件直接关闭时，记录本次刷过的课程中已发现的视频/文档/PPT（除题目外的内容）已刷完、但因题目没做仍显示“任务点未完成”的章节任务点。
- 下次刷这些课扫描任务点时直接跳过这些任务点。缓存 7 天；“和自动清缓存功能放一块”，但不能被“停止后清缓存”清掉。

### 实现

- 新增 `packages/core/src/taskSkipCache.ts`：文件 `runtime/task-skip-cache.json`（不属于浏览器缓存），格式 `{version:1,entries:[{platform,account,courseId,key,title,savedAt}]}`；TTL 7×24h。按 platform+account+courseId+key 去重/隔离；只在首次记录写 savedAt，重复发现不延长 7 天有效期；每次写临时文件后 rename，同步写盘。读取时过滤过期条目。
- 记录时机：
  - Chaoxing `doNode` 在已看完视频早退分支也计算 `work`（DOM 检测作业/测验 + work 附件）；正常节点结束已有 DOM work 标记。
  - runLoop 的 Chaoxing `onNodeFinished`（主流程 + 自检补刷）调用 `recordCompletedWorkNode`：`result.ok && result.work && (result.videos>0 || result.docs>0)` → 写入跳过缓存；因此视频+作业、文档/PPT+作业的完成节点会记录；纯作业节点 result.ok=false 不记录；视频未通过不记录。
  - 自检审计新增 `cacheWorkKeys`（`hasNonWorkContent` 为 true 且无 pending 视频/其他非题目内容、但 workPending 的节点）；用 `recordAuditWorkCache` 兜底记录，且排除 manualSkipped 和已缓存 key。纯作业节点 hasNonWorkContent=false，不会被缓存。
- 应用：runLoop 扫描完课程后、计算 total/resolvePlanStart 前，按当前账号读取每门课的缓存 key，从 `sc.plan` 过滤；日志记录“缓存：跳过 … 个任务点”。自检 audit 的 videoKeys/workKeys/cacheWorkKeys 同样按缓存集合过滤，避免缓存节点再次进入失败/作业提示。缓存只作用于 chaoxing。
- 防止误删：新文件在 `runtime`，`clearPartition scope=cache`（停止后清缓存）只调用 `ses.clearCache()`，不碰该文件；主进程 `runCacheClean`（自动/手动浏览器缓存清理）在清除浏览器缓存后调用 `pruneTaskSkipCache()`，只删除超过 7 天的过期项，保留有效记录。
- 设置页缓存区域增加“任务点跳过缓存”说明行；README 数据树/FAQ、ARCHITECTURE、关于页、CHANGELOG 已更新；版本 v1.0.15。

### 验证

- typecheck、build、scrub、`pnpm test` 通过；单测 30 项：新增 `task-skip-cache.test.mjs` 两项（7 天过期、账号/课程隔离、重复发现不延长有效期）及 classifyPendingAttachments 的 hasNonWorkContent/文档 pending 断言。
- README 设置截图重新拍摄，确认设置页缓存区域有「任务点跳过缓存」行；三张截图标号更新到 v1.0.15。
- **未做真实账号端到端**：实际课程中视频/文档已刷但题目未做节点是否都进入缓存、下次扫描是否跳过、停止/直接关闭后的真实落盘、真实 7 天过期；需要用户实测。
- 打包产物：`release/out/XiaoFeiYu-1.0.15.exe`，113,170,163 字节，SHA-256 `42E4ABBE4D0CA5CEA40C864F1B89E1B6E204C95EA575F18ACFB629FF19967CE1`；`D:\Program Files\XiaoFeiYu` 已同步 1.0.15；未 commit/push/发布。

## 64. v1.0.16：自动续刷设置移到学习通、课程页快捷入口与开刷前提醒（2026-12-19）

- 界面调整：
  - 把「用户占用时自动续刷」整行从「通用」移到「设置 → 学习通」（panel 加 id `settings-chaoxing`），未改设置字段与默认值。
  - `RunPanelProps` 增加 `autoResumeAfterUse` 与 `onOpenAutoResumeSetting`；runProps 从 settings 透传；学习通平台在 `.run__actions` 的倍速下拉和开始刷课按钮左侧渲染 `.run__setting-link`（文字「占用时：自动续刷/手动继续」）。点击调用 `openChaoxingSettings`：setPage('settings') 后延迟滚动到 `#settings-chaoxing`。
  - confirmStart 弹窗在学习通说明后增加：确实需要在别处使用会暂停、不降速/不判失败；设置里可切换自动重试或只手动继续；仍建议不要同时占用。所有平台共用一行：「不要开着 VPN 使用，否则视频无法加载或播放中断。」
  - 关于页注意事项同步加入自动续刷建议与 VPN 提示。README/CHANGELOG/ARCHITECTURE 更新；版本 v1.0.16。
- 验证：
  - dev UI 测试 `v116-ui-check.cjs`：学习通页 `.run__setting-link` 存在且为 `.run__actions` 第 1 个子元素（位于 `.run__rate` 和开始按钮左侧），文字「占用时：自动续刷」；点击后 header 变「小肥鱼刷课 · 设置」，设置面板 `#settings-chaoxing` 含该行、通用 panel 不含该行。
  - 设置截图重拍；三张截图标号 v1.0.16。
  - typecheck、build、scrub、30 项单测通过；打包版启动 version=1.0.16；安装目录已同步。
- 打包产物：`release/out/XiaoFeiYu-1.0.16.exe`，113,181,437 字节，SHA-256 `B8829E3C87FFDCCF7F7527C52960182BC41AD865343D8E8484222F4EC2680424`；`SHA256SUMS.txt`/README/docs/DISTRIBUTION 已同步；未 commit/push/发布。

## 65. v1.0.17：自动续刷改为下拉选项 + 微信分发 v1.0.8 文件排查（2026-12-19）

### UI

- 用户要求不要复选框开关，改成“点击展开的选项卡，和倍速选项卡一个逻辑”，并加详细说明。
- 实现：设置 → 学习通的「用户占用时自动续刷」行改为 `<select className="select">`，选项：`auto`=自动等待并重试续刷，`manual`=只暂停，等我手动点继续；映射到 `settings.autoResumeAfterUse`（true/false），字段和默认值不变。
- 选项下新增 `row__v--stack` 详细说明（检测逻辑、15/30/60 分钟退避最多 3 次、可随时手动继续、手动模式不自动重进课程、平台没有空闲状态查询接口、修改对下次开始刷课生效）。
- 学习通页面底部倍速/开始刷课左侧快捷链接保持，显示当前选项「占用时：自动续刷/手动继续」。

### v1.0.8 微信分发问题排查

- 用户提供出问题文件 `D:\Program Files (x86)\XiaoFeiYu-1.0.8.exe`。
- 实测：大小 113,161,775 字节；SHA-256 `06C81355B1755412726621FAD37CDEEAED621B25FB9C7F7EEBE874EC3BA96185`；版本信息 1.0.8；PE 头 MZ 正常、无签名。
- GitHub Releases API 返回 v1.0.8 附件同样 113,161,775 字节、digest `sha256:06c81355b1755412726621fad37cdeeaed621b25fb9c7f7eebe874ec3ba96185`；`docs/SESSION-HANDOFF` 记录的 v1.0.8 产物大小/hash 一致。因此该文件与官方 GitHub v1.0.8 逐字节一致，不是微信传文件损坏。
- 旧代码根因（见 DEV-NOTES 第 57 节）：v1.0.8 `main.cjs` 固定 CDP 端口 9333（`Number(process.env.CP_REMOTE_DEBUG || ... || 9333)`），端口被占时 Electron 调试端点不可用；`resolveHostPage`/`connectElectronHost` 首次就绪等待偏短，慢启动时会报「内置浏览器没起来 / 窗口没有就绪」；旧 Cookie 可能误判。这些在 v1.0.10 起改为动态端口/等待 30 秒/清旧 Cookie/登录检测修复。
- 结论：微信和 GitHub 下载的同版本字节相同，差异来自运行环境（9333 端口占用、首次启动快慢、已有分区 Cookie/磁盘/杀软扫描等）和版本本身缺陷；GitHub 同版本在别处成功不能说明文件来源有差异。建议升级当前版本，若最新版仍报错导出诊断日志。

### 验证

- dev UI `v117-ui-check.cjs`：`#settings-chaoxing` 行存在、select 两个选项、当前值 auto、复选框数量 0、详细说明 221 字符且含“15 分钟/最多 3 次”。
- typecheck、build、scrub、30 项单测通过；设置截图重拍；打包版 version=1.0.17；安装目录同步。
- 打包产物：`release/out/XiaoFeiYu-1.0.17.exe`，113,172,371 字节，SHA-256 `9EBC73D453FA5D3FF68EE323B0FEB563C9271937942E6B6A8D6BD247A05FFF5B`；SHA256SUMS/README/docs/DISTRIBUTION 已同步。

## 66. v1.0.18：设置说明精简、课程页同步下拉、默认 2x 与保险档位（2026-12-19）

- 用户要求：
  - 自动续刷说明太细，缩成 4 行用户能看懂的文字，去掉平台接口/保守重试细节。
  - 学习通课程页的快捷链接改成和设置一样的下拉选项，和倍速一样；在这里改同步改设置。
  - 全新下载默认倍速改成 2x；去掉 0.75x；1x/1.5x/2x 后加「保险」字样。
  - 更新设置里倍速策略的老描述，加“若要刷限制实际播放时长的课程建议用 1 或 2x”。
- 实现：
  - `DEFAULT_SETTINGS.rateMode` 主进程/渲染层从 `'auto'` 改为 `2`；新装读取默认时生效；已保存设置保持原选择。
  - `CHAOXING_RATE_PRESETS = [1,1.5,2,4,8,16]`；`cxRateLabel` 在 1、1.5、2 后加「保险」；0.75 从预设移除（自定义输入仍按现有 min=0.5 规则）。
  - 倍速策略说明改为：开始刷课初始最高倍速；服务端不认会先压 2x 再 1x；限制实际播放时长的课程建议选 1x/1.5x/2x 保险档。
  - 自动续刷设置下方说明替换为指定的 4 行文案（检测到别处打开任务点暂停 / 自动 15-30-60 最多 3 次 / 手动不自动重进 / 仍建议别同时占用，修改下次生效）。
  - `RunPanelProps.onOpenAutoResumeSetting` 改为 `onAutoResumeAfterUseChange`；课程页 `run__setting-link` 按钮删除，改成 `select.run__autoresume`（自动等待并重试续刷 / 只暂停，等我手动点继续），onChange 调 `updateSetting({ autoResumeAfterUse })`，与设置下拉同步；`openChaoxingSettings` 不再使用已删除。
  - CSS 移除 `.run__setting-link`，新增 `.run__autoresume { width:172px }`；README/ARCHITECTURE/CHANGELOG 更新；版本 v1.0.18。
- 验证：
  - dev UI `v118-ui-check.cjs`：课程页 `.run__autoresume` 位于 `.run__rate`/开始按钮左侧，两个选项；切到 manual 后 `window.cp.getSettings().autoResumeAfterUse === false`；设置页下拉显示 manual 且无复选框；说明为指定四行文案、不含“查询接口/保守重试”；倍速选项为自动最高/1x 保险/1.5x 保险/2x 保险/4x/8x/16x（无 0.75）；测试结束恢复设置。
  - typecheck、build、scrub、30 项单测通过；设置截图与三张截图标号 v1.0.18；打包版 version=1.0.18；安装目录同步。
  - 当前本机 settings.json 的 rateMode=2（未覆盖用户已有设置）；新装默认由 DEFAULT_SETTINGS 控制。
- 打包产物：`release/out/XiaoFeiYu-1.0.18.exe`，113,165,750 字节，SHA-256 `AF6072575D3627B260465924B70860F6CED3FBB16D288772D65789CF83807D78`；SHA256SUMS/README/docs/DISTRIBUTION 已同步。


## 67. 文案与 GitHub 文档同步审计（2026-12-19，v1.0.18 重打包）

- 审计范围：`App.tsx` 全部用户可见文案、README、CHANGELOG、ARCHITECTURE、ACCOUNT-AUDIT、DEV-NOTES、DISTRIBUTION、REVERSE-NOTES 及 CI 配置；历史开发记录保留原样，只在顶部加“当前版本说明”。
- 已同步：
  - README：顶部能力说明由“只处理视频任务点”改为“视频/文档/PPT 等非题目任务点”；快速开始、倍速阶梯、每门课初始倍速、首次启动默认（学习通 2x）、收尾自检步骤和“刷完还有未完成”FAQ 同步到全量自检/手动跳过/纯题目不算失败；数据与隐私改为说明有效期缓存过期裁剪、保留 auth.json；任务点跳过缓存与自动续刷下拉已在 README 中。
  - 关于页：默认倍速（新装 2x）、保险档、自动续刷在设置与课程页双入口同步。
  - `docs/ACCOUNT-AUDIT.md`：登录检测从旧版“只看 URL”更新为 Cookie/课表接口回执，增加登录前清旧 Cookie 与 `runtime/task-skip-cache.json` 数据项。
  - `docs/ARCHITECTURE.md`：数据目录加入 `runtime\task-skip-cache.json`，说明浏览器缓存清理只裁剪过期跳过项、不删有效记录。
  - `docs/DEV-NOTES.md` 顶部增加 v1.0.18 当前版本说明；第 57–66 节为最新变更，前面旧引擎内容标注为历史。
  - `README.md` 当前文件校验同步为重新打包后的 v1.0.18；`docs/DISTRIBUTION.md` 同步版本/大小/哈希；`SHA256SUMS.txt` 与 `release/out/SHA256SUMS.txt` 同步。
- 打包：因为关于页文案有改动，v1.0.18 重新打包（版本号未变）：`release/out/XiaoFeiYu-1.0.18.exe`，113,165,750 字节，SHA-256 `AF6072575D3627B260465924B70860F6CED3FBB16D288772D65789CF83807D78`；`D:\Program Files\XiaoFeiYu` 已同步 1.0.18。
- GitHub 状态：本地 GitHub 文档（README/CHANGELOG/docs）已同步；未 commit/push，GitHub 远端当前仍是 v1.0.8 的旧文档/Release，需用户确认后整体提交推送。
- 验证：typecheck、build、30 项单测、scrub 通过；打包版启动 version=1.0.18；截图版本标签 v1.0.18。
