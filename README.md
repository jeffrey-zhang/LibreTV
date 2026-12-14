# LibreTV · 自托管增强版

基于 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) **v2.24.3** 的增强分支，面向**家庭自托管 / 局域网多设备**场景。不改产品定位，只在其上补三件事：**服务端分片缓存 + 并发预取**（二次播放更快）、**TVBox 苹果 CMS 聚合接口**（一条配置聚合多个采集站）、**聚合发现页**（按分类跨源浏览）。技术栈与上游一致：Next.js（App Router）+ TypeScript + Tailwind CSS，播放内核 ArtPlayer + hls.js。

> **许可证**：AGPL-3.0-or-later（见 [`LICENSE`](./LICENSE)），与上游一致；再分发或提供网络服务时须同样以 AGPL-3.0 开源并注明修改。
>
> 上游 v2.24.3 的 README 原文见 [`README.upstream.md`](./README.upstream.md)，可用于对照本仓库新增了哪些内容。

---

## 与上游的功能差异


| 能力 | 上游 v2.24.3 | 本版本 |
| --- | --- | --- |
| 聚合搜索 / 跨源同名合并 / HLS 播放 / 进度同步 / 换源测速 / 源订阅 / 直播 IPTV / 首页推荐 / PWA | ✅ 已有 | ✅ 保留（未改动逻辑） |
| 服务端分片磁盘缓存（多设备共用） | ❌ 无（只有浏览器本地缓存） | ✅ 新增，命中响应带 `X-Cache: HIT` |
| 服务端并发预取（6 路） | ❌ 无 | ✅ 新增，播放列表一到即开始预取 |
| TVBox 苹果 CMS **聚合**接口（一条配置 = 多站） | ❌ 无（只有「导入 TVBOX 配置」） | ✅ 新增 `/api/tvbox/cms`，35 个分类 |
| 聚合发现页（按分类跨源浏览） | ❌ 无 | ✅ 新增 `/discover.html` |
| 浏览器点播默认经本站代理播放 | ❌ 直连采集站 | ✅ 默认包装为 `/api/proxy`（可关） |
| 客户端缓存并发数可调 | 固定默认 3 路、上限 4 路（不可配） | ✅ 2~6 路可选，默认 6 |
| 宽屏 / 大屏适配 | 主内容区有最大宽度限制 | ✅ 铺满窗口，播放器按视口高度自适应 |
| 免密访问开关 | ❌ 无 | ✅ `DISABLE_AUTH=1`（仅限可信环境） |
| 直播源探活与精选列表 | ❌ 无 | ✅ `tools/refresh-live.py` 探活生成 `public/live-curated.m3u`（列表不随仓库分发） |

---

## 定位与适用场景

本分支面向 **家庭自托管 / 局域网多设备** 场景，典型用法是：

- 一台常开的机器（NAS、迷你主机、旧笔记本、Mac）跑本站，手机、平板、电视浏览器、电视盒子在局域网内访问；
- 同一部剧会被**多台设备、多次**打开——服务端缓存让第二台设备几乎不再等采集站；
- 电视端用 **TVBox 类客户端**，希望只加**一条**配置就能搜到全部采集站，而不是一个个切换；
- 想在电视上「按分类逛」而不是只知道片名才能搜。

不适合的场景：公网多租户大流量站点（本分支的缓存与预取状态在**进程内存**中，未做多实例共享，也没有 CDN 级缓存层）。

---

## 相对上游的主要优化

### 1. 服务端分片缓存 + 6 路并发预取（上游没有）

**解决的问题**：上游的缓存只在浏览器 IndexedDB 里，**只服务那一个浏览器**。电视上的 TVBox 直连采集站，完全享受不到；换一台设备看同一集，所有分片重新回源。而多数采集站对**单连接限速约 200~250 KB/s**，串行下载时起播与拖动都很慢。

**怎么做的**：

- **磁盘缓存**（`src/lib/segment-cache.ts`）：URL 经 SHA256 命名落盘，`mtime` 做 LRU、旁路 `.meta` 记录写入时刻做 TTL（默认 72 小时，与 mtime 分离，命中刷新 LRU 不会顺带续期 TTL），写入用「临时文件 + rename」保证原子性；只缓存媒体分片（`.ts/.m4s/.m4v/.m4a/.mp4/.aac/.key`），**不缓存播放列表**（直播列表每次都要最新）。
- **并发预取**（`src/lib/segment-warmer.ts`）：播放列表一到达，服务端就按 **6 路并发**把后面的分片先下到本地缓存，默认向后预取 100 片；播放器拖动进度条时，通过它请求的那一片把播放位置回传给服务端，预取窗口跟着移动；空闲 10 分钟自动停；同时最多 4 个会话。
- **singleflight 防惊群**（`src/lib/proxy-handlers.ts`）：同一分片的并发请求只回源一次，其余等待者等到写盘完成再重查缓存——两台设备同时看同一集时差别最明显；边下发边攒（上限 32MB），客户端断开即停止写入，不存半截内容；带 `Range` 的请求直接回源、不入缓存。
- **连接复用**（`src/lib/ssrf.ts`）：新增 `createSSRFAgent`，按 strict / allowPrivate / proxy 三种口径隔离连接池并开启 keep-alive。上游每取一个分片都要重新 DNS + TCP + TLS 握手，改为复用后省掉这部分固定开销；**逐跳 SSRF 校验不变**（连接前黑名单 + 连接时 DNS 结果校验，防 DNS Rebinding）。
- **浏览器侧 cache-first**（`src/lib/hls-loader.ts`）：hls.js loader 命中本地缓存时直接合成响应，并用预取阶段记录的**真实耗时**（`costMs`）合成 hls.js 的 loader stats——若报 0ms，ABR 会误判为无限带宽而错误拉高码率。
- **客户端预取增强**（`src/lib/video-prefetcher.ts`）：在途分片去重（同一片不重复下载）；播放器缺片时把该片「插队」并中止一个在途任务腾出连接（否则 6 路并发会占满同域连接上限，播放器请求排队，hls.js 10 秒收不到首字节就取消重试，表现为长时间卡住）；卡顿时让出带宽。
- **默认走代理**（`src/app/watch/page.tsx`）：浏览器点播 m3u8 默认包装成本站 `/api/proxy`，分片才会命中服务端缓存、播放列表才会触发 6 路预取。设置 `NEXT_PUBLIC_SERVER_MEDIA_PROXY=0` 可整体回滚为直连。
- **可观测**：`/api/status` 增加 `serverCache`（文件数、占用字节、上限、TTL、目录）与 `serverWarm`（并发数、会话数、进度）字段；响应头 `X-Cache: HIT/MISS` 表示是否命中。

**实测效果**（同一网络、同一集）：

| 指标 | 结果 |
| --- | --- |
| 同一分片首次回源 | ~3 s |
| 同一分片命中缓存 | ~5 ms（`X-Cache: HIT`） |
| 单连接限速 200~250 KB/s 的源，6 路并发聚合带宽 | ~1.5 MB/s |

> 缓存只能省掉「重复回源」，省不掉首次下载；片源速度随时段波动很大，数字会有起伏。

