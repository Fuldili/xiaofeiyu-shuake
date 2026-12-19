# 账号 / 课表 / 会话 子系统审计

> 2026-12-06 初版；2026-12-14 按内置浏览器收尾更新；2026-12-19 按 v1.0.18 同步登录检测与任务点跳过缓存。
> 这个文件记录每条链路的**约定**和**已知风险**，以后改这块先读它，别再靠打补丁。

## 一、数据存放

| 东西 | 位置 | 说明 |
|---|---|---|
| 账号表 | `runtime/auth.json` | `{ platform: { active, accounts:[{id,label,at}] } }` |
| 内置浏览器存储 | `Partitions/<platform>-<account>/` | 每个账号独立 partition，换账号=换存储 |
| 课表缓存 | `catalog/<platform>-<account>.json` | 老版本是 `<platform>.json`，读的时候回退 |
| 任务点跳过缓存 | `runtime/task-skip-cache.json` | 视频/文档/PPT 已刷、仅题目未做的节点；7 天有效，按平台+账号+课程隔离；浏览器缓存清理不删有效记录 |
| 主题 | `theme.json` | — |

**不变量**：
1. 每个账号一个宿主窗口（partition = platform-account）；登录显示窗口期间，同平台不能同时跑任务。宿主窗口按 `__cpHostKey` 识别，不能按 `ctx.pages()` 顺序猜。
2. 课表缓存的 `platform` 字段必须等于文件名里的 platform（service 里有断言，不匹配直接报错）。
3. 账号记录**只在用户主动退出时删除**；任何"判定失败"都不许删（上一版就是因为这个把账号弄丢的）。

## 二、每条链路的当前实现

### 登录 `session.login {platform, account?}`
1. 账号 id = 指定值 → 否则当前 active → 否则 `default`
2. 开**可见**宿主窗口（1000×720，可聚焦）
3. 登录前清掉当前账号分区的旧认证 Cookie，避免旧 Cookie 被当成新登录
4. 轮询 `auth({navigate:false})`：学习通看分区认证 Cookie（`_uid`/`SESSID`/`UID`），雨课堂看课表接口回执（`errcode=0`）；不再依赖页面离开登录 URL
5. 检测到登录 → 等约 2.5s 让 Cookie 落盘 → **藏窗**
6. 用同一 partition 重新开后台会话，跑 `auth({navigate:true})` **复核**（最多 3 次）
7. 复核通过才写 auth.json 并广播 `auth.done`

风险：第 5 步如果页面被风控（`antispiderShowVerify.ac`）挡住，会判未登录 → 抛 NEED_LOGIN。现在会识别成 CAPTCHA 并自动开窗。

### 刷新课表 `catalog.list {platform}`
1. 用当前账号开 headless 会话
2. `adapter.listCourses` → 解析课程列表
3. **合并缓存**：新名字是班级名、旧名字是课程名时保留旧名字（雨课堂列表只有班级名）
4. 写缓存 + 广播

风险：学习通列表页可能是反爬页；已单独识别。

### 同步进度 `catalog.syncProgress {platform, limit}`
- 学习通：进课程页读"已完成任务点 x/y"，**一门约 6~9 秒**
- 雨课堂：调章节接口，**一门约 2 秒**，顺手补课程名
- 有 `__sync` 标记的事件只更新数字/名字，不动勾选

### 切换账号 `session.switchAccount {platform, accountId}`
1. 改 auth.json 的 active
2. 关掉**其它账号**的会话（当前只保留一个活动账号会话）
3. 广播 `auth.done`，界面重新拉 states + 刷新课表

### 退出 `session.logout {platform, account?}`
1. 关会话
2. 通知主进程对该账号 partition 执行 `clearStorageData()` + `clearCache()`（不是删系统 Chrome 的 Cookie 文件）
3. 从 auth.json 移除该账号（**只删这一个**）
4. 删该账号的课表缓存

## 三、已知风险 / 未验证

| 项 | 状态 |
|---|---|
| 多账号「添加账号」 | 宿主窗口按 partition/key 隔离；已用非默认账号夹具跑过嵌入/显示隐藏测试，真实第二账号扫码仍需人工验收 |
| 学习通风控 | 现在会被识别成 CAPTCHA 并自动开窗；用户需手动过验证码 |
| 代理 | 系统浏览器时代的直连/代理开关已删除，内置浏览器按 Electron 默认网络环境运行；需要代理时在系统层处理 |
| 雨课堂首次刷新 | 课程名要等后台同步（约 2 秒/门）才补齐；已加缓存合并，刷新后不会打回班级名 |

## 四、这次改了什么

1. **退出进程**：`app.quit()` 在 window close 回调里会被吞 → 改成 `hardQuit()`（延迟 + `app.exit(0)` + kill core + destroy tray）
2. **平台串台保护**：`listCatalog` 断言 `catalog.platform === id`；界面渲染前也校验一次
3. **课程名不再被打回班级名**：刷新时用缓存里的课程名兜底
4. **登录态失效**：只把界面切回「登录」，不删账号
5. **章节抓取**：回到"等 7 秒再点"的稳版本，只加了"已拿到就提前结束"
