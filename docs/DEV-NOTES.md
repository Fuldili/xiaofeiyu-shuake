# 开发笔记 / 环境坑

> 这些是 M0 搭建过程中真实踩到的，不是理论。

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
章节树里那个知识点也还是「待完成」。热处理卡在 60/64 就是这个。

原因：我们的播放循环在 `currentTime >= duration - 1` 就跳去下一个视频，
**早了 1 秒**。播放器没走到真正的 `ended`，就不会发最后那条 `isdrag=4` 的收尾上报，
服务端只记 playTime、不给通过。

修法：到了结尾再等它自己 `ended`（最多 6 秒），然后多等 2.5 秒让上报发出去。
改完热处理 60/64 → **64/64**。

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
监听页面自己发的 chapter / schedule 响应。这两个参数目前写死 2784 / 3（南昌大学），换学校要改。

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

在「雨课堂验收课」（classroomId `<CLASSROOM_ID>`，108 个视频、0 完成）上真跑了 2 个：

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