**相关配置**：`SERVER_CACHE`、`SERVER_CACHE_DIR`、`SERVER_CACHE_MAX_BYTES`、`SERVER_CACHE_TTL_MS`、`SERVER_PREFETCH`、`SERVER_PREFETCH_CONCURRENCY`、`SERVER_PREFETCH_AHEAD`、`NEXT_PUBLIC_SERVER_MEDIA_PROXY`；客户端并发数在「设置 → 偏好设置 → 播放与过滤 → 缓存下载并发」调整（2~6 路，默认 6）。

### 2. TVBox 苹果 CMS 聚合接口（上游没有）

**解决的问题**：TVBox 只认单个苹果 CMS 接口，上游的 TVBOX 配置导入是「一个采集站一条」，电视上只能挑其中一个用。而发现页是「同时查多个站再合并」——两者体验割裂。

**怎么做的**（`src/app/api/tvbox/cms/route.ts` + `src/lib/aggregate.ts`）：

- 一个接口内部查所有点播源，**同名影片合并成一条**（复用上游 `cms-parser` 的标题归一化），播放时把各站线路并列成多条线路，在 TVBox 里就是「切换线路」；
- 兼容苹果 CMS v10 的真实请求形态：`?ac=list&pg=&t=`（分类列表）、`?wd=`（聚合搜索）、`?ac=detail&ids=`（详情）、`?ac=class`（纯分类）。**详情只按 `ids` 判定**——TVBox（OkHttp）的搜索请求是 `?wd=xxx&ac=detail`，带 `ac=detail` 却不带 `ids`，若按 `ac` 判定会把搜索请求送进详情分支，结果是电视端「什么都搜不到」；
- **35 个分类**：5 个大类（电影 / 电视剧 / 综艺 / 动漫 / 纪录片）+ 30 个细分（如「电影·动作片」「电视剧·韩国剧」「综艺·大陆综艺」「动漫·国产动漫」），名称带层级前缀以便在 TVBox 扁平分类栏里看出归属。各站分类 ID 完全不统一（同一个「电影」有的站是 1、有的站是 2、有的是 7），所以按**中文分类名**去匹配各站自己的 `class` 列表，规则含 include / exclude / preferred（优先取有内容的叶子分类，避开空壳父分类）；
- **播放地址走本站中转**（`src/app/api/tvbox/play/route.ts`）：下发的播放地址不是采集站的 m3u8，而是本站中转——取回原始列表后把分片地址改写成本站 `/api/proxy`，于是 TVBox 的分片也命中服务端缓存、并触发 6 路预取。这一步也是「TVBox 能享受到缓存」的关键；
- **地址按电视实际访问的 Host 生成**（优先 `x-forwarded-host`，其次 `host`），所以在 `localhost`、局域网 IP、`xxx.local` 下都能直接用，不会下发一个电视打不开的 `http://localhost:8080`；
- **口令鉴权**（`src/lib/tvbox-auth.ts`）：电视上没有登录流程、拿不到 cookie，因此允许用 `?t=` 参数带口令（取 `TVBOX_TOKEN`，未设置时退回 `PASSWORD`）。

**配置方式**（`public/tvbox.json` 的第一条，其余各家单独的源作为备用保留）：

```json
{
  "sites": [
    {
      "key": "ltv_aggregate",
      "name": "LibreTV 聚合",
      "type": 1,
      "api": "http://<本机IP>:8080/api/tvbox/cms",
      "searchable": 1,
      "quickSearch": 1,
      "filterable": 1
    }
  ]
}
```

设置了口令时写成 `http://<本机IP>:8080/api/tvbox/cms?t=<口令>`。仓库里的 `public/tvbox.json` 是**模板**，地址为示例值（`192.168.1.100` 与 `your-mac.local`），部署时请改成你自己的局域网 IP / 主机名；也可以直接把 `/api/status` 返回的 `tvboxApi` 字段（已按请求 Host 生成）贴进配置。

**实测**：一条配置聚合 7 个采集站，同名影片合并、可切换线路，分类栏 **92 项**（9 个一级 + 83 个可见二级，二级名带 `一级·` 前缀；`TVBOX_CLASS_LEAVES=0` 可只返回 9 个一级）。

### 3. 聚合发现页 `/discover.html`（上游没有）

**解决的问题**：上游只有「先知道片名再搜」。想「按分类逛一逛」时没有入口，电视/大屏上尤其别扭。

**怎么做的**（`public/discover.html`，独立静态页，不依赖前端构建，且是**薄客户端**）：

- 分类与片源都从服务端取：启动时 `GET /api/categories`（唯一分类定义）+ `GET /api/sources`（唯一源配置）；取不到就明确报错，**不回退硬编码**（否则两边又会不一致）；
- 内容统一走 `GET /api/discover/list`，服务端内部只调 `aggregateList`——与 TVBox 聚合接口**同一条取数链路**，因此「同分类同页两边内容一致」是结构性保证，而不是靠人工对齐；
- 分类两级：一级 9 个（电影 / 电视剧 / 综艺 / 动漫 / 短剧 / 纪录片 / 体育 / 耽美 / 其他）+「全部」，选中一级后出现其二级 chip（详见下方「统一分类体系」）；
- 支持按**更新时间**筛选（全部 / 今日 / 近 7 天 / 近 30 天）、按**片源**勾选子集；跨源结果由服务端合并后按 `vod_time` 倒序；
- 同名影片合并显示（卡上标「等 N 个源」）；
- 「耽美」是目录型分类（`public/bl-catalog.json`，由 `tools/refresh-bl.py` 生成），按年份筛选，与具体片源无关；
- 片源行末尾有「＋ 管理源」入口，可在浏览器里增删源，写回服务端后**发现页、TVBox、搜索立即生效**，无需重启；
- 顶栏与播放页都有入口：`src/components/header.tsx` 新增「点播」链接，播放页顶栏新增「回到发现页」（用原生 `<a>`，因为它是 `public/` 下的静态页面，Next 的 `<Link>` 会走客户端路由导致 404）。

配套的增强脚本 `public/ltv-extra.js`（由 `src/app/layout.tsx` 注入）另外提供：观看历史自动向点播源核对最新集数并标「更新 N 集」、播放页右上角「观看历史」面板、首页「片源推荐」区块（可切回上游原有的豆瓣 / 热榜）。

### 4. 统一分类体系 + 源配置服务端持久化（本次新增）

#### 4.1 统一分类体系：一份定义，两端派生

分类此前有两套互不相干的定义：发现页内联 14 个扁平 chip + 前端按中文名匹配；TVBox 内联 35 项 + 服务端 35 条 `include/exclude` 正则。同一分类两边内容必然漂移。

现在收敛为 **`src/lib/categories.ts` 唯一一份定义**：

| 口径 | 数量 | 说明 |
| --- | --- | --- |
| 一级分类 | **9** | 电影 `movie`、电视剧 `tv`、综艺 `variety`、动漫 `anime`、短剧 `short`、纪录片 `doc`、体育 `sports`、耽美 `bl`、其他 `other`（`bl` 排在 `other` 之前） |
| 叶子（二级） | **84** | 83 个采集站真实分类名 + 1 个目录型叶子（耽美「精选」，数据来自 `public/bl-catalog.json`） |
| TVBox 分类栏 | **92** | 9 个一级置顶 + 83 个**可见**二级（`电影·动作片`）。耽美的「精选」是目录型内部叶子（`hidden`），不单独展示——电视端只看到「耽美」一个入口；`TVBOX_CLASS_LEAVES=0` 时只返回 9 个一级 |

