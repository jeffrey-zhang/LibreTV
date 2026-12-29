# 更新日志

本文件记录本分支所有正式版本的变更，格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

本分支使用**独立的版本线（`1.x`）**，与上游 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV)
的版本号解耦：上游继续用自己的编号，本分支从 `1.0.0` 起独立递增。发布流程见
[`docs/releasing.md`](./docs/releasing.md)。

`1.0.0` 的段落为人工撰写的基线；此后每个版本的段落由 `scripts/release.mjs` 按 conventional commits
自动生成并前插到本文件（分组：新功能 / 修复 / 性能 / 重构 / 文档 / 测试 / 构建与 CI / 其他）。

## [1.1.0] - 2026-12-29

### 新功能

- **history**: 历史面板改显示最后检查时间与「更新至 N 集」 (2d09f5a)

**完整对比**：[v1.0.4...v1.1.0](https://github.com/jeffrey-zhang/LibreTV/compare/v1.0.4...v1.1.0)

## [1.0.4] - 2026-12-28

### 修复

- **history**: 观看历史集数刷新修复（首开强制 + 失败退避 + 面板显式读库） (7ae0eb1)

**完整对比**：[v1.0.3...v1.0.4](https://github.com/jeffrey-zhang/LibreTV/compare/v1.0.3...v1.0.4)

## [1.0.3] - 2026-12-15

### 修复

- **tvbox**: 分类栏默认只下发 9 个一级分类 (57f04d5)

**完整对比**：[v1.0.2...v1.0.3](https://github.com/jeffrey-zhang/LibreTV/compare/v1.0.2...v1.0.3)

## [1.0.2] - 2026-12-15

### 文档

- readme typo update (7eb541b)

**完整对比**：[v1.0.1...v1.0.2](https://github.com/jeffrey-zhang/LibreTV/compare/v1.0.1...v1.0.2)

## [1.0.1] - 2026-12-15

### 文档

- **releasing**: 补充跳过标记的匹配范围说明（commit 正文命中也会跳过） (976e9bf)

**完整对比**：[v1.0.0...v1.0.1](https://github.com/jeffrey-zhang/LibreTV/compare/v1.0.0...v1.0.1)

## [1.0.0] - 2026-12-15

本分支第一个正式版本。在上游 LibreSpark/LibreTV 的基础上，补齐了自托管场景最缺的几块：
**服务端缓存与预取**、**TVBox 苹果 CMS 聚合接口**、**聚合发现页**、**统一分类体系与源配置持久化**，
并做了一轮以「不卡、不挂、不写坏」为目标的稳定性修复与部署加固。

### 新功能

**服务端缓存（两个独立的桶）**

- 媒体分片桶（`.cache/segments`）：URL 经 SHA256 命名落盘，`mtime` 做 LRU、旁路 `.meta` 记录写入时刻做 TTL，写入用「临时文件 + rename」保证原子性；默认上限 4GB / TTL 72 小时 / 单条 32MB；不缓存播放列表。
- 封面图桶（`.cache/images`）：扩展名白名单 + 上游 `content-type` 必须是 `image/*`，默认上限 512MB / TTL 24 小时 / 单条 1MB，可单独关闭。分桶的原因：发现页切一次分类要重建约 60 张封面，与分片共用一个配额时会把「正在播但暂时没读」的分片挤出 LRU。
- 命中响应带 `X-Cache: HIT` / `X-Image-Cache: HIT`；`/api/status` 增加 `serverCache`（含图片桶 `images`）、`serverWarm`、`discoverWarm`、`startedAt`、`uptimeSeconds`、`tvboxApi` 字段。

**服务端预取**

- 播放列表一到达就按 6 路并发把后续分片先下到本地，默认向后预取 100 片；拖动进度条时预取窗口跟着移动；空闲 10 分钟自动停。
- 预取会话有软顶（4 个，只淘汰闲置会话）与硬顶（8 个，无条件淘汰最久没活动的），快速切台不会把并发堆到上百路。
- singleflight 防惊群：同一分片的并发请求只回源一次，其余等待者等写盘完成后重查缓存；带 `Range` 的请求直接回源、不入缓存。
- 连接复用（按 strict / allowPrivate / proxy 三种口径隔离的连接池 + keep-alive），逐跳 SSRF 校验不变。

**多源测速择优与播放回退**

- 同一影片的多个线路并发测速，按实测响应速度择优；代理链路播放失败时自动回退直连（每集一次额度，防死循环）。

**TVBox 苹果 CMS 聚合接口**

- `/api/tvbox/cms`：一条配置聚合全部点播源，同名影片合并成一条、各站线路并列成多条线路（在 TVBox 里就是「切换线路」）。
- 兼容真实请求形态：`?ac=list`（分类列表）、`?wd=`（聚合搜索）、`?ac=detail&ids=`（详情，**只按 `ids` 判定**——TVBox 的搜索请求带 `ac=detail` 却不带 `ids`）、`?ac=class`（分类）。
- 分类栏 92 项（9 个一级 + 83 个可见二级，二级名带 `一级·` 前缀；`TVBOX_CLASS_LEAVES=0` 只返回一级）。
- 播放地址走 `/api/tvbox/play` 中转：取回原始列表后把分片地址改写到本站 `/api/proxy`，于是 TVBox 的分片也命中服务端缓存并触发预取。
- 下发地址按电视实际访问的 Host 生成（优先 `x-forwarded-host`），`localhost` / 局域网 IP / `xxx.local` 都能用。
- 口令鉴权支持 `?t=<口令>`（取 `TVBOX_TOKEN`，未设置时退回 `PASSWORD`）；服务端会剔掉与当前口令相同的那个 `t`，剩下的当分类 id（`pickCategoryId`），避免「口令遮住分类」。

**聚合发现页 `/discover.html`**

- 独立静态页（不依赖前端构建），分类与片源都从服务端取（`/api/categories` + `/api/sources`），取不到就明确报错、不回退硬编码。
- 内容统一走 `/api/discover/list`，服务端内部只调 `aggregateList`——与 TVBox 聚合接口同一条取数链路，两边内容一致是结构性保证。
- 两级分类（9 个一级 + 二级 chip）、按更新时间筛选（全部 / 今日 / 近 7 天 / 近 30 天）、按片源勾选子集、同名影片合并（卡上标「等 N 个源」）、「耽美」目录型分类按年份筛选。
- 片源行末尾「＋ 管理源」可在浏览器里增删源，写回服务端后发现页 / TVBox / 搜索立即生效；顶栏与播放页都有入口，返回发现页时恢复离开前的筛选状态。

**统一分类体系与源配置持久化**

- `src/lib/categories.ts` 成为唯一分类定义（9 个一级 / 84 个叶子 / 92 项 TVBox 分类 / 旧 id 别名），发现页与 TVBox 都从它派生，不再各维护一套。
- 匹配规则改为「中文分类名精确匹配」，采集站分类名穷举、零歧义（`古装片` 不再命中 `古装仙侠`）；`pattern` 只作兜底。
- 一级分类取数时展开该一级下所有叶子、逐站解析 `type_id`，按页轮转取 3 个并发请求合并——翻页换一批叶子，持续翻页可覆盖全部二级。
- 源配置改为服务端唯一一份（`data/sources.json` 快照模型）：文件存在即唯一权威，不存在用 `DEFAULT_SOURCES` 作种子；原子写 + `.bak` 备份 + 写操作串行化；`GET/POST/DELETE /api/sources`、`SOURCES_MAX`、`SOURCES_LOCKED`。
- 分类内容加服务端缓存层（发现页与 TVBox 共用一份，源集合变更自动失效）与后台定时预热（默认 30 分钟一轮）。

**其他**

- 浏览器点播 m3u8 默认包装成本站 `/api/proxy`（`NEXT_PUBLIC_SERVER_MEDIA_PROXY=0` 可整体回滚为直连），分片才会命中缓存、播放列表才会触发预取。
- 客户端缓存并发数可调（2~6 路，默认 6），设置面板显示已缓存分片数、占用空间、集数，支持一键清空。
- 宽屏 / 大屏适配：主内容区与顶栏去掉最大宽度限制，播放器按视口高度自适应。
- `DISABLE_AUTH=1` 免密开关（仅限个人设备 / 可信局域网）。
- 精选直播源探活工具 `tools/refresh-live.py`（逐频道探活到分片一级，列表不随仓库分发）；榜单目录刷新工具 `tools/refresh-bl.py`。
- 部署加固：`deploy/start.sh`（读 `.env` → 单实例保护 → `exec node server.js`）、`deploy/com.libretv.server.plist`（launchd `RunAtLoad` + `KeepAlive`）、`scripts/deploy-local.sh`（停服务 → 换产物 → 重启，保留本地配置）、`scripts/sync-upstream.sh`（同步上游并提示冲突热点）。

### 修复

- **整链超时改为无进展看门狗**：原先 `REQUEST_TIMEOUT` 按整条响应计时，拖动 / 直链 mp4 在 8 秒被切断；改为「等响应头超时 + 响应体无进展超时」两段，慢而持续吐字节的源可以完整下载完，0 字节悬挂仍会被中止。
- **超 32MB 的响应不再写半截**：溢出判定被 clamp 后恒为真，100MB 的响应只缓存了前 32MB；改为 `overflowed` 标记 + `content-length` 预判。
- **写流补 `error` 监听**：磁盘写满时不再触发 `uncaughtException` 让整进程退出。
- **缓存淘汰真正生效**：淘汰扫描结束后等落地再继续，写完一片不会停在超限状态；并发扫描互斥，`/api/status` 报的数字与淘汰判定同源。
- **部分结果不再钉住半小时**：软死线到点返回的部分结果不覆盖已有的完整缓存、TTL 压到 ≤ 20 秒，并带 `X-Cache-Partial: 1`。
- **切分类不再显示旧内容**：发现页切分类改用代次令牌，旧请求的结果不会渲染进新分类、也不会污染已见集合。
- **host 闸门跨编译层共享**：同 host 的并发配额原先每个编译层各一份（实际 6 并发），改挂 `globalThis`；`source-rank` 探测与 `aggregateDetail` 补齐闸门。
- **HIT 路径零拷贝**：32MB 条目命中时峰值内存从 64MB 降下来（改用零拷贝视图）。
- **预取不再污染 LRU**：命中检查用 `touch: false`，预取读写不会把条目顶到队首。
- **写失败不再删他人的 meta**：`dropMetaIfOrphaned()`，避免条目永不过期。
- **缓存响应 `Cache-Control` 分档**：媒体与图片保持 `public`；JSON / 文本跟随鉴权形态（配了 `PASSWORD` 时 `private` + `Vary: Cookie`）；HTTP 206 一律 `private`，避免共享缓存把 A 用户的鉴权响应喂给 B 用户。
- **TVBox 分类栏 92 项**：目录型内部叶子（耽美「精选」）标记 `hidden`，不单独出现在电视端分类栏。
- **发现页去重键补上年份**，与服务端合并键对齐。
- **加 / 删源后立即生效**：源集合变更即让分类缓存失效；口令部署下 `/api/tvbox/cms` 的响应头降级为 `private` + `Vary: Cookie`。
- **部署脚本参数顺序**：`--no-build` 不再被当成目录名。
- **standalone 包不再打进缓存**：构建产物里混入 487MB 陈旧分片的问题修掉，包体 557M → 70M。

### 性能

- 分类内容接口加服务端缓存层（`DISCOVER_CACHE_TTL`，默认 90 秒），发现页与 TVBox 共用一份。
- 分类内容后台定时预热（`DISCOVER_WARM_*`），访问直接命中热缓存；最近有用户请求时自动让路。
- 出网连接池复用（keep-alive），省掉每个分片的 DNS + TCP + TLS 固定开销。
- 聚合列表软死线（`AGGREGATE_SOFT_DEADLINE_MS`，默认 4000ms）：不必等最慢的源，未完成的源继续在后台跑。

### 文档

- `README.md` 全面重写：以「项目定位 + 特色功能」为核心，环境变量表、部署运维细节、相对上游的改动清单分别移到 `docs/configuration.md`、`docs/operations.md`、`docs/upstream-diff.md`。
- 新增 `docs/releasing.md`（版本规则与发布流程）、`CHANGELOG.md`（本文件）。
- `docs/` 下保留架构审查、缺陷排查与修复报告等过程文档。

### 测试

- 用例规模从上游的 500+ 扩到 **1024 个用例 / 73 个测试文件**，新增覆盖：缓存读写与淘汰、预取会话软硬顶、跨源同名合并与分类映射、TVBox 聚合接口各分支、代理流式与溢出边界、无进展看门狗、发现页代次令牌、partial TTL、host 闸门跨实例、进程启动时刻等。

### 构建与 CI

- 新增 `.github/workflows/ci.yml`：push / PR 跑 typecheck + lint + test，Node 22 / 24 / 26 三线矩阵。
- 新增 `.github/workflows/sync-upstream.yml`：每天自动调用 GitHub `merge-upstream` API 同步上游。
- 新增 `.github/workflows/release.yml`：push 到 `main` 自动按 conventional commits 计算版本、生成 CHANGELOG、打 tag、构建 standalone 包与 SHA256SUMS 并创建 GitHub Release。
- `.github/workflows/release-standalone.yml` 的打包步骤并入 `release.yml` 后删除（原文件仅在打 tag 时触发，与新流程职责重复）。
- `docker-publish.yml` 改为由 `release.yml` 在发布后 dispatch（多架构镜像 `linux/amd64` / `linux/arm64` 推到 GHCR，Docker Hub 凭据未配置时自动降级为仅 GHCR）。

### 其他

- `.gitignore` 增加 `dist/`（release 产物目录）。
- 新增 `CHANGELOG.md` 与 `docs/releasing.md`。

**首个版本**：[v1.0.0](https://github.com/jeffrey-zhang/LibreTV/releases/tag/v1.0.0)
