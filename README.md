# LibreTV · 自托管增强版

[![release](https://img.shields.io/github/v/release/jeffrey-zhang/LibreTV?label=release)](https://github.com/jeffrey-zhang/LibreTV/releases)
[![ci](https://img.shields.io/github/actions/workflow/status/jeffrey-zhang/LibreTV/ci.yml?branch=main&label=ci)](https://github.com/jeffrey-zhang/LibreTV/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/jeffrey-zhang/LibreTV)](./LICENSE)
[![node](https://img.shields.io/badge/node-%E2%89%A518-3c873a)](https://nodejs.org)

> 把多个采集站聚合成一个入口：服务端缓存 + 6 路预取让二次播放几乎零等待，一条 TVBox 配置就能在电视上看全部采集源。

基于 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) 的 enhancement 分支，面向**家庭自托管 / 局域网多设备**场景，
持续同步上游变更。技术栈与上游一致：Next.js（App Router）+ TypeScript + Tailwind CSS，播放内核 ArtPlayer + hls.js。

- [特色功能](#特色功能) · [快速开始](#快速开始) · [TVBox 客户端](#tvbox-客户端android-电视--盒子) · [配置](./docs/configuration.md) · [发布与版本](#发布与版本) · [开发与测试](#开发与测试) · [部署与运维](./docs/operations.md) · [同步上游](#同步上游) · [已知限制](#已知限制--注意事项)

> **许可证**：AGPL-3.0-or-later（见 [`LICENSE`](./LICENSE)），与上游一致；再分发或提供网络服务时须同样以 AGPL-3.0 开源并注明修改。

---

## 简介

一台常开的机器（NAS、迷你主机、旧笔记本、Mac）跑本站，手机、平板、电视浏览器、电视盒子在局域网内访问。
同一部剧会被**多台设备、多次**打开，采集站又普遍对单连接限速——所以本分支把「重复回源」这件事搬到了服务端：第二台设备打开同一集几乎不再等采集站；电视端用 TVBox 类客户端时只加**一条**配置就能搜到全部采集站；想在电视上「按分类逛」而不是只知道片名才能搜，有专门的发现页。
不适合的场景：公网多租户大流量站点（缓存与预取状态在**进程内存**中，未做多实例共享，也没有 CDN 级缓存层）。

---

## 与上游的能力对照

上游已有的能力（聚合搜索 / 跨源同名合并 / HLS 播放 / 进度同步 / 换源测速 / 源订阅 / 直播 IPTV / 首页推荐 / PWA）全部保留，逻辑未改动。本分支补的是下面这些：

| 能力 | 上游现状 | 本分支 |
| --- | --- | --- |
| 服务端缓存（多设备共用） | ❌ 只有浏览器本地缓存 | ✅ 媒体分片 + 封面图两个独立桶，命中带 `X-Cache: HIT` / `X-Image-Cache: HIT` |
| 服务端并发预取 | ❌ 无 | ✅ 6 路并发，播放列表一到即开始 |
| TVBox 苹果 CMS **聚合**接口 | ❌ 只有「导入 TVBOX 配置」（一源一条） | ✅ `/api/tvbox/cms`，一条配置聚合全部源，分类栏默认 9 个一级 |
| 聚合发现页（按分类跨源浏览） | ❌ 无 | ✅ `/discover.html` |
| 统一分类体系 + 源配置持久化 | ❌ 分类多处内联；源只存在浏览器 | ✅ `categories.ts` 唯一分类定义；`data/sources.json` 服务端唯一一份 |
| 内容缓存、定时预热与多源测速择优 | ❌ 无 | ✅ 分类内容服务端缓存 + 30 分钟一轮预热；多线路并发测速择优 |
| 浏览器点播走本站代理 | ❌ 直连采集站 | ✅ 默认包装为 `/api/proxy`（可关）；客户端缓存并发 2~6 路可调 |
| 部署与可观测 | 只有 Docker 镜像 | ✅ launchd 托管 / 单实例保护 / `startedAt`·`uptimeSeconds`·`serverCache` 等状态字段 |

---

## 特色功能

### 1. 服务端缓存：媒体分片与封面图两个桶

上游的缓存只在浏览器 IndexedDB 里，只服务那一个浏览器；电视上的 TVBox 直连采集站，完全享受不到。本分支把缓存放到服务端（`src/lib/segment-cache.ts`）：URL 经 SHA256 命名落盘，`mtime` 做 LRU、旁路 `.meta` 记录写入时刻做 TTL（命中刷新 LRU 不会顺带续期 TTL），写入用「临时文件 + rename」保证原子性。

| 桶 | 目录 | 收录 | 默认配额 | TTL | 单条 |
| --- | --- | --- | --- | --- | --- |
| 媒体分片 | `.cache/segments` | `.ts/.m4s/.m4v/.m4a/.mp4/.aac/.key`，**不缓存播放列表** | 4GB | 72h | 32MB |
| 封面图 | `.cache/images` | `.jpg/.jpeg/.png/.webp/.avif/.gif`，且上游 `content-type` 必须是 `image/*` | 512MB | 24h | 1MB |

- **为什么分两个桶**：发现页切一次分类要重建约 60 张封面，和分片共用一个配额时，这些封面会把「正在播但暂时没读」的分片挤出 LRU，播放随即卡顿。分桶后目录、配额、TTL、单条上限完全独立，图片涨到上限也只淘汰图片。
- 命中响应带 `X-Cache: HIT` / `X-Image-Cache: HIT`；带 `Range` 的请求（拖动）直接回源、不入缓存。
- **singleflight 防惊群**：同一分片的并发请求只回源一次，其余等待者等写盘完成后重查缓存；边下发边攒（上限 32MB），客户端断开即停止写入。
- **连接复用**：按 strict / allowPrivate / proxy 三种口径隔离连接池并开启 keep-alive，省掉每片的 DNS + TCP + TLS 握手；**逐跳 SSRF 校验不变**。

### 2. 服务端预取 + 多源测速择优 + 播放回退

- 播放列表一到达，服务端就按 **6 路并发**把后续分片先下到本地（默认向后 100 片）；拖动进度条时预取窗口跟着移动；空闲 10 分钟自动停（`src/lib/segment-warmer.ts`）。
- **会话有软顶和硬顶**：软顶 4 个只淘汰闲置会话（没有在途下载且 60 秒没动静），硬顶 8 个无条件淘汰最久没活动的——快速切台不会把并发堆到上百路，也不会踢掉用户正在看的那条。
- **多源测速择优**：同一影片的多个线路并发测速，按实测响应速度排序；代理链路播放失败时自动回退直连（每集一次额度、跨播放器重建保持，防死循环）。
- 浏览器侧 hls.js loader 命中本地缓存时直接合成响应，并用预取阶段记录的**真实耗时**合成 loader stats（报 0ms 会让 ABR 误判为无限带宽而错误拉高码率）；客户端预取在途去重，播放器缺片时把该片「插队」并中止一个在途任务腾出连接（否则 6 路并发会占满同域连接上限，表现为长时间卡住）。

### 3. TVBox 苹果 CMS 聚合接口

TVBox 只认单个苹果 CMS 接口，上游的配置导入是「一个采集站一条」，电视上只能挑其中一个用。
`/api/tvbox/cms` 把本站的多个源合成**一个**接口：

- 同名影片合并成一条，播放时把各站线路并列成多条线路（在 TVBox 里就是「切换线路」）；
- 兼容苹果 CMS v10 的真实请求形态：`?ac=list`（分类列表）、`?wd=`（聚合搜索）、`?ac=detail&ids=`（详情）、`?ac=class`（分类）。**详情只按 `ids` 判定**——TVBox 的搜索请求是 `?wd=xxx&ac=detail`，带 `ac` 却不带 `ids`，按 `ac` 判定会让电视端「什么都搜不到」；
- **分类栏默认 9 个一级**：TVBox 的分类栏只能把分类在顶部一字排开、没有一级/二级折叠菜单，92 项会拉成很长一行、遥控器极难翻找，所以 `ac=class` 默认只下发 9 个一级（点进去由服务端展开该一级下的全部二级叶子按页轮转，浏览能力不受影响）；需要直接在电视上点二级时设 `TVBOX_CLASS_LEAVES=1` 恢复 92 项（9 个一级 + 83 个可见二级，二级名带 `一级·` 前缀）。各站分类 ID 完全不统一，所以按**中文分类名**去匹配各站自己的 `class` 列表；
- **软死线到点先返回已拿到的结果**：不必等最慢的那个源，超时未完成的源继续在后台跑、下次命中缓存。这类部分结果带 `X-Cache-Partial: 1`，TTL 压到 ≤ 20 秒且**不覆盖**已有的完整缓存；
- **播放地址走本站中转**（`/api/tvbox/play`）：下发的不是采集站 m3u8，而是取回原始列表后把分片地址改写成本站 `/api/proxy`——于是 TVBox 的分片也命中服务端缓存、并触发 6 路预取；
- 地址按电视实际访问的 Host 生成（优先 `x-forwarded-host`），`localhost`、局域网 IP、`xxx.local` 下都能直接用；**口令鉴权**：电视上没有登录流程，允许用 `?t=` 带口令（取 `TVBOX_TOKEN`，未设置时退回 `PASSWORD`）。

### 4. 聚合发现页 `/discover.html`

上游只有「先知道片名再搜」，想「按分类逛一逛」时没有入口。`public/discover.html` 是独立静态页（不依赖前端构建）：

- 分类与片源都从服务端取（`/api/categories` + `/api/sources`），取不到就明确报错、**不回退硬编码**；
- 内容统一走 `/api/discover/list`，服务端内部只调 `aggregateList`——与 TVBox 聚合接口**同一条取数链路**，所以「同分类同页两边内容一致」是结构性保证；
- 两级分类（9 个一级 + 二级 chip）、按更新时间筛选（全部 / 今日 / 近 7 天 / 近 30 天）、按片源勾选子集、同名影片合并（卡上标「等 N 个源」）；内容来自各采集源的视频收集后的聚合；
- 片源行末尾「＋ 管理源」可在浏览器里增删源，写回服务端后**发现页、TVBox、搜索立即生效**，无需重启；顶栏与播放页都有入口，返回发现页会恢复离开前选中的分类、时间范围、片源与已加载页数。

### 5. 统一分类体系 + 源配置服务端持久化

分类此前有两套互不相干的定义（发现页内联 14 个扁平 chip + TVBox 内联 35 项 + 服务端 35 条正则），同一分类两边内容必然漂移。
现在收敛为 **`src/lib/categories.ts` 唯一一份定义**：

| 口径 | 数量 | 说明 |
| --- | --- | --- |
| 一级分类 | **9** | 按内容类型划分的一级分类（完整列表以发现页 / TVBox 分类栏为准） |
| 叶子（二级） | **84** | 二级分类项，按中文分类名精确匹配 |
| TVBox 分类栏 | **9**（默认） | 默认只下发 9 个一级（电视端分类栏只能一行排开、没有一级/二级折叠菜单）；设 `TVBOX_CLASS_LEAVES=1` 恢复 **92** 项（9 个一级置顶 + 83 个可见二级，二级叶子共 84 个，其中 1 个不单独展示） |

> 上表的 84 是「叶子定义数」、92 是「TVBox 全量口径」、9 是「TVBox 默认口径」：发现页始终展示两级（9 个一级 + 二级 chip），TVBox 因客户端限制默认只展示一级。

- 匹配规则是**中文分类名精确匹配**：`古装片` 不会命中 `古装仙侠`、`短片` 不会命中 `短剧`；`pattern` 只作「采集站将来新增分类名」的兜底；
- **一级分类必须展开取数**：多数站的父分类 `t` 返回 0 条，所以点一级分类时服务端把该一级下所有叶子展开、逐站解析各自的 `type_id`，再**按页轮转取 3 个**并发请求合并——翻页换一批叶子，持续翻页即可覆盖全部二级；
- 敏感分类照常保留：`sensitive` 只是 UI 标记，**绝不过滤**；
- 源配置改为**服务端唯一一份**（`data/sources.json` 快照模型）：文件存在即唯一权威，不存在则用 `DEFAULT_SOURCES` 作种子；原子写 + `.bak` 备份 + 写操作串行化；`GET/POST/DELETE /api/sources` 支持在浏览器里增删；`SOURCES_LOCKED=1` 可锁为只读；
- 分类内容加服务端缓存层（发现页与 TVBox 共用一份，源集合变更自动失效）与后台定时预热（默认 30 分钟一轮）。

> ⚠️ **公网安全警告**：写接口默认对「未配置密码的部署」开放，任何访问者都能增删源。对公网暴露时请二选一：
> ① 设 `PASSWORD`（写操作需登录）；② 设 `SOURCES_LOCKED=1`（源只读，只能用 env 配置）。

### 6. 稳定性与可观测

这一版把「卡住、写坏、串数据」三类问题逐个处理掉了（完整清单见 [CHANGELOG](./CHANGELOG.md)）：

- **整链超时 → 无进展看门狗**：原先按整条响应计时，拖动 / 直链 mp4 在 8 秒被切断；改为「等响应头超时 + 响应体无进展超时」两段，慢而持续吐字节的源能完整下载完，0 字节悬挂仍会被中止；
- **缓存不再写半截 / 不再停在上限**：超 32MB 的响应不再只缓存前 32MB（溢出判定曾被 clamp 成恒真）；写完一片等淘汰真正落地再继续，并发淘汰扫描互斥，`/api/status` 的数字与淘汰判定同源；
- **写流补 `error` 监听**：磁盘写满时不再 `uncaughtException` 让整进程退出；
- **切分类不串数据 / 部分结果不钉住缓存**：发现页改用代次令牌，旧请求的结果不会渲染进新分类、也不会污染已见集合；软死线到点的部分结果不覆盖完整缓存、TTL ≤ 20 秒；
- **可观测**：`/api/status` 的 `serverCache`（含图片桶）、`serverWarm`、`discoverWarm`、`startedAt` / `uptimeSeconds`（进程启动时刻与运行秒数，用来判断服务是否刚被重启过）、`tvboxApi`。

---

## 快速开始

需要 Node.js 18+（Docker 镜像内是 Node 22）。

### 使用 Release 包（免构建）

每个版本都会产出与 CPU 架构无关的预构建包（x86_64 / arm64 / armv7），包含本分支的**全部**服务端功能：

```bash
# 从 https://github.com/jeffrey-zhang/LibreTV/releases 下载附件（tarball 与 SHA256SUMS，另附一份第三方 TVBox 客户端 APK）
VER=1.0.0
sha256sum -c SHA256SUMS
tar -xzf "libretv-${VER}-standalone.tar.gz" -C libretv
cd libretv && PASSWORD=your-password PORT=8080 node server.js
```

> 不传 `PORT` 时 standalone 的 `server.js` 默认监听 **3000**（与 Docker 镜像内的 8080 不同）。
> `public/live-curated.m3u`（精选直播列表）不随仓库分发，需要的话运行 `python3 tools/refresh-live.py` 自行探活生成。
> `public/tvbox.json` 里的地址是示例值，部署时请改成你的局域网 IP / 主机名。

### Docker

本仓库自己发布多架构镜像到 GHCR（`linux/amd64` / `linux/arm64`），由 `docker-publish` 工作流在每个版本 tag 上构建：

```bash
docker run -d --name libretv -p 8080:8080 -e PASSWORD=your-password \
  -v libretv-cache:/app/.cache -v "$(pwd)/data:/app/data" \
  ghcr.io/jeffrey-zhang/libretv:latest
```

或用 compose（`docker-compose.yml` 里含完整注释版本）：

```bash
git clone https://github.com/jeffrey-zhang/LibreTV.git
cd LibreTV
echo "PASSWORD=your-password" > .env
docker compose up -d              # 拉取 ghcr.io/jeffrey-zhang/libretv:latest
# docker compose up -d --build    # 或者从源码本地构建
```

- 可用 tag：`<version>`、`<major>.<minor>`、`latest`；固定版本用 `LIBRETV_IMAGE=ghcr.io/jeffrey-zhang/libretv:<version>`（版本列表见 [Releases](https://github.com/jeffrey-zhang/LibreTV/releases)）。
- **镜像在 GHCR**：首次发布后请确认该 package 的可见性为 Public，否则匿名 `docker pull` 会 403。
- **缓存目录**：镜像运行阶段已创建并授权 `/app/.cache`（属主 `nextjs`），默认即可写入 `/app/.cache/segments` 与 `/app/.cache/images`。想让它**在容器重建后仍保留**就挂卷 `-v libretv-cache:/app/.cache`；不挂卷时容器重建即清空（功能不受影响，只是首播要重新回源）。
- **源配置**：`data/sources.json` 挂到 `/app/data`（镜像已 `ENV DATA_DIR=/app/data`），不挂卷则容器重建后源配置回落到 `DEFAULT_SOURCES`。

> 💡 **对外提供服务建议套上 HTTPS**：登录密码在 POST body 中以明文传输。推荐用反向代理（Nginx / Caddy / Traefik）或 Cloudflare 终结 TLS。登录本身**不依赖 HTTPS**：会话 cookie 的 `Secure` 标记按 `x-forwarded-proto` 自动推导；需要强制指定时用 `COOKIE_SECURE`。

### 从源码运行

`npm install` → `cp deploy/libretv.env.example .env` → `npm run build` → `npm start`（监听 8080，详见 [开发与测试](#开发与测试)）。

---

## TVBox 客户端（Android 电视 / 盒子）

**边界先说清楚**：本仓库**只实现服务端**的 TVBox 兼容层——苹果 CMS 接口 `/api/tvbox/cms`、播放入口中转 `/api/tvbox/play`、分片代理 `/api/proxy`。**不开发客户端**，也不对客户端的适配与问题负责。

**客户端下载**：每个 Release 的附件里都附带一份第三方开源客户端 **TVBoxOSC** 的 Java 版 APK（`TVBox_q215613905_20261111-1518-java.apk`），直接从本仓库 [Releases](https://github.com/jeffrey-zhang/LibreTV/releases/latest) 下载即可，不必另找。想换别的版本（java32 / java64 / python 等）可去上游下载页自行挑选：<https://github.com/j4Uq/TVBoxOSC/releases>

> ⚠️ 该客户端由**第三方维护，非本仓库维护**，与本项目无隶属关系。APK 来自互联网，请自行评估来源与安全性（建议核对发布页、校验哈希、必要时自行编译），安装风险自负。

**用途**：装好客户端后，把本服务的聚合接口地址填进「配置地址」，即可获得与发现页一致的搜索、分类与播放体验——**一条配置看全部采集源**，不必逐个添加。

**适用范围**：

| 场景 | 是否适用 | 说明 |
| --- | --- | --- |
| Android TV / 电视盒子 | ✅ | 遥控器操作的大屏场景，TVBox 的主战场 |
| Android 手机 | ✅ | 可用，但手机上有更顺手的网页版 |
| iOS / 桌面浏览器 | ❌ | 用本站网页版即可（浏览器直接打开 `/discover.html`） |
| 只想要网页版体验 | ❌ | 不需要装任何客户端 |

**配置步骤**（可直接复制）：

```text
# 免密部署（DISABLE_AUTH=1 或未设 PASSWORD）
http://<你的主机>:8080/api/tvbox/cms

# 配了 TVBOX_TOKEN 或 PASSWORD 时，把口令接在 t 参数上
http://<你的主机>:8080/api/tvbox/cms?t=<口令>
```

- `<你的主机>` 填局域网 IP 或 `xxx.local` 主机名（电视要能解析/访问到，别填 `localhost`）；
- **`t` 参数的坑**：苹果 CMS 用 `t` 表示分类 id，本服务也用 `t` 传口令。TVBox 会在你填的地址后面自己追加 `&t=<分类id>`，于是同一个请求里会出现两个 `t`。服务端会**剔掉与当前口令相同的那一个**，剩下的才是分类（`pickCategoryId`）——所以口令和分类 id 不会打架，带口令与不带口令两种写法都能正常按分类浏览；
- 也可以直接用 `/api/status` 的 `tvboxApi` 字段（已按请求 Host 生成），或把仓库里的 `public/tvbox.json` 改成本机地址后作为「配置地址」使用。

---

## 配置

完整环境变量表在 [`docs/configuration.md`](./docs/configuration.md)（本分支新增 40 项 + 上游原有项，逐条说明默认值与取值范围），仓库根目录的 [`.env.example`](./.env.example) 是可直接取消注释使用的完整清单，本机部署的精简示例见 [`deploy/libretv.env.example`](./deploy/libretv.env.example)。

最常用的几项：

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PASSWORD` / `DISABLE_AUTH` | — / 未设置 | 访问密码（必填） / 设为 `1` 关闭登录验证（**仅限个人设备、可信局域网**） |
| `SERVER_CACHE` / `SERVER_IMAGE_CACHE` | `1` | 服务端分片缓存 / 封面图缓存开关 |
| `SERVER_CACHE_MAX_BYTES` / `SERVER_IMAGE_CACHE_MAX_BYTES` | 4GB / 512MB | 两个桶各自的配额（超出按 LRU 淘汰到 90%） |
| `SERVER_PREFETCH` / `SERVER_PREFETCH_CONCURRENCY` | `1` / `6` | 服务端并发预取开关与并发数（1~12） |
| `TVBOX_TOKEN` / `SOURCES_LOCKED` | 未设置 / 空 | TVBox 口令（不设则用 `PASSWORD`） / 设为 `1` 源只读（公网建议开） |
| `NEXT_PUBLIC_SERVER_MEDIA_PROXY` | `1` | 浏览器点播是否走本站代理（设 `0` 回滚直连，**需重新构建**） |

---

## 使用说明

1. **添加点播源**：设置 → 源管理 → 点播源 → 添加 API，填入 Apple CMS 采集站地址（如 `https://example.com/api.php/provide/vod`），可选填详情页地址（部分源需要爬详情页提取播放地址）。
2. **搜索**：勾选点播源后输入片名；搜索通过服务端聚合，个别源失败不影响整体结果。
3. **播放**：详情弹窗选择剧集进入 `/watch`；支持快捷键（空格/←→/↑↓/F/Alt+←→）、移动端长按 3 倍速、自动连播、换源测速。播放页可「下载本集」（TS/MP4）离线观看，可标记片头/中段/片尾并自动跳过。
4. **进度与历史**：自动保存在本设备 IndexedDB，仅定位信息入库，播放时自动同步最新剧集。
5. **配置迁移**：设置 → 数据 → 配置导入导出（兼容旧版 LibreTV-Settings JSON 的历史记录迁移）。
6. **直播 / IPTV**：设置 → 源管理 → 直播源，填 M3U/M3U8 地址（可选 EPG 地址）；也支持 `DEFAULT_LIVE_SOURCES` 预置与数据源订阅导入。支持 HLS 与 HTTP-FLV，直连失败自动走代理通道重试。
7. **数据源订阅 / 分享**：源可导出为 JSON → 托管到任意公开 URL → 他人在「设置 → 源管理 → 数据源订阅」填入订阅；也接受 TVBOX 配置与接口目录地址。订阅由服务端拉取（经 SSRF 校验），无需配置 CORS。
8. **发现页**：浏览器直接打开 `/discover.html`（顶栏「点播」也可进入），按分类跨源浏览，见[特色功能](#4-聚合发现页-discoverhtml)。

> 本分支的缓存与预取在界面上怎么看、怎么清，以及 `/api/status` 各字段的含义，见 [`docs/operations.md`](./docs/operations.md#缓存相关的可见行为)。
> 订阅格式（LibreTV-SourceList JSON）、订阅行为、直播 / IPTV 的完整操作说明见 [`docs/usage.md`](./docs/usage.md)。

---

## 发布与版本

- **独立版本线**：本分支从 `1.0.0` 起独立递增（`v1.2.3` 只表示本分支的第几个版本），与上游编号没有换算关系。版本号的单一来源是 `package.json`，`/api/status` 的 `version` 字段与 Docker 镜像 tag 与之一致。
- **每次 push 到 `main` 自动发布**：`.github/workflows/release.yml` 按 conventional commits 计算版本（`BREAKING CHANGE` / `feat!:` → major、`feat` → minor、其余 → patch），更新 [`CHANGELOG.md`](./CHANGELOG.md)，打 tag，构建 standalone 包 + `SHA256SUMS`，建 GitHub Release，并派发多架构镜像构建。
- **产物**：Release 附件 `libretv-<version>-standalone.tar.gz`、`SHA256SUMS`，以及随包分发的第三方 TVBoxOSC Java 版 APK（`TVBox_q215613905_20261111-1518-java.apk`，见 [TVBox 客户端](#tvbox-客户端android-电视--盒子)）；镜像 `ghcr.io/jeffrey-zhang/libretv:<version>` / `:<major>.<minor>` / `:latest`。
- **跳过某次发布**：commit message 写 `[skip release]`（发布流程自己的 `chore(release):` 提交天然不会自我触发）。
- **手动触发**：Actions → release → Run workflow，或 `gh workflow run release.yml --ref main`；版本规则细节、bump 判定、回滚与重发见 [`docs/releasing.md`](./docs/releasing.md)，逐版本变更见 [`CHANGELOG.md`](./CHANGELOG.md)。

---

## 开发与测试

```bash
npm install
PASSWORD=dev-password npm run dev   # http://localhost:8080
npm test                            # vitest：1024 个用例 / 73 个测试文件
npm run typecheck
npm run lint
```

- 测试覆盖：服务端分片 / 图片两桶缓存的读写与淘汰、预取会话窗口与软硬顶、跨源同名合并与分类映射、TVBox 聚合接口各分支、代理流式与溢出边界、超时看门狗、发现页代次令牌、partial TTL、host 闸门跨实例、进程启动时刻等；
- 文件级的改动清单（新增 / 修改了哪些上游文件、改了哪些测试）见 [`docs/upstream-diff.md`](./docs/upstream-diff.md)；本地预演一次发布用 `node scripts/release.mjs --dry-run`（只打印，不写文件、不碰 git）。

---

## 部署与运维

launchd 托管、单实例保护、故障处置表、首次安装命令、维护脚本（含 `scripts/deploy-local.sh` 构建 + 部署 + 重启）、本地数据与上游同步的关系，都在 [`docs/operations.md`](./docs/operations.md)。

---

## 同步上游

本仓库是 **`upstream/main` + 增强提交** 的纯 ahead 结构（`git rev-list --count HEAD..upstream/main` 为 0），因此有两种同步方式。

**方式一：GitHub 网页「Sync fork」（最简单）** —— 仓库主页点 **Sync fork → Update branch**，适用于预期不会冲突的情况。

**方式二：脚本（推荐，可控且能提示冲突热点）**

```bash
bash scripts/sync-upstream.sh --dry-run   # 先看上游有多少新提交，不改动
bash scripts/sync-upstream.sh             # 拉取并合并，冲突时给出指引
bash scripts/sync-upstream.sh --push      # 合并成功后自动推送到 origin
```

**自动同步**：`.github/workflows/sync-upstream.yml` 每天 UTC 03:00（北京时间 11:00）调用 GitHub 官方 `merge-upstream` API 检查并合并上游，也可在 Actions 页面手动触发。与网页「Sync fork」是同一个接口；有冲突时 workflow 会失败（不会留下半成品合并），并在运行摘要里提示用脚本手动处理。同步只更新**仓库代码**，不会动本机正在运行的服务与数据。

合并时的冲突热点（都是小改动，逐条确认即可）与合并后的回归清单见 [`docs/operations.md`](./docs/operations.md#合并时的冲突热点)。

---

## 已知限制 / 注意事项

1. **分类数据依赖各采集站自己的分类命名**：某个站没有「泰国剧」这个分类，该分类下自然没有它的内容；匹配是「中文名精确匹配」，站方改名需要同步往 `categories.ts` 的 `names` 里补名字（`pattern` 可作兜底）。**一级分类单页只覆盖 3 个二级**——这是请求量（源数 × 3）与覆盖度的折中，翻页会轮转下一批二级；若要单页全量覆盖，请求量会变成源数 × 20，必然超时。
2. **源配置是「服务端唯一一份」**：浏览器不再保存自己的源列表（只在 `sessionStorage` 存勾选状态）。所以「勾选了哪些源」是每台设备各自的，源本身是全端共享的。
3. **无密码公网部署下写源接口开放**：任何访问者都能增删源。**对公网暴露时请设 `PASSWORD` 或 `SOURCES_LOCKED=1`**。
4. **删除源会让该源的历史收藏失效**：`vod_id` 里编着源 key，源被删后对应线路无法解析（前端已安全跳过、不会崩）。弹窗里有二次确认文案。
5. **多副本部署的源配置并发**：按单进程假设实现（现有部署形态）。原子 rename 保证不会写坏文件，但多副本共享同一卷时「读-改-写」可能丢更新。
6. **缓存只省重复回源**：首次播放仍需等采集站；片源速度随时段波动，实测数字会起伏。带 `Range` 的请求（拖动）不入缓存。
7. **缓存占磁盘、状态在进程内存**：分片桶默认 4GB / TTL 72h、图片桶默认 512MB / TTL 24h，各自按 LRU 淘汰（容器部署要持久化需挂卷，否则重建即清空）；`serverWarm` 只反映当前实例，预取会话软顶 4（只淘汰闲置会话）、硬顶 8（无条件淘汰最久没活动的）。
8. **预取会消耗上游带宽**：默认向后 100 片、6 路并发。采集站有限流时把 `SERVER_PREFETCH_CONCURRENCY` 调低或 `SERVER_PREFETCH=0`。
9. **`public/tvbox.json` 里的地址是示例值**：模板里写的是 `192.168.1.100` 与 `your-mac.local`，**部署时必须改成你的实际局域网 IP / 主机名**，否则电视端连不上；也可以直接用 `/api/status` 的 `tvboxApi`。
10. **`NEXT_PUBLIC_SERVER_MEDIA_PROXY` 需要重新构建**（编译期内联到浏览器包，改运行时环境变量无效）；**`DISABLE_AUTH=1` 与公网**：开启后所有接口无鉴权，切勿对公网暴露。
11. **首次从 GHCR 拉镜像可能 403**：GHCR 上新建的 package 默认可能私有，首次发布后需到仓库右侧 **Packages** 把 `libretv` 的可见性改成 Public（一次性设置）。

---

## 致谢 / 许可

- 上游项目：[LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV)（AGPL-3.0-or-later），本分支在其基础上做增强，同样以 **AGPL-3.0-or-later** 发布（见 [`LICENSE`](./LICENSE)）。
- 上游 README 原文保留在 [`README.upstream.md`](./README.upstream.md)，可用于对照本分支新增了哪些内容。
- 播放内核 [ArtPlayer](https://github.com/zhw2590582/ArtPlayer)、[hls.js](https://github.com/video-dev/hls.js)、[mpegts.js](https://github.com/xqq/mpegts.js)；TVBox 客户端为第三方项目 [TVBoxOSC](https://github.com/j4Uq/TVBoxOSC/releases)（非本仓库维护）。
- 再分发或提供网络服务时须同样以 AGPL-3.0 开源并注明修改。

## 免责声明

本项目不存储、不制作任何视频内容，仅提供第三方公开接口的聚合与播放能力，内容的合法性由对应数据源负责。

本项目不内置任何采集站、直播源或影视资源，所有数据源均由使用者自行添加。请在使用前自行确认所在地区的法律法规与数据源的使用条款；因使用本项目产生的任何法律责任由使用者自行承担。