分组明细（2026-12 逐项实测 7 个采集站，共 83 个分类名）：电影 21、电视剧 17、综艺 6、动漫 13、短剧 13、纪录片 2、体育 9、耽美 1（目录型）、其他 2。

- **匹配规则改为「中文名精确匹配」**（`LEAF_BY_TYPE_NAME`）：采集站分类名已穷举，精确匹配零歧义——`古装片` 不会命中 `古装仙侠`、`短片` 不会命中 `短剧`、`电影解说` 不会命中 `电影`，正则时代的 `exclude` 补丁全部消失。`pattern` 只作为「采集站将来新增分类名」的兜底；
- **一级分类必须展开取数**：实测多数站的父分类 `t` 返回 0 条，所以点一级分类时服务端会把该一级下所有叶子展开、逐站解析各自的 `type_id`，再**按页轮转取 3 个**（`start = ((pg-1)*3) % n`）并发请求合并。翻页会换一批叶子，持续翻页即可覆盖全部二级；TVBox 与发现页传同一个 `pg`，所以同一页两边内容一致；
- **敏感分类照常保留**（伦理片 / 里番动漫 / 擦边短剧）：`sensitive` 只是 UI 标记，**绝不过滤**；
- 发现页是静态 HTML，拿不到 TS 模块，所以运行时通过 `GET /api/categories` 取分类树（改 `categories.ts` 后刷新页面即生效，不需要重新构建镜像）；
- 旧发现页分类 id 有别名表（`mv → movie`、`scifi → movie_scifi`、`bl → bl` 等），老用户 `sessionStorage` 里的 `{"cat":"mv"}` 会自动迁移。注意旧「港台剧」chip 映射到一级 `tv`：7 站实测没有「港台剧」这个分类名，实际是「台湾剧」+「香港剧」。

#### 4.2 源配置：服务端唯一一份，浏览器可增删

**解决的问题**：源此前只来自 `DEFAULT_SOURCES` 环境变量，改完必须重启进程，浏览器里根本没法加源。

**存储模型（快照，不是合并）**——`data/sources.json`：

| 状态 | 生效结果 |
| --- | --- |
| 文件存在且可解析 | 文件是唯一权威（`origin: "file"`），env 被忽略 |
| 文件不存在 | 用 `DEFAULT_SOURCES` 作种子（`origin: "env"`，只读态） |
| 文件存在但解析失败 | 视为「不存在」→ 回落种子 + `console.warn`（一条坏数据不会拖垮整站） |
| 第一次写操作 | 把当前生效列表整体落盘（种子条目 `addedBy: "seed"`），从此 `origin: "file"` |
| 删除文件 | 回滚到 env 种子（逃生通道） |

- 为什么不用「env + 文件合并」：删掉一个 env 源需要墓碑机制，模型复杂且容易误解；快照只有一个权威、回滚语义清晰；
- **源 key 只允许 `[a-z0-9_]`**：key 会被编进 TVBox 的 `vod_id`（`-` 连接、`~` 分隔多线路），也出现在 `?src=` 的逗号分隔列表里，出现 `-` `~` `,` 会导致解析错乱。种子源沿用 `env_<i>`（历史收藏不失效），网页新增 `web_<8 位>`，**删除后不复用、永不重编号**；
- 写盘用「临时文件 + 同目录 rename」原子替换，写前保留一份 `sources.json.bak`；单进程内用 promise 链串行化「读-改-写」；
- 数量上限 `SOURCES_MAX`（默认 20，clamp 1..100）：一级分类单页请求量 = 源数 × 3，20 源 = 60 请求，已是可接受上限。

**接口**：

| 方法 | 路径 | 鉴权 | 说明 |
| --- | --- | --- | --- |
| `GET` | `/api/sources` | 无 | 返回 `{ sources, origin, writable, limit }` |
| `POST` | `/api/sources` | `guardWrite` | body `{name, url}` → 201；400 参数 / 409 重复或超限 |
| `DELETE` | `/api/sources?key=` | `guardWrite` | 200 / 404 / 403（只读锁） |
| `GET` | `/api/categories` | 无 | 分类树 + 时间档 + 旧 id 别名（不含源） |
| `GET` | `/api/discover/list` | 无 | 发现页列表（内部 `aggregateList`） |

`guardWrite` 的语义：`DISABLE_AUTH=1` 或**未配置密码**时放行；配置了 `PASSWORD` 且无会话时返回 401。读接口一律不加守卫（与 `/api/proxy` 一致），所以设了密码也照样能浏览发现页。

> ⚠️ **公网安全警告**：写接口默认对「未配置密码的部署」开放，任何访问者都能增删源。**对公网暴露时请二选一**：① 设 `PASSWORD`（写操作需登录）；② 设 `SOURCES_LOCKED=1`（源只读，只能用 env 配置）。

**回滚 / 备份**：`rm data/sources.json` 即回滚到 env 种子；`data/sources.json.bak` 是上一次写入前的备份；建议定期备份 `data/` 目录。

**容器**：`Dockerfile` 已建 `/app/data` 并授权（`ENV DATA_DIR=/app/data`），`docker-compose.yml` 挂载 `./data:/app/data`。不挂卷也能跑，但容器重建后源配置会丢（回落到 `DEFAULT_SOURCES` 种子）。

### 5. 其他改动

