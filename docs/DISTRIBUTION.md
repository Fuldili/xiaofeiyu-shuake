# 国内分发与文件存放建议（2026-12-18 调研）

> 对象：`XiaoFeiYu-1.0.18.exe`（约 108 MiB / 113,165,750 字节，Windows x64 单文件便携版，未签名）。
> 本文只给发行与排障建议；平台规则、容量和价格会变，正式上线前以各平台当时页面为准。

## 一、先给结论

- **登录类故障不是微信/QQ 传输损坏的典型表现，主因已定位在软件自身**：v1.0.10 修复了无边框登录窗无关闭入口、登录确认框被登录窗遮住、扫码后页面停在登录 URL 时登录检测不触发、旧 Cookie 误判、登录页加载失败被吞成白框、固定 9333 CDP 端口冲突、首次宿主页只等 15 秒等缺陷。详见 `CHANGELOG.md` 与 `docs/DEV-NOTES.md` 第 57 节。
- 聊天软件发文件本身通常按原字节传输，但会受文件大小/类型限制、下载不完整、被安全软件隔离或重命名等影响。**用 SHA-256 区分文件问题与程序问题**：哈希不一致或不能自解压启动 → 文件问题；哈希一致仍卡登录 → 程序/本机环境问题。
- **113 MB 文件的零成本主下载：AtomGit Release**（单个附件官方助手口径 2 GB，公开附件可匿名下载）；**Gitee Release 普通仓库单附件 100 MB，放不下当前 exe**，适合放源码和 README；**蓝奏云免费档通常 100 MB 上限，也不适配**；**Gitee Pages 已下线**。
- **零成本备用**：CNB Release（单文件上限 64 GB，100 GiB 免费对象存储，需实名）+ 小飞机网盘（官方应用说明：≤500 MB 分享免登录下载）。
- **有备案域名时的低预算主方案**：EdgeOne Pages 做落地页 + 七牛 Kodo/CDN 或腾讯 COS / 阿里 OSS 绑定已备案域名放 exe。无备案时可用 COS/OSS 默认域名承载 exe，但默认域名不能做 HTML 落地页，且政策可能变化。
- **传播以内容平台为主**：B 站教程、知乎长文、小红书场景笔记、QQ 群/频道答疑、目标贴吧按吧规发教程。统一官方入口，不在公开内容里批量贴 QQ/微信/二维码或诱导私信；工具类内容可能被平台审核，保留镜像与申诉材料。

## 二、当前版本下载与校验

- 文件：`XiaoFeiYu-1.0.18.exe`，113,165,750 字节
- SHA-256：`AF6072575D3627B260465924B70860F6CED3FBB16D288772D65789CF83807D78`（同 `SHA256SUMS.txt`）
- 给用户的 PowerShell 校验：`Get-FileHash .\XiaoFeiYu-1.0.18.exe -Algorithm SHA256`
- 微信/QQ 传文件时同时发 `SHA256SUMS.txt`；若回传的哈希不一致，先重传或用网盘重新下载，不要继续排查登录问题。
- 旧版用户卡在登录窗时：等待约 15 秒会自动按关闭超时退出，或在任务管理器结束 `XiaoFeiYu.exe`；升级到 v1.0.18 后登录窗右上角可直接关闭。
- 当前 `app.checkUpdate` 只读 GitHub API；国内用户自动检查更新可能失败，发版时应在 QQ 群公告、AtomGit README 和落地页同步版本与校验值。后续如要把检查更新也迁到国内，可把版本清单 JSON 放对象存储，并让客户端优先读国内清单、GitHub 作为备用。

## 三、渠道与容量对比（查询日 2026-12-18）

