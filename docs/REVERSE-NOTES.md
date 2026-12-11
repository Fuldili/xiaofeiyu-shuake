# 逆向笔记（已实测结论）

> 合并自 `yuketang/README.md`、`chaoxing/README.md` 与 2026-12-01 复核。
> 只写验证过的；推测单独标「待验证」。

## 一、雨课堂

### 接口

| 接口 | 作用 |
|---|---|
| `POST /video-log/heartbeat/` | 进度上报，body = `{heart_data:[...]}` |
| `GET /mooc-api/v1/lms/learn/course/schedule` | 一次返回全部单元完成度（1 = 100%） |
| `GET /mooc-api/v1/lms/learn/course/chapter` | 课程树，含 leaf_id / node_id / leaf_type |
| `GET /c27/online_courseware/assessment/sku_config/{skuid}/` | 课程配置（`video_avail_percent`） |

`leaf_type`：0 = 视频，3 = 章节标题，6 = 作业。

### 心跳字段

```json
{"i":5,"et":"heartbeat","p":"web","n":"ali-cdn.xuetangx.com","lob":"ykt",
 "cp":151.3,"fp":0,"tp":0,"sp":1,"ts":"<毫秒时间戳>",
 "u":<UID>,"c":<COURSE_ID>,"v":<LEAF_ID>,"skuid":<SKU_ID>,"classroomid":<CLASSROOM_ID>,
 "cc":"<32 位大写十六进制，per-video 常量>","d":455.3,"pg":"<LEAF_ID>_yrel","sq":39,"t":"video"}
```

- `cp` 是服务端唯一认的进度字段。
- `cc` 是 per-video 常量，只能从该视频自己的真实心跳里取；视频页加载后 ~9 秒就会自发一条，不用等 30 秒。
- 服务端 `watch_length += Δcp`，**不校验墙钟**：45 秒内报 257 秒，`rate` 直接变 1。
- 完成阈值 `video_avail_percent = 90`。

### 已踩的坑

| 坑 | 现象 | 处理 |
|---|---|---|
| 播放器重置倍速 | `playbackRate` 写 4 后恒为 1 | 劫持原型 setter，getter 回 1 |
| `currentTime` 被回退 | `timeupdate` 里做校正，单步 -10s | 锁 `currentTime` setter |
| 单纯提倍速没用 | 16x 时 `cp` 只按墙钟走 0.87x | 必须改写 `cp`（心跳伪造） |
| 拖拽被记录 | `video_drag=false` | 不 seek，只推 `cp` |

## 二、学习通

### 请求链

```
① GET mooc1.chaoxing.com/visit/stucoursemiddle?courseid=X&clazzid=Y&cpi=Z&ismooc2=1&v=2
   → 302 到课程主页（直接 goto 主页会白屏，必须先走这个入口）
② 主页：mooc2-ans.chaoxing.com/mooc2-ans/mycourse/stu?...enc=<每 session 重新生成>
③ 点「章节」tab（javascript:void(0)，必须真实点击）
   → iframe .../mycourse/studentcourse?courseid&clazzid&cpi&enc2&stuenc
④ 章节 HTML：<div class="chapter_item" id="cur{knowledgeId}" onclick="toOld(courseId,kn,clazzid,0)">
⑤ iframe 内调 toOld() → /mycourse/studentstudy?chapterId=...&enc=...
⑥ 内容 iframe：/mooc-ans/knowledge/cards?...
⑦ 每个任务点一个 iframe：/ananas/modules/video|pdf|ppt|doc/index.html
⑧ 视频元信息：GET /ananas/status/{objectId}?k=<fid>... → {duration,dtoken,length}
```

### 上报接口

```
GET mooc1.chaoxing.com/mooc-ans/multimedia/log/a/{cpi}/{dtoken}
    ?clazzId&playingTime&duration&clipTime&objectId&otherInfo&courseId
    &jobid&userid&isdrag&view=pc&enc&rt=0.9&videoFaceCaptureEnc&dtype=Video
    &_t&attDuration&attDurationEnc&courseEngineInfo=false
```

- 每 60 秒一次，不请求就不报。
- `playingTime` 跟随 `currentTime`，**不按墙钟折算**：8x 播 63 秒，504 秒的视频报满 504。
- `enc` 每次进页面重新生成，不能缓存。
- `isdrag`：3 = 未开始，0 = 正常播放，4 = 播完。

### cards 元信息（2026-12-01 新增结论）★

`/knowledge/cards` 返回体里 `mArg.attachments[]` 每个任务点自带：

```json
{"type":"video","attDuration":627,"playTime":627000,"isPassed":false,
 "attDurationEnc":"...","videoFaceCaptureEnc":"...",
 "otherInfo":"nodeId_...-cpi_...-rt_d-ds_1-ff_1-be_0_0-vt_1-v_6-enc_..."}
```

| 字段 | 含义 | 用途 |
|---|---|---|
| `attDuration` | 任务点时长（秒） | 算预计耗时 |
| `playTime` | 已看时长（**毫秒**） | 精确进度、断点续跑，不用进页面 |
| `property.rt` | `"1"` = 该课程锁 2x | **静态判定倍速上限，不用试跑** |
| `playingCapture` | 1 = 开启观看抓拍 | 风险信号 |
| `silentFaceCapture` | 1 = 静默人脸 | 风险信号 |
| `randomFaceCaptureTimeList` | 非空 = 随机时点弹人脸 | **必须人工，不能硬闯** |

实测：热处理 cards 有 `rt:"1"`（4x 失败、2x 可用）；物理化学无 `rt`（8x 通过）。

**结论：倍速上限静态可判，删掉「拿短视频试跑 4x」这条探测路径。**

### 已踩的坑

| 坑 | 处理 |
|---|---|
| 直接进课程主页白屏 | 必须从 `stucoursemiddle` 入口 302 过去 |
| 「写笔记」引导遮罩 | 轮询点掉「知道了」再 play |
| 一个知识点多个视频 | 严格串行，同时只播一个，否则 drag 值抖动 |
| `preload=none` | 不 play 就拿不到 `duration` |
| video.js 重置倍速 | 劫持 setter（同雨课堂） |
| 一个知识点混合视频 + 文档 | 全部完成才 +1 |
| 文档不走上报接口 | 靠滚动事件，滚到底即完成 |
| 章节树解析 | 按 `id="cur(\d+)"` 切边界，不能用 split + 固定长度 |

### 待验证

- 16x / 更高倍速是否仍有效（8x 已验证）
- `isdrag=4`（播完）是否减分
- 人脸抓拍真正触发时的页面行为与恢复方式
- 验证码 `/verifyCode/studychapter` 的触发阈值