| 改动 | 文件 | 说明 |
| --- | --- | --- |
| 宽屏 / 大屏适配 | `src/app/globals.css` | 主内容区与顶栏去掉最大宽度限制，播放器按视口高度自适应，播放页底部操作栏贴近窗口底部 |
| 免密开关 | `src/lib/auth.ts` | `DISABLE_AUTH=1` 时所有接口守卫直接放行，打开即用（**仅限个人设备 / 可信局域网**） |
| 浏览器点播走本站代理 | `src/app/watch/page.tsx`、`src/lib/m3u8.ts` | 新增 `shouldProxyVodUrl` / `toServerProxyUrl` / `unwrapServerProxyUrl` 三个纯函数；只包装点播 http(s) m3u8，直播与 mp4 直链保持原样；`currentUrl` 始终是采集站原始地址，历史 / 下载 / 测速 / 进度同步不受影响 |
| 直连 ↔ 代理链路切换 | `src/components/player-shell.tsx` | 代理链路失败可回退直连（每集一次额度、跨播放器重建保持，防死循环） |
| 缓存并发可调 | `src/lib/video-cache.ts`、`src/components/source-manager.tsx` | 默认 6 路、范围 2~6；设置面板显示已缓存分片数、占用空间、集数，支持一键清空 |
| 状态接口增强 | `src/app/api/status/route.ts` | 新增 `serverCache`、`serverWarm`、`tvboxApi` 字段 |
| 精选直播源 | `public/live-curated.m3u`、`tools/refresh-live.py` | 从多个公开播放列表收集频道，逐个探活到**分片一级**，再用本站直播流代理复核确实能播，同频道保留最快线路；央视 / 卫视最容易整批失效，故接入更多备用列表 |
| 榜单 / 分类目录 | `public/bl-catalog.json`、`tools/refresh-bl.py` | 生成发现页的静态目录数据 |
| 预置点播源按速度排序 | `deploy/libretv.env.example` | 默认预置 7 个采集站，按实测搜索响应速度从快到慢排列；调整顺序后，浏览器里按旧编号保存的观看历史、播放进度与源健康度会自动对齐（对齐表在 `public/ltv-extra.js` 的 `BASELINE_MAP`） |
| 发现页状态保持 | `public/discover.html` | 「回到发现页」会恢复离开前选中的分类、时间范围、片源与已加载页数（同一标签页内有效） |
| 首页「片源推荐」 | `public/ltv-extra.js` | 首页推荐区可切换「聚合」（跨源合并）/ 单个片源 / 回退到上游原有的豆瓣、热榜三态 |
| standalone 部署补丁 | `deploy/standalone/*` | 用上游预构建包（standalone）部署时，源码改动不会包含在内，用这些脚本给编译产物打补丁：免密、宽屏、导航入口、增强脚本 |
| 本机部署辅助 | `deploy/libretv.env.example`、`deploy/migration/*` | 运行配置示例（预置 7 个源 + 精选直播 + 缓存开关）；`deploy/migration/` 是把一台 Mac 上已配好的实例整体迁移到另一台 Mac 的安装脚本与启动器，属个人用途，不保证跨平台通用 |

---

## 完整改动清单

规模：相对上游 `v2.24.3`（`f1e98e9`）共 **51 个文件、约 8280 行新增**。可用 `git diff --stat f1e98e9..HEAD` 复核。

### 新增文件

| 文件 | 说明 |
| --- | --- |
| `src/lib/segment-cache.ts` | 服务端分片磁盘缓存（SHA256 命名、mtime-LRU、TTL、原子写、singleflight） |
| `src/lib/segment-warmer.ts` | 服务端 6 路并发预取器 |
| `src/lib/aggregate.ts` | TVBox / 发现页共用的聚合逻辑（跨源搜索合并、分类叶子展开与轮转、目录型分类、time 倒序） |
| `src/lib/categories.ts` | **唯一分类定义**（9 组 / 84 叶 / 92 项 TVBox 分类 / 旧 id 别名） |
| `src/lib/source-store.ts` | 源配置持久化（`data/sources.json` 快照模型、原子写 + `.bak`、mtime 缓存、写操作串行化） |
| `src/lib/bl-catalog.ts` | 目录型分类加载器（读 `public/bl-catalog.json`，5 分钟缓存，失败降级空目录） |
| `src/app/api/sources/route.ts` | 源管理接口（GET / POST / DELETE） |
| `src/app/api/categories/route.ts` | 分类树接口（发现页运行时取分类） |
| `src/app/api/discover/list/route.ts` | 发现页列表接口（内部 `aggregateList`，与 TVBox 同源） |
| `src/app/api/tvbox/cms/route.ts` | TVBox 苹果 CMS 兼容聚合接口 |
| `src/app/api/tvbox/play/route.ts` | TVBox 播放入口中转（分片改写到本站代理） |
| `src/lib/tvbox-auth.ts` | TVBox 口令鉴权（无 cookie 场景） |
| `public/discover.html` | 聚合发现页（独立静态页，按分类浏览多源内容） |
| `public/ltv-extra.js` | 发现页 / 观看历史 / 首页片源推荐等增强脚本 |
| `public/tvbox.json` | TVBox 配置模板（第一条即聚合接口） |
| `public/bl-catalog.json` | 榜单 / 分类目录数据 |
| `public/live-curated.m3u` | 精选直播源（**不随仓库分发**，由 `tools/refresh-live.py` 探活生成） |
| `tools/refresh-live.py` | 直播源批量探活工具 |
| `tools/refresh-bl.py` | 榜单目录刷新工具 |

### 修改的上游文件

| 文件 | 改动 | 行数 |
| --- | --- | --- |
| `src/lib/proxy-handlers.ts` | 代理层接入服务端分片缓存（命中直返、未命中边下发边攒、singleflight）、m3u8 触发预取、TVBox 口令放行 | +162 |
| `src/lib/hls-loader.ts` | cache-first loader，命中本地缓存直接合成响应（用真实 costMs 合成 stats 防 ABR 误判） | +190 |
| `src/lib/video-prefetcher.ts` | 在途分片去重、缺片插队并中止一个在途任务、卡顿让出带宽 | +147 |
| `src/lib/ssrf.ts` | 新增 `createSSRFAgent` 连接池（strict / allowPrivate / proxy 三池隔离），保留逐跳 SSRF 校验 | +67 |
| `src/components/player-shell.tsx` | 直连 ↔ 代理链路切换 | +46 |
| `src/app/watch/page.tsx` | 点播 m3u8 默认包装为本站代理；「回到发现页」入口 | +34 |
| `src/lib/m3u8.ts` | 新增 `shouldProxyVodUrl` / `toServerProxyUrl` / `unwrapServerProxyUrl` | +29 |
| `src/app/globals.css` | 宽屏自适应 | +26 |
| `src/components/source-manager.tsx` | 缓存下载并发设置 | +25 |
| `src/lib/video-cache.ts` | 缓存并发数可配（默认 6、上限 6） | +22 |
| `src/app/api/status/route.ts` | `serverCache` / `serverWarm` / `tvboxApi` 字段 | +18 |
| `src/components/header.tsx` | 顶栏与手机菜单新增「点播」入口（指向 `/discover.html`） | +15 |
| `src/lib/auth.ts` | `DISABLE_AUTH=1` 免密开关 | +11 |
| `src/app/layout.tsx` | `<head>` 加载 `/ltv-extra.js` | +2 |

### 新增 / 修改的测试

| 文件 | 说明 |
| --- | --- |
| `src/lib/segment-cache.test.ts` | 新增：缓存读写、TTL、LRU 淘汰 |
| `src/lib/segment-warmer.test.ts` | 新增：播放列表解析、会话窗口推进 |
| `src/lib/aggregate.test.ts` | 新增：同名合并、分类映射 |
| `src/app/api/tvbox/cms/route.test.ts` | 新增：`ac=list` / `ac=class` / `wd=` / `ac=detail&ids=` 各分支 |
| `src/lib/video-prefetcher.test.ts`、`src/lib/m3u8.test.ts` | 扩充：在途去重、代理地址包装与还原 |

---

## 快速开始

### Docker（推荐）

上游的镜像（`ghcr.io/librespark/libretv`）是**上游代码**，不含本分支的改动。要跑本分支，请从源码构建（`docker-compose.yml` 里 `image:` 默认指向上游镜像，**必须带 `--build`**，否则 `docker compose pull` 拉到的是上游代码）：

```bash
git clone https://github.com/jeffrey-zhang/LibreTV.git
cd LibreTV

echo "PASSWORD=your-password" > .env

docker compose up -d --build
```

`docker-compose.yml` 里含完整注释版本。默认监听 8080。