| 渠道 | 容量/规则 | 接收方是否登录 | 对 113 MB exe 的适用性 |
|---|---|---|---|
| Gitee Release | 单附件 ≤100 MB（GVP 200 MB），仓库附件总量 1 GB 起 | 否 | 普通仓库放不下 113 MB；放源码/README，外链二进制 |
| AtomGit（原 GitCode）Release | 官方助手答复单附件 2 GB、总容量不限；公开附件可匿名下载 | 否 | **首选主通道**，上传前在发行版页确认当前配额 |
| CNB Release | 附件插件单文件 64 GB；免费对象存储 100 GiB；发布需实名 | 公开附件匿名可下 | **适合做第二镜像**，配置比 AtomGit 略重 |
| 小飞机网盘 | 官方应用说明：≤500 MB 分享免登录、无格式限制；免费空间约 10 GB | 否 | **适合做零成本备用**；小厂产品，SLA/持续运营风险需考虑 |
| 123 云盘 | 2026-12 起免费用户不再默认送月度下载流量；100 GB 分享流量包限时 12 元；>100 MB 免费快传仍在排期 | 免费分享通常要登录；购买分享流量包可开游客免登录 | 免费路径不适配；付费流量包可做临时备用（约 840–885 次下载） |
| 蓝奏云 | 免费档通常单文件 100 MB；官方 FAQ 只写“文件升级”未列数值 | 否 | 113 MB 超限；只有 7z 压到 100 MB 内或购买升级才可用 |
| 夸克 / 阿里云盘 / 天翼云盘 | 免费空间有，但分享常需登录/保存/客户端 | 是 | 不适合作为免登录主通道 |
| Gitee Pages | 官方反馈已下线，暂无恢复计划 | — | 不采用 |
| AtomGit Pages | 社区 2026 示例可启用，默认 `gitcode.host` 子路径；官方完整指引较少 | 否 | 可选增强，先在测试仓库验证；README 才是保底落地页 |
| EdgeOne Pages | 免费项目单文件 25 MB、专业版 100 MB；只能用 HTML/CSS/JS 等 | 否 | 只放落地页，不能放 113 MB exe；中国大陆自定义域名需 ICP 备案 |

## 四、对象存储/CDN 要点

- **腾讯云 COS**：2024-01-01 后新建存储桶的默认域名不支持任何类型文件预览，apk/ipa 不支持下载；exe 可按附件下载。绑定中国大陆自定义域名要求网站 ICP 备案（仅 App 备案不满足）。标准存储约 0.118 元/GiB/月，外网下行约 0.5 元/GiB。
- **阿里云 OSS**：默认域名可直下 exe（特定类型强制下载）；中国大陆 Bucket 绑定自定义域名须 ICP 备案，非中国大陆 Bucket 不需要。标准存储约 0.12 元/GiB/月，外网流出忙时 0.50 元/GiB。
- **七牛云 Kodo/CDN**：测试域名禁止下载 exe，必须绑定已备案自定义域名。实名后 10 GB 存储、每月 10 GB 中国大陆 HTTP 下载流量免费；超出约 0.24 元/GB（HTTP）/0.28 元/GB（HTTPS）。
- **成本基准**：113 MiB × 1000 次 ≈ 110.35 GiB，COS/OSS 忙时约 55 元/千次；七牛约 24–31 元/千次；存储费可忽略。务必在云控制台设置流量/费用告警。
- **个人 ICP 备案注意**：个人备案网站内容通常限个人博客/个人空间等，接入商对“软件下载站”审核口径不同；若页面有商业宣传、广告或付费，应按实际主体性质处理。不要用虚假用途备案，也不要绕过备案用大陆 CDN 自定义域名。

## 五、三套推荐组合

### A. 零成本（无域名、无备案）——先做这套

1. 源码和 README 镜像到 Gitee（只放源码、文档、校验值，不放 113 MB Release 附件）。
2. 在 AtomGit 建公开仓库，同步 README，创建 Release 上传 `XiaoFeiYu-1.0.18.exe` 与 `SHA256SUMS.txt`；把 README 作为官方下载导航页。
3. 在 CNB 建 Release 镜像（可选但推荐），公开下载匿名可用。
4. 小飞机网盘上传同一 exe 作为备用下载，公告中标注与 Release 相同 SHA-256。
5. 自建 QQ 群/频道做答疑和版本公告；群文件可放安装包和校验值，但 QQ 群不是唯一入口。
6. 在 AtomGit 测试仓库确认 Pages 是否可启用；可用则把 README 同步成静态页，不把 Pages 作为唯一入口。
7. 发布后用无登录浏览器窗口实测两个 Release 链接均可完整下载；不要只测自己已登录的浏览器。

### B. 低预算（有域名，可选备案）

- 有备案域名：EdgeOne Pages（或自有静态站）做落地页；七牛 Kodo + CDN 绑定已备案域名承载 exe（流量单价最低）；AtomGit/CNB 做镜像；123 云盘 100 GB 分享流量包做突发备用。
- 无备案域名：继续用 A 方案；如必须自有域名，可评估中国香港的 COS/OSS + 自有域名（无需 ICP，但大陆访问质量需实测），不建议作为唯一主入口；123 云盘付费分享流量包可作免登录备用。
- 落地页内容和 README 统一维护：版本、大小、SHA-256、系统要求、隐私说明、已知问题、反馈入口、镜像链接。

### C. 规模化

- 完成真实主体的 ICP 备案；落地页走 EdgeOne Pages 或自有静态站；对象存储 COS/OSS + CDN + 已备案域名承载 exe；开启日志、下载量/费用告警和防盗链评估。
- 保留 AtomGit/CNB 免费 Release 作为溢出与容灾镜像；活动期可用网盘流量包。
- 预算允许时购买代码签名证书并积累 SmartScreen 声誉；继续保留源码、SHA-256、隐私说明和 Issue 反馈。