> **缓存目录**：镜像在运行阶段已创建并授权 `/app/.cache`（属主 `nextjs`），默认即可写入 `/app/.cache/segments`，无需额外配置。若希望缓存**在容器重建后仍然保留**，可选挂卷：`-v libretv-cache:/app/.cache`。挂卷后目录属主由卷初始化决定，若出现不可写，用 `SERVER_CACHE_DIR` 指到可写路径或调整卷目录属主。不挂卷时容器重建即清空缓存（功能不受影响，只是首播要重新回源）。

### Docker Compose（自定义）

```yaml
services:
  libretv:
    build: .
    container_name: libretv
    restart: unless-stopped
    ports:
      - "8080:8080"
    volumes:
      - libretv-cache:/app/.cache      # 可选：让服务端分片缓存在容器重建后仍保留
    environment:
      - PASSWORD=change-me             # 必填：访问密码，务必修改
      # - SERVER_CACHE_DIR=/app/.cache/segments   # 一般无需设置，镜像已建好并授权 .cache
      # - DISABLE_AUTH=1               # 仅可信局域网：关闭登录验证
      # - SERVER_CACHE=1               # 服务端分片缓存（默认开）
      # - SERVER_CACHE_MAX_BYTES=4294967296   # 4GB
      # - SERVER_PREFETCH=1            # 服务端并发预取（默认开）
      # - TVBOX_TOKEN=your-token       # TVBox 口令；不设则用 PASSWORD
      # - DEFAULT_SOURCES=[{"name":"示例源","url":"https://example.com/api.php/provide/vod"}]
      # - DEFAULT_LIVE_SOURCES=[{"name":"示例直播源","url":"https://example.com/list.m3u"}]
      # - DEFAULT_SUBSCRIPTIONS=["https://example.com/sources.json"]
      # - LIVE_ALLOW_PRIVATE=1         # 自建内网 IPTV 源时开启

volumes:
  libretv-cache:
```

> 💡 **对外提供服务建议套上 HTTPS**：登录密码在 POST body 中以明文传输，公网 HTTP 会被中间人看到，推荐用反向代理（Nginx / Caddy / Traefik）或 Cloudflare 终结 TLS。登录本身**不依赖 HTTPS**：会话 cookie 的 `Secure` 标记按 `x-forwarded-proto` 自动推导；需要强制指定时用 `COOKIE_SECURE`。

### 免 Docker 运行（standalone）

用上游 Releases 的预构建包部署时，**源码改动不会包含在内**（包是上游代码编译的产物），需要用 `deploy/standalone/` 下的脚本给编译产物打补丁：

```bash
VER="<上游版本>"
mkdir -p libretv
tar -xzf "libretv-${VER}-standalone.tar.gz" -C libretv
cd libretv

# 把 deploy/standalone/* 复制到程序目录的 tools/ 下，然后依次执行
./tools/disable-auth.sh               # 关闭登录密码（可选）
./tools/apply-ui-patch.sh             # 宽屏适配
./tools/apply-nav-patch.sh            # 顶栏「点播」入口
./tools/apply-extra-script-patch.sh   # 加载 public/ltv-extra.js

PASSWORD=your-password PORT=8080 node server.js
```

> 这些脚本会直接修改 `.next/` 下的编译文件，**升级预构建包后需要重新执行**。不传 `PORT` 时 standalone 的 `server.js` 默认监听 **3000**，与 Docker 镜像内的 8080 不同。
>
> 静态文件不在预构建包里，需要另外从本仓库复制到程序目录的 `public/`：`discover.html`、`ltv-extra.js`、`tvbox.json`、`bl-catalog.json`。
>
> `live-curated.m3u`（精选直播列表）不随仓库分发，部署后运行 `python3 tools/refresh-live.py` 自行探活生成。
>
> ⚠️ 用预构建包部署时，`/api/tvbox/*`、`/api/status` 的缓存字段、服务端缓存与预取这些**服务端新路由 / 新逻辑不在包里**，只能通过源码构建获得。

### 手动运行（源码）

```bash
npm install
cp deploy/libretv.env.example .env   # 按需修改
PASSWORD=your-password npm run build
PASSWORD=your-password npm start     # 监听 8080
```

需要 Node.js 18+。

---

## 配置项

### 本分支新增的环境变量

以下 12 项已列在仓库根目录的 [`.env.example`](./.env.example) 末尾（一节「本版本新增」，全部为注释状态，注释里的值即默认值，取消注释即可覆盖），键名与默认值与下表一一对应；本机部署的精简示例见 [`deploy/libretv.env.example`](./deploy/libretv.env.example)。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DISABLE_AUTH` | 未设置 | 设为 `1` 关闭登录验证，打开即用。**仅限个人设备 / 可信局域网，对公网提供服务时不要开** |
| `SERVER_CACHE` | `1` | 服务端分片缓存开关，`0` 关闭。关闭后 `/api/proxy` 分片一律回源，`X-Cache` 不再出现 |
| `SERVER_CACHE_DIR` | `./.cache/segments` | 缓存目录（相对 `process.cwd()`）。Docker 部署要持久化请挂卷并指向挂载点 |
| `SERVER_CACHE_MAX_BYTES` | `4294967296`（4GB） | 缓存容量上限，超出后按最近最少使用淘汰。非数字或非法值回落到默认 |
| `SERVER_CACHE_TTL_MS` | `259200000`（72h） | 条目有效期；`0` 表示永不过期。写入时刻记在旁路 `.meta`，与 mtime 分离 |
| `SERVER_PREFETCH` | `1` | 服务端并发预取开关，`0` 关闭 |
| `SERVER_PREFETCH_CONCURRENCY` | `6` | 同时下载的分片数，取值 1~12。默认保持 6，避免多会话叠加把采集站打爆 |
| `SERVER_PREFETCH_AHEAD` | `100` | 从播放位置往后预取的片数上限，取值 5~5000 |
| `SERVER_PREFETCH_IDLE_MS` | `600000`（10 分钟） | 多久没有播放动静就停止预取，取值 30000~21600000 |
| `SERVER_PREFETCH_TIMEOUT_MS` | `15000` | 单个分片下载超时，取值 3000~120000 |
| `TVBOX_TOKEN` | 未设置（回退 `PASSWORD`） | TVBox 接口口令，用于 `?t=<口令>`；未设置时用 `PASSWORD` |
| `NEXT_PUBLIC_SERVER_MEDIA_PROXY` | `1` | 浏览器点播 m3u8 是否包装为本站 `/api/proxy`；设 `0` 回滚为直连采集站（**需要重新构建**，Next 只把 `NEXT_PUBLIC_` 前缀内联进浏览器包） |

源配置与分类相关（本次新增）：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DEFAULT_SOURCES` | 空 | 源**种子**：仅在 `data/sources.json` 不存在（或解析失败）时生效。一旦发生过一次写操作，就以文件为准 |
| `DATA_DIR` | `./data` | 源配置持久化目录（Docker 内为 `/app/data`） |
| `SOURCES_FILE` | `$DATA_DIR/sources.json` | 直接指定源配置文件路径，优先级最高（单测用它指向临时目录） |
| `SOURCES_MAX` | `20` | 源数量上限，clamp 到 1..100；超出后 `POST /api/sources` 返回 409 |
| `SOURCES_LOCKED` | 空 | 设为 `1` 时源只读：写接口返回 403，发现页弹窗禁用增删。**公网部署建议开** |
| `SOURCES_ALLOW_PRIVATE` | 空 | 设为 `1` 时允许内网/回环采集站地址取数（自建 LAN CMS），默认仍走严格 SSRF 校验 |
| `TVBOX_CLASS_LEAVES` | `1` | 设为 `0` 时 `ac=class` 只返回 9 个一级分类（电视端分类栏嫌长时用） |
| `DISCOVER_CACHE_TTL` | `90`（秒） | 分类**内容**的服务端缓存时长，取值 0~3600；`0` 关闭缓存（响应头变 `no-store`）。发现页与 TVBox 共用同一份缓存，源集合变更会自动失效；发现页增删源后会自动带 `nocache=1` 重取，`?nocache=1` 也可手动强制刷新。配了 `PASSWORD` 且未开 `DISABLE_AUTH` 时，`/api/tvbox/cms` 的响应头是 `private` + `Vary: Cookie`（共享缓存不得跨客户端复用），免密部署为 `public` |
| `DISCOVER_WARM_ENABLED` | `1` | 分类内容后台定时预热开关；`0` 关闭（`/api/status` 的 `discoverWarm.enabled` 同步为 false） |
| `DISCOVER_WARM_INTERVAL` | `1800`（秒） | 预热间隔，clamp 300~86400。启动后延迟 `DISCOVER_WARM_DELAY` 秒开始首轮 |
| `DISCOVER_WARM_TTL` | `1800`（秒） | 预热写入的缓存 TTL，clamp 60~3600，建议 ≥ 间隔；普通请求仍用 `DISCOVER_CACHE_TTL` |
| `DISCOVER_WARM_PAGES` | `2` | 每个分类预热前几页，clamp 1~5 |
| `DISCOVER_WARM_CONCURRENCY` | `2` | 同时预热的分类数，clamp 1~4；分类内串行翻页，避免触发上游限流 |
| `DISCOVER_WARM_CATEGORIES` | 空 | 逗号分隔的分类 id 白名单（一级或叶子）；空 = 全部 9 个一级分类 |
| `DISCOVER_WARM_DELAY` | `10`（秒） | 启动后延迟多少秒开始首轮预热，clamp 0~300，避免与启动抢资源 |

> 客户端侧的「缓存下载并发」（2~6 路，默认 6）保存在浏览器设置里，不是环境变量，路径为「设置 → 偏好设置 → 播放与过滤」。

### 上游环境变量（原样保留）

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PASSWORD` | 是 | 访问密码；未设置时站点会提示管理员配置（`DISABLE_AUTH=1` 时不需要） |
| `PROXY_SECRET` | 否 | 会话/代理签名密钥；不设置时从 PASSWORD 派生（多实例部署建议显式设置） |
| `DEFAULT_SOURCES` | 否 | 预置采集站（JSON 数组），用户端自动出现且默认勾选 |
| `REQUEST_TIMEOUT` | 否 | 代理上游请求超时（毫秒），默认 8000。首包慢的视频 CDN 偏短，容易截断分片，可按需调大到 30000 |
| `MAX_RETRIES` | 否 | 代理请求重试次数，默认 1 |
| `SEARCH_MAX_PAGES` | 否 | 每个搜索源最多抓取的页数（1-50，默认 5） |
| `SEARCH_SOURCE_TIMEOUT_MS` | 否 | 单个搜索源的总死线（毫秒，3s-60s，默认 10000） |
| `USER_AGENT` | 否 | 代理请求使用的 UA，默认 Chrome UA |
| `FALLBACK_CORS_PROXY` | 否 | 豆瓣推荐数据直连被拒时降级使用的 CORS 代理地址 |
| `COOKIE_SECURE` | 否 | 显式覆盖会话 cookie 的 `Secure` 标记（`true` / `false`），默认按 `x-forwarded-proto` 推导 |
| `60S_API_BASE` | 否 | 影视榜单推荐源（60s API）实例地址 |
| `DEFAULT_LIVE_SOURCES` | 否 | 预置直播源（M3U 订阅），JSON 数组：`[{"name":"源名","url":"...","epg":"..."}]` |
| `DEFAULT_SUBSCRIPTIONS` | 否 | 预置数据源订阅（LibreTV-SourceList JSON 链接，也接受 TVBOX 配置与接口目录地址） |
| `DEFAULT_RECOMMEND_SOURCE` | 否 | 首页推荐数据源默认值（`douban` / `bangumi` / `hot-list`） |
| `LIVE_ALLOW_PRIVATE` | 否 | 设为 `1` 时允许直播流代理访问内网/保留地址（自建 IPTV 场景），默认关闭以维持 SSRF 防护 |
| `HTTPS_PROXY` / `HTTP_PROXY` | 否 | 出网代理地址。**系统代理设置不会被 Node 继承，必须显式配置**；走代理时连接层的 SSRF / DNS Rebinding 校验不再生效，请只配置可信代理 |
| `NO_PROXY` / `no_proxy` | 否 | 例外列表（逗号分隔），命中的目标直连不走代理。建议把视频 CDN 域名加进来 |

---

## 使用说明（上游功能，未改动）

1. **添加点播源**：设置 → 源管理 → 点播源 → 添加 API，填入 Apple CMS 采集站地址（如 `https://example.com/api.php/provide/vod`），可选填详情页地址（部分源需要爬详情页提取播放地址）。
2. **搜索**：勾选点播源后输入片名；搜索通过服务端聚合，个别源失败不影响整体结果。
3. **播放**：详情弹窗选择剧集进入 `/watch`；支持快捷键（空格/←→/↑↓/F/Alt+←→）、移动端长按 3 倍速、自动连播、换源测速。播放页可「下载本集」（TS/MP4）离线观看，可标记片头/中段/片尾并自动跳过。
4. **进度与历史**：自动保存在本设备 IndexedDB，仅定位信息入库，播放时自动同步最新剧集。
5. **配置迁移**：设置 → 数据 → 配置导入导出（兼容旧版 LibreTV-Settings JSON 的历史记录迁移）。

### 缓存相关的可见行为（本分支）

- 播放页开始播放后，服务端会按 6 路并发预取后续分片，磁盘占用会随观看增长（默认上限 4GB，LRU 淘汰）。
- `curl -I "http://<host>:8080/api/proxy?url=<分片地址>"` 看 `X-Cache` 判断是否命中；`/api/status` 的 `serverCache.bytes` / `files` 看用量，`serverWarm` 看预取会话。
- 想清空服务端缓存：删掉缓存目录内容即可（或重启并清空 `SERVER_CACHE_DIR`）。客户端缓存仍在「设置 → 源管理 → 缓存」里单独清空。

---

## 直播 / IPTV（上游功能，未改动）