## 六、传播渠道

| 渠道 | 适合内容 | 注意 |
|---|---|---|
| B 站 | 2–3 分钟安装/使用演示、更新说明、常见报错 | 简介/置顶放一个官方入口；不刷链接、不在画面里引导站外联系方式 |
| 知乎 | 原理、隐私、MIT、为什么只处理视频、经验长文 | 作者身份披露；一篇只给一个官方入口，避免垃圾广告 |
| 小红书 | 真实使用笔记、对比图、安装排障 | 不放外链/二维码，不写“私信发安装包”等站外导流话术 |
| QQ 群/频道 | 种子用户群、答疑、版本公告、群文件分发 | 群主/管理员维护群文件与置顶校验值；不群发广告、不传修改版 |
| 百度贴吧 | 目标学校/相关吧的教程，先读吧规、联系吧主 | 直接贴外链常被删或过滤；以教程内容为主 |
| 微信公众号 | 版本说明、教程存档 | 个人号外链能力有限；不要作为唯一下载入口 |

统一原则：不买刷量、不批量私信、不用谐音/二维码规避审核、不教用户关闭杀毒软件；被下架时通过官方申诉渠道处理。工具本身可能触发平台内容审核，至少保留 2 个互相独立的下载入口与一个公告渠道。

## 七、上线检查清单

- [ ] AtomGit Release 上传 exe + SHA256SUMS.txt，匿名窗口下载完整并核对 SHA-256。
- [ ] CNB Release 或小飞机网盘至少完成一个备用入口，并核对 SHA-256。
- [ ] Gitee 源码 README 更新 v1.0.18、下载导航、校验值与已知问题。
- [ ] 落地页/README 不写死临时链接；发版时同步版本号和文件名。
- [ ] 旧版用户排障说明已发群公告（先校验哈希，再升级 v1.0.18）。
- [ ] 下载页明确未签名可能导致 SmartScreen/杀软提示；只描述提示，不提供绕过安全软件的方法。
- [ ] 后续版本检查更新国内可达性已评估（当前 `app.checkUpdate` 仍依赖 GitHub API）。

## 八、主要来源

- Gitee Release 附件大小：https://help.gitee.com/repository/release/create
- Gitee Pages 下线反馈：https://gitee.com/oschina/git-osc/issues/IC6I0L
- AtomGit 发行版操作：https://docs.atomgit.com/docs/help/home/org_project/project_manage/release_management/release_operations/
- AtomGit/GitCode 官方附件上限答复：https://atomgit.com/GitCode/GitCode-Docs/discussions/1497
- AtomGit 匿名下载附件接口：https://raw.atomgit.com/gitcode-dev/atomgit-api-doc/raw/2e1a554536df9801d996123a81bdf6f01a1d886a/docs/14.release/224.download_the_release_attachment_from_the_repository.md
- CNB 附件插件（64 GB）：https://cnb.cool/cnb/plugins/market/-/git/raw/main/plugins/cnbcool/attachments/README.md
- CNB 定价与实名：https://docs.cnb.cool/zh/saas/pricing.html 、 https://docs.cnb.cool/zh/saas/terms.html
- 小飞机网盘应用说明：https://r.app.xiaomi.com/details?id=com.xiaofeiji.app.disk
- 123 云盘 2026-12-18 致用户信：https://it.ithome.com/archiver/1/044/196.htm
- 蓝奏云 FAQ：https://www.lanzou.com/q/zh/wt.htm
- 腾讯云 COS 自定义域名备案：https://cloud.tencent.com/document/product/436/36638
- 腾讯云 COS 默认域名规则：https://cloud.tencent.com/document/product/436/102489
- 阿里云 OSS 自定义域名：https://help.aliyun.com/zh/oss/user-guide/access-buckets-via-custom-domain-names
- 七牛云测试域名限制：https://developer.qiniu.com/products/kodo/kodo-console-guide/bucket-management/0-the-new-space
- EdgeOne Pages 直接上传限制：https://edgeone.ai/document/173731777484574720
- EdgeOne Pages 域名与加速区域：https://edgeone.ai/document/175201428435140608
- B 站违规推广治理公告：https://m.bilibili.com/opus/942458606667694096
- 小红书交易导流违规管理细则：https://school.xiaohongshu.com/rule/detail/106/3339
- 知乎社区规范：https://zhuanlan.zhihu.com/p/506696688
- QQ 群文件容量说明：https://kf.qq.com/faq/161223e2Qj2Q161223ZZNzEr.html