1. **添加直播源**：设置 → 源管理 → 直播源 → 填入 M3U/M3U8 地址（可选填 XMLTV 节目单地址）；也可在「数据源订阅」中导入，或用 `DEFAULT_LIVE_SOURCES` 预置。
2. **观看**：进入「直播」页，按分组标签筛选或搜索频道，点击即播；支持 HLS（m3u8）与 HTTP-FLV，直连失败自动走代理通道重试。
3. **节目单**：频道带 `tvg-id` 且订阅配置了 EPG 地址时，展示当前/接下来节目与播放进度。
4. **收藏与导出**：频道可收藏；订阅可一键导出为标准 M3U 文件，供 PotPlayer / VLC 等外部播放器使用。

本分支的精选直播列表**不随仓库分发**：部署后运行 `python3 tools/refresh-live.py`，脚本会收集多个公开播放列表、逐频道探活到分片一级，生成 `public/live-curated.m3u`；`public/tvbox.json` 里已预置对应的精选直播条目。列表由本机托管，需放行内网地址（`LIVE_ALLOW_PRIVATE=1`）。

> ⚠️ 项目不内置任何频道源，也不存储、不制作任何直播内容，仅提供第三方公开播放列表的解析与播放能力，内容的合法性由对应数据源负责。内网自建源默认被 SSRF 防护拦截，自部署者可显式设置 `LIVE_ALLOW_PRIVATE=1` 放行。

---

## 数据源订阅 / 分享（上游功能，未改动）

数据源（点播源 + 直播源）可以 **导出为一份 JSON → 托管到公开 URL → 他人在「设置 → 源管理 → 数据源订阅」里填入该 URL 订阅**。托管地址没有特殊要求（npoint.io、Gist、对象存储、任意静态托管均可），订阅由**服务端**拉取（拉取前经过 SSRF 校验），因此无需配置 CORS。

### 订阅格式（LibreTV-SourceList JSON）

```json
{
  "name": "我的源列表",
  "version": 2,
  "sources": [
    {
      "name": "示例点播源",
      "url": "https://example.com/api.php/provide/vod",
      "detail": "https://example.com",
      "isAdult": false
    }
  ],
  "liveSources": [
    {
      "name": "示例直播源",
      "url": "https://example.com/list.m3u",
      "epg": "https://example.com/epg.xml.gz"
    }
  ]
}
```

| 字段 | 位置 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- | --- |
| `name` | 顶层 | string | 否 | 列表名称，订阅后显示在订阅条目上 |
| `version` | 顶层 | number | 否 | 格式版本，当前为 `2`（新增 `liveSources`） |
| `sources` | 顶层 | array | 否 | **点播源**数组（Apple CMS 采集站），最多 100 个 |
| `sources[].name` | 项 | string | 否 | 源显示名；缺省时使用 URL 主机名 |
| `sources[].url` | 项 | string | **是** | Apple CMS 采集接口地址（公网 http/https） |
| `sources[].detail` | 项 | string | 否 | 详情页根地址，用于列表接口拿不到播放地址、需爬详情页的源 |
| `sources[].isAdult` | 项 | boolean | 否 | 成人内容标记，默认 `false` |
| `liveSources` | 顶层 | array | 否 | **直播源**数组（M3U 播放列表），最多 50 个 |
| `liveSources[].name` | 项 | string | 否 | 源显示名 |
| `liveSources[].url` | 项 | string | **是** | M3U 播放列表地址（http/https） |
| `liveSources[].epg` | 项 | string | 否 | XMLTV 节目单地址（`xml` / `xml.gz`） |

**兼容与限制**：只写 `sources` 的老订阅照常可用，只写 `liveSources` 则是纯直播订阅；裸数组视为点播源；按 `url` 去重；点播源需为公网地址（内网/回环/保留地址静默过滤），直播源在 `LIVE_ALLOW_PRIVATE=1` 时可用内网地址。

### 兼容 TVBOX 配置与接口目录

订阅地址也可以直接填 **TVBOX 配置**（`{"sites": [...], "lives": [...], "parses": [...]}`），服务端按内容结构自动识别：导入 `sites` 中 `type: 1` 的 JSON 接口、`lives` 中 `type: 0` 的 M3U；`type: 3` 的 Spider 站点需要 TVBOX 自身的 Spider 引擎，Node 侧无法执行，会跳过并如实计数（TVBOX 配置常含上百条站点且以 Spider 为主，只导入个位数到十几个属正常现象）。也可以填**接口目录**（裸数组，元素为 `{ "name": "...", "baseUrl": "..." }`）。

> ⚠️ 这与本分支新增的「**聚合接口**」是两件事：订阅导入是「把别人的多个源加进本站」；`/api/tvbox/cms` 是「把本站的多个源合成一个接口给 TVBox 用」。前者上游已有，后者是本分支新增。

### 订阅行为

- **订阅**：设置 → 源管理 → 数据源订阅 → 填入地址 → 「订阅」，导入的点播源自动勾选、直播源自动启用；
- **同步**：订阅条目上的 **⟳** 手动强制同步，整体替换该订阅名下的源；
- **自动刷新**：每个订阅可单独设置周期（关闭 / 1 / 3 / 7 / 14 / 30 天，默认关闭）；连续失败 3 次自动暂停；
- **导出分享**：可导出为上述 JSON，也可「发布为链接」上传到公开粘贴板。发布内容**公开可读**，需长期稳定请自行托管。

---

## 开发与测试

```bash
npm install
PASSWORD=dev-password npm run dev   # http://localhost:8080
npm test                            # vitest：缓存、预取、聚合、TVBox 路由、m3u8、ssrf
npm run typecheck
npm run lint
```

本分支新增的测试覆盖：服务端分片缓存的读写 / TTL / LRU、预取会话窗口、跨源同名合并与分类映射、TVBox 聚合接口的四个分支（`ac=list` / `ac=class` / `wd=` / `ac=detail&ids=`）。

> 上游的「发布新版本」流程（`npm version` + GitHub Actions 自动构建并推送 `ghcr.io/librespark/libretv`）是**针对上游仓库**配置的，本仓库不发布自己的镜像；自托管请按上面的「Docker（推荐）」用 `docker compose up -d --build` 从源码构建。版本号仍以 `package.json` 为单一来源，部署后可用 `/api/status` 的 `version` 字段核对。

### 维护脚本

两个脚本都需要本站正在运行（默认 `http://127.0.0.1:8080`），密码从 `.env` 读取：

```bash
python3 tools/refresh-live.py   # 重新探活并生成 public/live-curated.m3u
python3 tools/refresh-bl.py     # 重新生成 public/bl-catalog.json
```

---

## 已知限制 / 注意事项

1. **TVBox 的 `t` 参数双用（口令 vs 分类）**：苹果 CMS 用 `t` 表示分类 ID，本分支的口令鉴权也用 `t`。此前配置地址写成 `...cms?t=<口令>` 时，TVBox 追加的 `t=<分类>` 会被口令遮住，**分类筛选静默失效**。现已修复：服务端取全部 `t` 值，剔掉与当前口令相同的那一个，剩下的才是分类（`pickCategoryId`）。带口令与不带口令两种形态都能正常按分类浏览。
2. **分类数据依赖各采集站自己的分类命名**：某个站没有「泰国剧」这个分类，该分类下自然没有它的内容；匹配是「中文名精确匹配」，站方改名需要同步往 `categories.ts` 的 `names` 里补名字（`pattern` 可作兜底）。
3. **一级分类单页只覆盖 3 个二级**：这是请求量（源数 × 3）与覆盖度的折中，翻页会轮转下一批二级。若要单页全量覆盖，请求量会变成源数 × 20，必然超时。
4. **源配置是「服务端唯一一份」**：浏览器不再保存自己的源列表（只在 `sessionStorage` 存勾选状态）。所以「勾选了哪些源」是每台设备各自的，源本身是全端共享的。
5. **无密码公网部署下写源接口开放**：`guardWrite` 在「未配置 PASSWORD 且没开 DISABLE_AUTH」时放行，任何访问者都能增删源。**对公网暴露时请设 `PASSWORD` 或 `SOURCES_LOCKED=1`**。
6. **删除源会让该源的历史收藏失效**：`vod_id` 里编着源 key，源被删后对应线路无法解析（前端已安全跳过、不会崩）。弹窗里有二次确认文案。
7. **多副本部署的源配置并发**：按单进程假设实现（现有部署形态）。原子 rename 保证不会写坏文件，但多副本共享同一卷时「读-改-写」可能丢更新。
8. **缓存只省重复回源**：首次播放仍需等采集站；片源速度随时段波动，实测数字会起伏。带 `Range` 的请求（拖动）不入缓存。
9. **缓存占磁盘**：默认上限 4GB、TTL 72 小时，按 LRU 淘汰；容器部署要持久化需挂卷，否则重建即清空。
10. **缓存与预取状态在进程内存**：多实例部署不共享，`serverWarm` 只反映当前实例；预取会话上限 4 个。
11. **预取会消耗上游带宽**：默认向后 100 片、6 路并发。采集站有限流时把 `SERVER_PREFETCH_CONCURRENCY` 调低或 `SERVER_PREFETCH=0`。
12. **`public/tvbox.json` 里的地址是示例值**：模板里写的是 `192.168.1.100` 与 `your-mac.local`，**部署时必须改成你的实际局域网 IP / 主机名**，否则电视端连不上；也可以直接用 `/api/status` 的 `tvboxApi`。
13. **`NEXT_PUBLIC_SERVER_MEDIA_PROXY` 需要重新构建**：它是编译期内联到浏览器包里的，改运行时环境变量无效。
14. **standalone 预构建包不含服务端新路由**：`/api/tvbox/*`、`/api/sources`、`/api/categories`、`/api/discover/list`、`/api/status` 新增字段、服务端缓存与预取都只能通过源码构建获得；`deploy/standalone/*` 只补 UI 与免密。
15. **`DISABLE_AUTH=1` 与公网**：开启后所有接口无鉴权，切勿对公网暴露。

---

## 同步上游

本仓库是 **`upstream/main` + 一个增强提交** 的纯 ahead 结构（`git rev-list --count HEAD..upstream/main` 为 0），因此有两种同步方式。

### 方式一：GitHub 网页「Sync fork」（最简单）

在仓库主页点 **Sync fork → Update branch** 即可。适用于上游没有大改、预期不会冲突的情况。

### 方式二：脚本（推荐，可控且能提示冲突热点）

```bash
bash scripts/sync-upstream.sh --dry-run   # 先看上游有多少新提交，不改动
bash scripts/sync-upstream.sh             # 拉取并合并，冲突时给出指引
bash scripts/sync-upstream.sh --push      # 合并成功后自动推送到 origin
```

脚本会：检查工作区是否干净 → 自动补 `upstream` remote → 拉取并列出上游新提交 → 合并 → 冲突时打印热点文件清单与解决步骤 → 提醒重新构建与回归。

> 手动等价命令：`git fetch upstream && git merge upstream/main`（`upstream` remote 已配置为 `https://github.com/LibreSpark/LibreTV.git`）。

### 自动同步（GitHub Actions）

仓库内置 `.github/workflows/sync-upstream.yml`：每天 UTC 03:00（北京时间 11:00）自动调用 GitHub 官方 `merge-upstream` API 检查并合并上游，也可在 Actions 页面手动触发。

- 与网页「Sync fork」按钮是**同一个接口**，行为一致：能快进就快进、能合并就合并；
- 有冲突时 workflow 会失败（**不会**留下半成品合并），并在运行摘要里提示用 `scripts/sync-upstream.sh` 手动处理；
- 同步只更新**仓库代码**，不会动本机正在运行的服务。

## 本地数据与上游同步的关系

自动同步只操作 git 仓库，**不会覆盖本机配置与数据**。二者完全分离：

| 数据 | 位置 | 会被同步影响吗 |
| --- | --- | --- |
| 点播源 / 密码 / 缓存参数（`.env`） | 本机部署目录，已在 `.gitignore` | ❌ 不影响 |
| 精选直播列表（`live-curated.m3u`） | 本机部署目录，已在 `.gitignore` | ❌ 不影响 |
| 分片缓存（`.cache/segments`） | 本机部署目录，已在 `.gitignore` | ❌ 不影响 |
| TVBox 配置（`public/tvbox.json`） | 仓库里是**模板**（示例 IP），本机是实际 IP | ⚠️ 同步不会改它（上游没有此文件）；但**重新部署时**要保留本地版本 |
| 发现页 / 榜单目录 / 增强脚本 | 仓库（本分支新增，上游没有） | ❌ 不会冲突 |

> 上游只会在**双方都改过**的同一文件上产生冲突。本分支新增的 `discover.html`、`tvbox.json`、`bl-catalog.json`、`ltv-extra.js` 上游都没有，因此永不冲突；真正可能冲突的只有我们定制过的上游文件（见下方热点清单）。

**同步后重新部署**（保留本地配置，不会用模板覆盖你的 `.env` 和 `tvbox.json`）：

```bash
bash scripts/deploy-local.sh          # 构建 + 部署 + 重启，自动保留本地配置
bash scripts/deploy-local.sh --no-build   # 用现有构建产物
```

合并时的冲突热点（都是小改动，逐条确认即可）：

- `src/components/header.tsx` 的两处「点播」入口；
- `src/app/layout.tsx` 的 `/ltv-extra.js` 脚本标签；
- `src/lib/auth.ts` 的 `isAuthDisabled` 与两处判断；
- `src/app/globals.css` 末尾的宽屏适配样式；
- `src/app/watch/page.tsx` 的 `playerUrl` / `mediaUrlForPlayer`；
- `public/ltv-extra.js` 开头的 `BASELINE_MAP`（记录上一次的点播源顺序，用于迁移浏览器旧数据，调整源顺序时要同步改）。

合并后建议重新构建，并回归：发现页、首页片源推荐、观看历史、TVBox 聚合接口（`?ac=class`、`?wd=`、`?ac=detail&ids=`）、`/api/status` 的缓存字段。

---

## 免责声明

本项目不存储、不制作任何视频内容，仅提供第三方公开接口的聚合与播放能力，内容的合法性由对应数据源负责。

本项目不内置任何采集站、直播源或影视资源，所有数据源均由使用者自行添加。请在使用前自行确认所在地区的法律法规与数据源的使用条款；因使用本项目产生的任何法律责任由使用者自行承担。
