# LibreTV 架构审查报告

> 审查对象：`LibreTV-fork`（fork 自 LibreSpark/LibreTV v2.24.3，Next.js 15/16 App Router + TypeScript）
> 规模：`src/` 下 197 个 TS/TSX 文件，约 3.8 万行（含约 80 个单测文件）
> 审查方式：逐文件阅读核心链路 + `grep` 统计 import 依赖 + 人工核对边界条件
> 结论口径：**只读审查，未修改任何 `src/` 下代码**

---

## A. 模块划分（分层）

全项目按「表现 → 接口 → 领域 → 基础设施 → 配置/数据」五层 + 一个横切的后台任务层划分。分层依据是**依赖方向**（上层依赖下层，反向依赖极少，见 B 节）。

### A1. 表现层（39 个文件）

浏览器端渲染与交互，只依赖 `client-api`（HTTP 客户端）与客户端状态/存储，**不直接访问服务端模块**。

| 模块 | 职责 |
|---|---|
| `app/page.tsx`（435 行） | 首页：搜索框、搜索结果流式渲染、豆瓣/Bangumi 推荐区 |
| `app/watch/page.tsx`（684 行） | 播放页：多源择优、换源、播放器装配、下载管理入口 |
| `app/live/page.tsx`（476 行） | 直播页：频道列表、EPG、测活状态 |
| `app/about/page.tsx` | 说明页（静态） |
| `app/layout.tsx` / `error.tsx` / `global-error.tsx` / `manifest.ts` | 应用外壳、错误边界、PWA manifest |
| `components/player-shell.tsx`（1243 行） | 点播播放器外壳：artplayer + hls.js 装配、广告过滤、自动换源、续播 |
| `components/live-player.tsx`（468 行） | 直播播放器：HLS / FLV（mpegts.js）双栈 |
| `components/source-manager.tsx`（1565 行） | 片源管理（全项目最大组件）：增删改、订阅同步、测速、导入导出 |
| `components/switch-source.tsx`（463 行） | 换源面板：候选线路 + 画质徽章 + 一键切换 |
| `components/video-card.tsx` / `detail-modal.tsx` / `douban-section.tsx` / `smart-image.tsx` | 卡片、详情弹窗、推荐区、带代理降级的图片 |
| `components/live-channel-list.tsx` / `live-epg-panel.tsx` / `live-source-manager.tsx` | 直播三件套 |
| `components/download-manager.tsx` / `skip-mark-panel.tsx` / `history-panel.tsx` / `search-history.tsx` | 离线下载、片头片尾标记、历史 |
| `components/header.tsx` / `drawer.tsx` / `dropdown.tsx` / `toast.tsx` / `states.tsx` / `icon.tsx` / `auth.tsx` / `theme.tsx` / `providers.tsx` / `settings-shared.tsx` / `site-footer.tsx` / `confirm-dialog.tsx` / `quality-badge.tsx` | 通用 UI 与基础设施组件 |
| `components/use-*.ts`（4 个） | 焦点陷阱、可视区检测、直播/画质/片源探测 hooks |

### A2. 接口层（24 个 API route）

薄适配层：参数校验 + 守卫 + 调用领域/基础设施模块 + 组装响应头。**业务逻辑基本已下沉**，这是本分支做得最好的一点。

| 分组 | 路由 | 职责 |
|---|---|---|
| 搜索/详情 | `/api/search`（275 行）、`/api/detail`、`/api/detail/rank`（160 行） | 多源搜索（支持 NDJSON 流式）、单源详情、多源测速择优 |
| 发现 | `/api/discover/list`、`/api/categories`、`/api/hot-list` | 聚合发现页列表、统一分类树、热榜 |
| TVBox | `/api/tvbox/cms`（233 行）、`/api/tvbox/play` | 苹果CMS v10 兼容聚合接口 + 播放中转 |
| 播放代理 | `/api/proxy`、`/api/proxy/[url]` | 通用流式代理（查询串 / 路径段双形态） |
| 直播 | `/api/live/playlist`、`/api/live/epg`、`/api/live/probe`（539 行）、`/api/live/stream`、`/api/live/stream/[url]` | 订阅解析、EPG、分片级测活、长连接代理 |
| 画质 | `/api/quality` | 批量画质探测（支持 NDJSON 流式） |
| 配置 | `/api/sources`、`/api/status`、`/api/source-list`、`/api/source/test`、`/api/publish`、`/api/auth` | 源 CRUD、站点状态、订阅拉取/发布、连通性测试、登录 |
| 推荐 | `/api/douban`、`/api/bangumi/calendar` | 豆瓣 / Bangumi 推荐转发 |

### A3. 领域/服务层（21 个模块）

业务规则所在地，与 HTTP 无关，可被路由与后台任务共用。

| 模块 | 行数 | 职责 |
|---|---|---|
| `aggregate.ts` | 450 | **聚合核心**：多采集站合并成一个源（列表/搜索/分类/详情），TVBox 与发现页共用 |
| `aggregate-cache.ts` | 326 | 聚合列表的服务端内容缓存：可复现 key + 源指纹 + singleflight + TTL |
| `source-rank.ts` | 301 | 多源测速择优：清晰度优先 → 同清晰度比 TTFB → 不可用垫底 |
| `categories.ts` | 411 | **统一分类体系单一事实源**：9 个一级 + 83 个叶子 + 采集站中文名精确匹配规则 |
| `cms-parser.ts` | 287 | 苹果CMS 响应解析（搜索列表 / 详情 / 详情页 HTML）、标题归一化、成人/相关性过滤 |
| `tvbox-parser.ts` | 493 | TVBox 配置/订阅解析（与 CMS 解析是两套协议） |
| `bl-catalog.ts` | 147 | 目录型分类（耽美）静态目录加载，5 分钟缓存 |
| `quality-probe.ts` | 419 | 画质深度探测：master playlist → 分片 SPS/moov → AES 解密 |
| `quality.ts` | 259 | 画质等级归一、合并、新鲜度、码率反推 |
| `quality-cache.ts` | 57 | 画质结果缓存（成功 30 分钟 / 失败 2 分钟），面板与排序共用 |
| `source-list.ts` / `tvbox-export.ts` | 121 / 95 | 源列表格式 v2 的读写与 TVBox 配置导出 |
| `douban.ts` / `douban-weekly.ts` / `douban-categories.ts` / `bangumi.ts` / `recommendation-pages.ts` | 88/143/55/77/19 | 推荐数据适配（外部 API → 内部结构） |
| `remarks.ts` / `skip-marks.ts` / `m3u-parser.ts` / `xmltv.ts` / `live-channel-filter.ts` | 113/371/119/157/130 | 备注归一、片头片尾标记、M3U 解析、EPG 解析、频道过滤 |

### A4. 基础设施层（约 22 个模块）

与具体业务无关的技术能力：出网、缓存、代理、鉴权、媒体处理。

| 模块 | 行数 | 职责 |
|---|---|---|
| `fetch-utils.ts` | 224 | 上游请求统一入口：超时、重试、逐跳安全跳转、**外加一个通用 TTL Map** |
| `ssrf.ts` | 437 | SSRF 防护：CIDR 黑名单 + DNS 预检 + 连接层 `safeLookup`（防 rebinding）+ 连接池 + 出网代理 |
| `segment-cache.ts` | 446 | 服务端分片磁盘缓存：TTL + LRU 淘汰 + singleflight + 定期清理 |
| `segment-warmer.ts` | 264 | 服务端 6 路并发分片预取（加速器） |
| `proxy-handlers.ts` | 424 | 代理实现：缓存命中/边下边攒/流式透传、m3u8 重写、直播长连接 |
| `m3u8.ts` / `m3u8-parse.ts` | 341 / 191 | 播放列表改写（服务端） / 播放列表解析（客户端预取与下载） |
| `hls-loader.ts` / `video-cache.ts` / `video-prefetcher.ts` | 266 / 294 / 462 | 浏览器侧 hls.js loader 替换、Cache Storage 缓存、客户端预取 |
| `m3u8-downloader.ts` / `mp4-transmuxer.ts` / `codec-parse.ts` | 398 / 185 / 432 | 离线下载、TS→MP4 转封装、SPS/moov 分辨率解析 |
| `http-cache.ts` | 131 | HTTP 缓存语义（Cache-Control / ETag / 304 / public-private） |
| `live-cache.ts` | 56 | 大对象 TTL 缓存（EPG 等），按字节 + 条目双上限 |
| `host-gate.ts` | 56 | 全局 per-host 并发闸门（FIFO 排队，空闸自动回收） |
| `auth.ts` / `api-guard.ts` / `tvbox-auth.ts` | 120 / 43 / 22 | HMAC 会话 cookie、路由守卫、TVBox 口令 |
| `upstream-limits.ts` | 58 | 上游响应体大小硬上限（按流累计，不信任 Content-Length） |
| `source-list-publish.ts` | 90 | 源列表发布到第三方粘贴板（多后端降级） |
| `playback-recovery.ts` / `download-saver.ts` / `download-targets.ts` / `mini-progress-bar.ts` / `volume-boost.ts` / `control-hide.ts` / `touch-pointer.ts` / `clipboard.ts` | 155/161/68/64/282/17/23/24 | 播放恢复、下载落盘、音量增强、UI 小工具 |

### A5. 客户端状态与存储层（6 个模块）

| 模块 | 行数 | 职责 |
|---|---|---|
| `store.ts` | **1088** | zustand 全局 store：源、订阅、直播、历史、收藏、健康度、画质、片头标记、设置…（**约 30 个领域**） |
| `db.ts` | 274 | Dexie/IndexedDB：分片元数据、直播测活结果 |
| `persist-storage.ts` | 179 | zustand persist 的节流写入 + 跨标签页同步 |
| `client-api.ts` | 366 | 前端唯一 HTTP 出口：统一错误、401 广播、NDJSON 流解析 |
| `types.ts` | 286 | 跨层共享类型契约（**被 56 处引用，全项目 fan-in 第一**） |
| `utils.ts` | 114 | 通用工具（被 26 处引用） |

### A6. 配置/数据层

| 模块 | 职责 |
|---|---|
| `source-store.ts`（411） | 源配置持久化：`data/sources.json` 为唯一权威，env 仅作首次种子；mtime 缓存 + 写串行化 + 原子 rename + `.bak` |
| `env-sources.ts` / `env-live-sources.ts` / `env-subscriptions.ts` / `env-recommend-source.ts` / `env-image-mode.ts` | 5 个独立环境变量读取器（无统一配置层） |
| `next.config.ts` / `Dockerfile` / `docker-compose.yml` / `.env.example` | 构建与部署配置；`.env.example` 是事实上的配置文档 |

### A7. 后台任务层（2 个模块）

| 模块 | 职责 |
|---|---|
| `instrumentation.ts` | Next 启动钩子：启动预热调度 + 分片缓存定期清理；按 runtime/phase 短路 |
| `warm-discover.ts`（426） | 分类内容定时预热：每 30 分钟刷新 9 个一级分类 × 2 页，写入长 TTL |

---

## B. 依赖关系

### B1. 关键枢纽模块（fan-in TOP 5）

按 `from '@/lib/x'` 与 `from './x'` 实际统计（含组件与路由，不含测试）：

| 排名 | 模块 | 被依赖次数 | 说明 |
|---|---|---|---|
| 1 | `types.ts` | **56** | 纯类型契约，零运行时依赖 → 健康的枢纽 |
| 2 | `utils.ts` | 26 | 通用工具 |
| 3 | `fetch-utils.ts` | **23** | 所有出网的唯一入口 → 关键且合理 |
| 4 | `store.ts` | 21 | 客户端全局状态 |
| 5 | `client-api.ts` | 16 | 前端 HTTP 唯一出口 |
| — | `api-guard.ts` | 16 | 路由守卫 |
| — | `ssrf.ts` | 14 | SSRF 防护（所有出网的下限保障） |

**评价**：枢纽模块都是「能力型」而非「上帝型」——`types`/`fetch-utils`/`ssrf` 被大量依赖是设计意图，不是耦合病。真正的上帝模块是 `store.ts`（1088 行、30 个领域，见问题 🟠-11）。

### B2. 循环依赖

全量扫描 `src/lib/*.ts` 出边后，**运行时无环**，只存在一处**类型级环**：

```
store.ts  ──(runtime)──▶  db.ts        // clearLiveProbeResultsDb / loadLiveProbeResults / saveLiveProbeResults
db.ts     ──(type-only)──▶ store.ts    // import type { LiveProbeEntry }
```

`db.ts:4` 是 `import type`，编译后擦除，因此运行时不构成环；但如果将来有人把 `LiveProbeEntry` 挪进 `types.ts`（推荐做法），这条类型环也会消失。

**结论：无运行时循环依赖。** 分层方向基本单向，跨层反向调用极少（`warm-discover`（后台）直接调 `aggregate-cache`（领域）属合理复用）。

### B3. 依赖图（分层）

```mermaid
graph TD
  subgraph P["表现层"]
    P1["page.tsx 首页"]
    P2["watch/page.tsx 播放页"]
    P3["live/page.tsx 直播页"]
    P4["player-shell / live-player"]
    P5["source-manager / switch-source"]
    P6["video-card / detail-modal / 通用UI"]
  end

  subgraph C["客户端运行时"]
    C1["client-api.ts"]
    C2["store.ts"]
    C3["db.ts + persist-storage.ts"]
    C4["video-cache / video-prefetcher"]
    C5["hls-loader.ts"]
  end

  subgraph API["接口层"]
    A1["/api/search"]
    A2["/api/detail + /detail/rank"]
    A3["/api/discover/list"]
    A4["/api/tvbox/cms"]
    A5["/api/proxy"]
    A6["/api/live/*"]
    A7["/api/quality"]
    A8["/api/sources + /status + /categories"]
    A9["/api/douban + bangumi + hot-list"]
  end

  subgraph D["领域层"]
    D1["aggregate.ts"]
    D2["aggregate-cache.ts"]
    D3["source-rank.ts"]
    D4["categories.ts"]
    D5["cms-parser.ts"]
    D6["tvbox-parser.ts"]
    D7["quality-probe.ts"]
    D8["bl-catalog.ts"]
    D9["source-list.ts"]
  end

  subgraph I["基础设施层"]
    I1["fetch-utils.ts"]
    I2["ssrf.ts"]
    I3["segment-cache.ts"]
    I4["segment-warmer.ts"]
    I5["proxy-handlers.ts"]
    I6["m3u8.ts"]
    I7["quality-cache.ts"]
    I8["host-gate.ts"]
    I9["auth.ts + api-guard.ts"]
  end

  subgraph DATA["配置/数据层"]
    S1["source-store.ts"]
    S2["types.ts"]
    S3["env-*.ts"]
  end

  subgraph BG["后台任务层"]
    B1["instrumentation.ts"]
    B2["warm-discover.ts"]
  end

  P1 --> C1
  P2 --> C1
  P2 --> C2
  P2 --> C4
  P3 --> C1
  P4 --> C4
  P4 --> C5
  P5 --> C2
  P5 --> C1
  P6 --> C2
  C1 --> S2
  C2 --> C3
  C4 --> C3
  C5 --> C4
  C5 --> I6

  A1 --> D5
  A1 --> I1
  A2 --> D1
  A2 --> D3
  A3 --> D2
  A4 --> D1
  A4 --> D2
  A4 --> D3
  A4 --> S1
  A5 --> I5
  A6 --> I1
  A6 --> I8
  A6 --> I5
  A7 --> D7
  A7 --> I7
  A7 --> I8
  A8 --> S1
  A8 --> I9
  A9 --> I1

  D1 --> D4
  D1 --> D5
  D1 --> I1
  D1 --> I2
  D1 --> D8
  D2 --> D1
  D2 --> D4
  D3 --> D1
  D3 --> D7
  D3 --> I7
  D7 --> D5
  D7 --> I1
  D7 --> I2
  D6 --> D9

  I1 --> I2
  I4 --> I1
  I4 --> I3
  I5 --> I1
  I5 --> I3
  I5 --> I4
  I5 --> I6
  I5 --> I9
  I7 --> I1
  I9 --> S2

  S1 --> S3
  S1 --> S2

  B1 --> B2
  B1 --> I3
  B2 --> D2
  B2 --> D4
  B2 --> S1
```

---

## C. 调用流程

### C1. 搜索链路（首页输入 → 多源并发 → 聚合 → 渲染）

关键点：`/api/search` 每源先取首页拿 `pagecount`，再并行取后续页，整源受 10s 总死线约束；`?stream=1` 时逐源 NDJSON 推送，健康源不必等坏源。

```mermaid
sequenceDiagram
  autonumber
  participant U as 用户
  participant HP as page.tsx 首页
  participant CA as client-api
  participant SR as /api/search
  participant FU as fetch-utils
  participant SS as ssrf
  participant CMS as 采集站 x N
  participant SC as fetch-utils 缓存

  U->>HP: 输入关键词并回车
  HP->>CA: searchStream(wd, sources, filterAdult)
  CA->>SR: POST /api/search?stream=1
  SR->>SR: guardRequest 校验会话
  SR->>SC: getCache(search:wd+源集合)
  alt 缓存命中
    SC-->>SR: SearchResponse
    SR-->>CA: done 事件
  else 缓存未命中
    par 每个源并行
      SR->>SS: checkUpstreamAllowed(source.url)
      SS-->>SR: ok
      SR->>FU: fetchUpstream(?ac=videolist&wd&pg=1)
      FU->>CMS: GET
      CMS-->>FU: list + pagecount
      FU-->>SR: Response
      SR->>SR: parseSearchList 解析
      SR->>FU: 并行 fetchUpstream(pg=2..min(pagecount,5))
      FU-->>SR: 后续页
      SR-->>CA: source 事件（逐源推送）
    end
    SR->>SR: aggregateOutcomes 去重+成人过滤+相关性过滤+排序
    SR->>SC: setCache(TTL 60s)
    SR-->>CA: done 事件
  end
  CA-->>HP: 增量渲染卡片
```

### C2. 播放链路（点卡片 → 择优 → 代理分片 → 缓存命中/回源 → 预取）

这是本分支最复杂、也是新增代码最集中的链路。

```mermaid
sequenceDiagram
  autonumber
  participant W as watch/page.tsx
  participant RK as /api/detail/rank
  participant AG as aggregate
  participant RA as source-rank
  participant QC as quality-cache
  participant PX as /api/proxy
  participant PH as proxy-handlers
  participant SEG as segment-cache
  participant WM as segment-warmer
  participant UP as 采集站 CDN

  W->>RK: GET /api/detail/rank?id&title&sources
  RK->>AG: resolveRefs → aggregateList(按片名跨源搜)
  AG-->>RK: refs 各源 vodId
  RK->>AG: aggregateDetail(refs) 拉各源线路
  AG->>UP: ?ac=videolist&ids=...
  UP-->>AG: 各源 episodes
  AG-->>RK: plays
  RK->>RA: rankSources(plays, budget 3s)
  RA->>QC: readQualityCache(源+影片)
  alt 缓存未命中
    RA->>UP: 轻量探测第一集 m3u8（并发池 3）
    RA->>QC: writeQualityCache(height, ttfb)
  end
  RA-->>RK: 按 清晰度→TTFB 排序
  RK-->>W: items + fallbackMs

  W->>PX: GET /api/proxy?url=<m3u8>
  PX->>PH: handleProxyRequest
  PH->>UP: fetchWithSafeRedirects（逐跳 SSRF 校验）
  PH->>WM: warmFromPlaylist(文本, finalUrl) 启动 6 路预取
  PH-->>W: 重写后的 m3u8（分片指向本站）

  loop 每个分片
    W->>PX: GET /api/proxy?url=<segment>
    PX->>PH: handleProxyRequest
    PH->>WM: noteSegmentPlayed 更新播放头
    PH->>SEG: getCachedSegment(url)
    alt 缓存命中
      SEG-->>PH: Buffer（X-Cache HIT）
      PH-->>W: 立即返回
    else 缓存未命中
      PH->>WM: getWarmPromise(url) 等预取最多 2.5s
      PH->>SEG: joinSegmentFetch 成为 leader
      PH->>UP: 回源并边下边攒
      PH-->>W: 流式下发
      PH->>SEG: putCachedSegment(写 tmp + rename)
      SEG->>SEG: scheduleEvict 超 4GB 时 LRU 淘汰
    end
  end
```

### C3. TVBox 链路（与发现页共用同一份缓存）

设计要点：`/api/tvbox/cms` 的列表/搜索分支与 `/api/discover/list` **同参数 → 同 key → 同一份缓存**，因此电视端与浏览器内容一致；详情分支不缓存。

```mermaid
sequenceDiagram
  autonumber
  participant TV as TVBox(OkHttp)
  participant CMS as /api/tvbox/cms
  participant TA as tvbox-auth
  participant AC as aggregate-cache
  participant AG as aggregate
  participant RA as source-rank
  participant PL as /api/tvbox/play

  TV->>CMS: GET ?ac=class
  CMS->>TA: tvboxGuard 校验口令
  CMS-->>TV: 92 项分类（9 一级 + 83 叶子）

  TV->>CMS: GET ?ac=list&t=movie&pg=1
  CMS->>CMS: pickCategoryId 剔除同名口令的 t
  CMS->>AC: aggregateListCached(sources, {categoryId, page})
  AC->>AC: buildAggregateListCacheKey（含源指纹 srcsHash）
  alt 命中
    AC-->>CMS: items + X-Cache HIT
  else 未命中
    AC->>AG: aggregateList
    AG->>AG: 阶段1 各源 ?ac=list 取 class（15 分钟缓存）
    AG->>AG: 阶段2 按分类轮转取 3 个叶子 × N 源
    AG->>AG: 同名合并 + vod_time 倒序
    AC->>AC: writeCache(TTL 90s)
  end
  CMS->>CMS: slice(0,60) 与发现页切同一刀
  CMS-->>TV: {code:1, page, pagecount, list}

  TV->>CMS: GET ?wd=老友记&ac=detail（注意：带 ac=detail 但无 ids）
  CMS->>CMS: 仅按 ids 判定详情 → 落到列表分支
  CMS->>AC: aggregateListCached({wd})
  AC-->>CMS: 搜索结果

  TV->>CMS: GET ?ids=<聚合id>
  CMS->>AG: decodeAggregatedId + aggregateDetail
  AG->>AG: 各源并发取详情
  CMS->>RA: rankSources 排序线路
  CMS-->>TV: vod_play_url 指向 /api/tvbox/play
  TV->>PL: GET ?u=<原始分片>
  PL->>PL: 302/代理到 /api/proxy（享受同一份分片缓存）
```

### C4. 发现页链路

```mermaid
sequenceDiagram
  autonumber
  participant D as discover 页面
  participant CAT as /api/categories
  participant SRC as /api/sources
  participant DL as /api/discover/list
  participant AC as aggregate-cache

  D->>CAT: GET /api/categories
  CAT-->>D: 统一分类树（categories.ts 单一事实源）
  D->>SRC: GET /api/sources
  SRC-->>D: 当前生效源（data/sources.json 或 env 种子）
  D->>DL: GET /api/discover/list?cat=movie&pg=1&h=24&src=a,b
  DL->>DL: 参数白名单（h 仅 0/24/168/720，pg clamp 1..1000）
  DL->>AC: aggregateListCached(源子集, {categoryId, page, h})
  Note over AC: 源子集有自己的 srcsHash<br/>天然按「勾选组合」分桶
  AC-->>DL: items + cache 元信息
  DL->>DL: slice(0,60) + 补 srcUrl
  DL-->>D: JSON + Cache-Control + ETag（304 支持）
```

### C5. 后台任务链路（启动 → 预热 + 定期清理）

```mermaid
sequenceDiagram
  autonumber
  participant NX as Next 启动
  participant INS as instrumentation.register
  participant WD as warm-discover
  participant SC as segment-cache
  participant AC as aggregate-cache
  participant UP as 采集站

  NX->>INS: register()
  INS->>INS: NEXT_RUNTIME!=='nodejs' 或构建期 → return
  INS->>WD: startDiscoverWarmScheduler()
  WD->>WD: state() 取 globalThis 状态（幂等）
  WD->>WD: setInterval(30min) + setTimeout(10s 首轮)
  INS->>SC: startEvictTimer()
  SC->>SC: timerStarted 标记（幂等）+ setInterval(5min)

  Note over WD: 首轮 / 每 30 分钟
  WD->>WD: 防重入检查 running
  WD->>WD: getSources() 取当前源
  loop 9 个一级分类（并发 2）
    loop 前 2 页（串行）
      WD->>AC: aggregateListCached({categoryId, page}, noCache, ttl 1800s)
      AC->>UP: 该分类 3 叶子 × N 源（约 21 个请求）
      AC->>AC: writeCache（长 TTL，撑到下一轮）
    end
  end

  Note over SC: 每 5 分钟
  SC->>SC: evictChain 串行 → evictIfNeeded
  SC->>SC: 扫目录、清过期、按 LRU 降到 90%
```

---

## D. 问题清单

分级：🔴 严重（数据丢失/安全/功能错误/资源耗尽）｜🟠 中等（性能/耦合/边界）｜🟡 轻微（异味/重复/可观测性）

**统计：🔴 3 条，🟠 13 条，🟡 12 条，共 28 条。**

### 🔴 严重问题

#### 🔴-1 分片代理整链 8 秒超时，慢源/大分片会被截断

- **位置**：`src/lib/proxy-handlers.ts:38`（`TIMEOUT_MS = 8000`）、`src/lib/proxy-handlers.ts:249-252`
- **代码**：
  ```ts
  const result = await fetchWithSafeRedirects(url, {
    headers: { 'User-Agent': UA, Accept: '*/*' },
    signal: AbortSignal.timeout(TIMEOUT_MS),   // ← 作用于整个响应体，不只是响应头
  });
  ```
- **问题**：`AbortSignal.timeout` 计时器在拿到响应头后**不会清除**，8 秒后中止的是整个 body 流。`streamAndCacheSegment` 里 `reader.read()` 因此 reject → `controller.error()` → 播放器收到截断的分片。
- **触发条件**：单分片下载耗时 > 8s（采集站限速 200~250KB/s 时，2MB 分片即需 8~10s），或 `.mp4` 直链（`SEGMENT_EXT` 含 `mp4`，整片会走这条路径）。
- **影响**：慢源上表现为「播到一半卡死/黑屏」，且**越是本分支想优化的慢源越容易触发**。同项目里 `segment-warmer.ts:141` 对同一操作给的是 15s，口径不一致，说明这是遗漏而非设计。
- **建议**：分片路径改用 `fetchWithSafeRedirects(url, init, { headerTimeoutMs: 15_000 })`（该参数已实现，正是为「只对响应头限时」而加，直播流在用）；或引入独立 `SERVER_SEGMENT_TIMEOUT_MS` 默认 30s。

#### 🔴-2 `decodeAggregatedId` 从最后一个 `-` 切分，vodId 含 `-` 时解析出错误源

- **位置**：`src/lib/aggregate.ts:225-241`
- **代码**：
  ```ts
  export function encodeAggregatedId(refs) {
    return refs.map((r) => `${r.sourceKey}-${r.vodId}`).join('~');   // 源 key + '-' + vodId
  }
  export function decodeAggregatedId(id) {
    const at = part.lastIndexOf('-');        // ← 从右往左找分隔符
    const sourceKey = part.slice(0, at);     // 若 vodId 含 '-'，这里会把 vodId 的一段吃进 key
  ```
- **问题**：分隔符在**左侧**（`sourceKey` 恒不含 `-`，`source-store.ts:85` 的 `KEY_PATTERN = /^[a-z0-9_]+$/` 已保证），但解析用了 `lastIndexOf`。当 `vodId = "123-1"` 时：`"web_ab12-123-1"` → `sourceKey="web_ab12-123"`、`vodId="1"`。
- **影响**：`aggregateDetail` 的 `byKey.get(sourceKey)` 返回 `undefined` → 抛「未知的源」→ TVBox 详情/播放拿到空列表。maccms 站点的 `vod_id` 含 `-` 并不罕见（分集/合集 id），且该错误**静默**（`Promise.allSettled` 吞掉），表现为「电视端某些片点开无线路」。
- **建议**：改用 `indexOf('-')`（首个分隔符），并在 `encodeAggregatedId` 里对 `sourceKey` 做 `/^[a-z0-9_]+$/` 断言；`~` 与 `-` 也应在 `vodId` 上做转义或白名单校验。

#### 🔴-3 分片在内存中至少两份副本，且无全局内存预算 → 小内存容器 OOM

- **位置**：`src/lib/proxy-handlers.ts:264-290`（tee 缓冲）、`src/lib/segment-warmer.ts:137-147`（预取全量读）
- **代码**：
  ```ts
  // proxy-handlers.ts
  const chunks: Uint8Array[] = [];                     // 第 1 份：最多 32MB
  ...
  void putCachedSegment(url, Buffer.concat(chunks.map(c => Buffer.from(c))));  // 第 2、3 份：map 复制 + concat 复制
  ```
  ```ts
  // segment-warmer.ts
  const buf = Buffer.from(await result.res.arrayBuffer());  // 整个分片一次性进内存
  ```
- **问题**：
  1. `Buffer.concat(chunks.map(c => Buffer.from(c)))` 同时存在 chunks（≤32MB）、map 产出的副本（≤32MB）、concat 结果（≤32MB），单分片峰值可达 **96MB**；
  2. 预取侧 `CONCURRENCY=6 × MAX_SESSIONS=4 = 24` 路并发，若命中 5MB 分片即 120MB 常驻峰值，命中大分片可到 GB 级；
  3. 没有任何全局字节预算或背压，只有单条目 32MB 上限。
- **影响**：`/api/quality` 的注释里已经记录过「探测峰值把容器顶到 OOM」的历史；分片路径的峰值远大于探测。512MB 容器在多设备同时播放时有实际 OOM 风险，进程崩溃 = 全站不可用（含后台预热）。
- **建议**：(a) 用 `Buffer.concat(chunks, total)` 直接指定长度，省掉 `map` 那一份；(b) 预取改为「流式写盘」而不是 `arrayBuffer()` 全量读（`segment-cache` 已支持 tmp+rename，只需把 `writeFile` 换成流写入）；(c) 加一个进程级 `inflightBytes` 预算，超限时降级为纯流式透传（不缓存）。

### 🟠 中等问题

#### 🟠-1 `quality-cache` 的「面板与排序共用一份缓存」在多入口打包下不成立

- **位置**：`src/lib/quality-cache.ts:1,39,56` → `src/lib/fetch-utils.ts:202`
- **问题**：`quality-cache` 的 key 设计正确（源+影片），但存储层是 `fetch-utils` 的**模块级** `const cache = new Map()`。Next 按路由分入口打包，`/api/quality` 与 `/api/detail/rank` 各持一份 `fetch-utils` 模块实例 → 两份互不相通的缓存。
- **讽刺之处**：`aggregate-cache.ts:93-112` 已经用 `Symbol.for` + `globalThis` 精确解决过同一个问题，并写了详细注释说明「模块级 Map 是多份互不相通的内存」，但 `fetch-utils` / `quality-cache` 没跟着改。
- **影响**：展开换源面板探测一次、择优排序再探测一次，**同一影片的 m3u8 被拉两遍**——这正是该模块注释里说要避免的事。同理 `aggregate.ts:206` 的 `tvbox:classes:` 缓存也在 TVBox 与发现页两个 bundle 各存一份，`ac=list` 请求翻倍。
- **建议**：把 `fetch-utils` 的通用缓存迁到 `globalThis`（与 `aggregate-cache` 同一套写法），或让 `quality-cache` 自带一个 `globalThis` 存储。

#### 🟠-2 `aggregateList` 两阶段串行等待，且无总死线，最慢的源决定整体耗时

- **位置**：`src/lib/aggregate.ts:353-381`
- **问题**：
  ```ts
  const resolved = await Promise.allSettled(sources.map(fetchSourceClasses));   // 阶段1：先全部等完
  ...
  const settled = await Promise.allSettled(tasks.map(fetchSourcePage));        // 阶段2：再全部等完
  ```
  两阶段是**串行**的，各自 `timeoutMs = 9000` → 理论最坏 18s。`Promise.allSettled` 意味着必须等最慢的那个源返回（或超时）才继续，快源的结果被压着。
- **影响**：冷缓存首次访问发现页/TVBox 的 TTFB 由最慢源决定。`aggregate-cache` 只解决了「第二次访问」，第一次体验仍然差。
- **建议**：(a) 阶段 1 与阶段 2 合并为「拿到 class 就立刻发该源的页面请求」（per-source 流水线，而非两轮 barrier）；(b) 引入软死线（如 `softDeadlineMs = 2500`），到点用已收集到的结果返回，未完成的源继续在后台写缓存（stale-while-revalidate 语义）。

#### 🟠-3 `/api/search` 无界并发：50 源 × 5 页 = 最多 250 个同时出网请求

- **位置**：`src/app/api/search/route.ts:209`（`slice(0, 50)`）、`:227`（`Promise.all(sources.map(...))`）、`:111-121`（每源并行取后续页）
- **问题**：源之间用 `Promise.all`（无并发上限），源内页之间也并行。上游完全没有 `host-gate` 那样的全局闸门（对比 `/api/quality` 与 `/api/live/probe` 都加了）。
- **影响**：多个用户同时搜索即可打出数百并发；同一采集站的多个源（镜像站很常见）会被瞬时打满 → 触发限流 → 全部超时 → 用户看到「全部失败」。`host-gate.ts` 已存在且实现良好，只是搜索链路没用。
- **建议**：源级并发池（如 8），并对 `hostOf(source.url)` 走 `withHostLimit`。

#### 🟠-4 TVBox 详情分支对多个 `ids` 串行处理，每个 id 还要跑一次测速探测

- **位置**：`src/app/api/tvbox/cms/route.ts:117-157`
- **代码**：`for (const id of idList) { await aggregateDetail(...); await rankSources(...); }`
- **问题**：`aggregateDetail`（多源并发，但受最慢源约束）+ `rankSources`（3s 探测预算）**逐个 id 串行**。TVBox 批量请求 5 个 id 时最坏 5 ×（10s + 3s）。
- **影响**：电视端「详情页转圈」；OkHttp 默认读超时 10s，很容易被判定失败。
- **建议**：id 之间改并发（上限 3），并把 `rankSources` 的探测预算在批量场景下收窄（或首条 id 探测、其余按未探测排序）。

#### 🟠-5 `/api/detail/rank` 的跨源搜索绕过 `aggregate-cache`

- **位置**：`src/app/api/detail/rank/route.ts:71`
- **代码**：`const { items } = await aggregateList(pool, { wd: title, page: 1, timeoutMs: 8000 });`
- **问题**：直接调 `aggregateList`，而项目里已有 `aggregateListCached`（同参数同 key，发现页/TVBox 都在用）。播放页每次打开都要付一次 7 源并发搜索的代价。
- **影响**：每次进播放页多 1.6~2.7s 的串行前置耗时（在 `aggregateDetail` 之前），且白白多打 7 个上游请求。
- **建议**：改调 `aggregateListCached`（注意 `pool` 子集有独立 `srcsHash`，天然分桶，不会污染发现页缓存）。

#### 🟠-6 `fetch-utils` 缓存超限直接 `clear()`，会连带清掉画质/搜索/详情缓存

- **位置**：`src/lib/fetch-utils.ts:214-223`
- **代码**：
  ```ts
  if (cache.size > 500) {
    for (const [k, v] of cache) if (now > v.expiresAt) cache.delete(k);
    if (cache.size > 500) cache.clear();     // ← 整体清空
  }
  ```
- **问题**：一个 Map 里混放了 4 种语义完全不同的数据（搜索结果、详情、画质结论、采集站 class 列表）。未过期条目超过 500 时**全清**。
- **影响**：搜索高峰后，画质缓存被清空 → 换源面板重新探测全部源（源站请求风暴）→ 又填满 → 再清空，形成周期性抖动。`live-cache.ts:5` 的注释已经明确指出这个风险并为此单独实现了缓存，说明团队已知，但通用缓存本身没修。
- **建议**：按领域拆分独立缓存实例（或至少改成 LRU 逐出而非 `clear()`），并把「缓存容量」与「缓存语义」解耦。

#### 🟠-7 服务端分片缓存以完整 URL 的哈希为 key，带临时签名的分片永不命中

- **位置**：`src/lib/segment-cache.ts:54-56`
- **代码**：`return createHash('sha256').update(url).digest('hex').slice(0, 40);`
- **问题**：大量 CDN 分片地址带一次性参数（`?auth_key=...&expires=...&sign=...`，或 m3u8 里每次刷新都变的 token）。同一集每次播放 URL 都不同 → key 全不同 → **缓存永远 MISS**，且同一集的 N 份副本各自占 4GB 配额，把真正能复用的条目 LRU 挤出去。
- **影响**：本分支的核心卖点（服务端分片缓存 + 预取）在这类源上完全失效，还反过来加剧磁盘压力。
- **建议**：key 生成时剥离已知的临时参数（`expires`/`auth_key`/`sign`/`token`/`wsSecret`/`wsTime` 等），或提供 `SERVER_CACHE_KEY_STRIP` 正则配置；同时保留完整 URL 作为 meta 里的溯源字段。

#### 🟠-8 预取器用 `getCachedSegment` 判断「是否已缓存」，等于把整片读进内存再丢掉

- **位置**：`src/lib/segment-warmer.ts:173`
- **代码**：`if (await getCachedSegment(url)) { session.done += 1; continue; }`
- **问题**：`getCachedSegment` 会 `readFile` 整个分片（≤32MB）并刷新 mtime，只为判断存在性。
- **影响**：24 路并发预取时，每片都要先全量读盘（命中场景下纯浪费 I/O 与内存带宽），磁盘慢的机器上预取吞吐被自己拖垮。
- **建议**：加一个 `hasCachedSegment(url)`（`stat` 即可，顺带做 TTL 判断），预取路径用它；`getCachedSegment` 留给真正要数据的调用方。

#### 🟠-9 定时预热每轮约 378 个上游请求，与用户请求抢带宽且不受 host 闸门约束

- **位置**：`src/lib/warm-discover.ts:389-405`
- **计算**：9 个一级分类 × 2 页 × （3 叶子 × 7 源 ≈ 21 请求）= **378 请求/轮**，每 30 分钟一轮，并发 2 个分类 → 峰值约 42 个并发出网。
- **问题**：预热器不走 `host-gate`，也不感知用户请求的在途情况；`aggregateList` 内部 `Promise.allSettled` 无软死线。
- **影响**：采集站限流时，预热与用户请求互相踩踏；`lastSuccess` 只统计「没有抛错」，`allSettled` 下即使全部源超时也计为成功（统计失真）。
- **建议**：(a) 预热复用 `host-gate`；(b) 加「最近 60s 有用户请求则跳过本轮」的让路策略；(c) `lastSuccess` 改为按「返回条数 > 0」判定；(d) 默认 `DISCOVER_WARM_PAGES=1`，把预算留给用户路径。

#### 🟠-10 HLS/m3u8 解析有 4 份独立实现，码率反推表重复 2 份

- **位置**：
  - `src/lib/m3u8.ts:161,274`（EXTINF 解析）
  - `src/lib/m3u8-parse.ts:87,123,175`（完整 `ParsedPlaylist`）
  - `src/lib/quality-probe.ts:54-131`（`parseBestHeight` + `parseMediaPlaylist`）
  - `src/lib/segment-warmer.ts:47-58`（`parsePlaylistSegments`）
  - `src/lib/m3u8-parse.ts:54-69` 与 `src/lib/quality.ts:245-259`：**完全相同的 `inferHeightFromBitrate` 档位表，两份**
- **影响**：目前 4 份实现对「master vs media」「EXT-X-MAP」「AES-128」「BYTERANGE」的覆盖度各不相同（`segment-warmer` 的版本连 EXTINF 时长都不解析）。任一处的边界修复不会传播到其它三处，长期必然漂移出「面板说 720P、播放器档位说 1080P」这类自相矛盾。
- **建议**：以 `m3u8-parse.ts` 为唯一解析器（它最完整），其余三处改为复用；`inferHeightFromBitrate` 只保留 `quality.ts` 一份。

#### 🟠-11 `store.ts` 是 1088 行 / 约 30 个领域的上帝 store

- **位置**：`src/lib/store.ts`（1088 行，44 个状态字段 + 60+ actions）
- **问题**：源管理、订阅、直播、历史、收藏、健康度、画质、片头标记、设置、播放进度全部在一个 zustand store 里，并且直接 import `db`（IndexedDB）与 `persist-storage`。任何一处改动都要动这个文件，`source-manager.tsx`（1565 行）与它形成了双向的巨型耦合。
- **影响**：可维护性；任何一次 persist 迁移都可能波及无关领域；单测只能整体 mock。
- **建议**：按领域拆成 4~5 个 slice（`sourcesSlice` / `liveSlice` / `playerSlice` / `settingsSlice`），用 zustand 的 slice 组合模式；`db` 访问抽成 repository。

#### 🟠-12 配置出网代理后连接层 SSRF 校验失效，而应用层校验在 DNS 失败时 fail-open

- **位置**：`src/lib/ssrf.ts:93-104`（`catch { return false }`）、`src/lib/ssrf.ts:336-340`（注释已承认代理模式下连接层校验不生效）
- **问题**：`isBlockedByDNS` 在解析失败时返回 `false`（放行）。正常路径下有连接层 `safeLookup` 兜底；但一旦部署者配了 `HTTPS_PROXY`，`createUpstreamDispatcher` 返回 `ProxyAgent`，连接层校验整层失效，**只剩这个 fail-open 的应用层校验**。
- **触发条件**：部署了出网代理 + 攻击者控制的域名在预检时解析失败（NXDOMAIN/超时）而代理侧解析成功。
- **影响**：内网可达（SSRF）。虽然需要特定部署形态，但 `README` 明确支持代理部署。
- **建议**：DNS 解析失败时改为 fail-closed（返回 `{ok:false, reason:'域名解析失败'}`）；或在代理模式下强制要求 `isBlockedByDNS` 成功解析后才放行。

#### 🟠-13 并发池实现有三份重复

- **位置**：`src/lib/source-rank.ts:186-196`（`runPool`）、`src/lib/warm-discover.ts:248-261`（`runWithConcurrency`）、`src/app/api/quality/route.ts:69-84`（`runWithConcurrency`）
- **问题**：三份语义相同的「定长并发池」，细节还不一致（一个用 `Math.min(limit, items.length)` 建 lane，一个用 `Math.max(1, Math.min(...))`；一个不兜异常，两个兜）。
- **建议**：抽到 `lib/concurrency.ts`，与 `host-gate` 放在一起，形成「并发控制」统一能力。

### 🟡 轻微问题

#### 🟡-1 `segment-cache` 的两个 singleflight Map 仍是模块级

- **位置**：`src/lib/segment-cache.ts:341`（`const inflight = new Map()`）、`:370`（`const inflightWrites = new Map()`）
- **说明**：同文件 `:114-121` 已经为 `totalBytes` 写了长注释解释「必须用 globalThis，否则多入口各一份」，但两个去重表没跟着改。后果是同一分片在「代理 bundle」与「预取 bundle」里各回源一次（去重失效），不是内存泄漏（有 `finally` 清理），但与该文件的自我约定矛盾。

#### 🟡-2 `evictIfNeeded` 收尾的全量重扫会覆盖并发写入的增量

- **位置**：`src/lib/segment-cache.ts:257`（`g.totalBytes = await scanTotal()`）
- **说明**：淘汰过程中若有 `putCachedSegment` 完成并执行 `g.totalBytes += ...`，随后这行把它覆盖掉 → 内存值偏低 → 短暂超限。下次超限会重扫自愈，属可接受的自愈型偏差。

#### 🟡-3 `aggregate-cache` 用 FIFO 而非 LRU；singleflight 等待者的元信息不准

- **位置**：`src/lib/aggregate-cache.ts:224-233`（`evict` 按插入序删除）、`:324-325`（等待者返回 `status:'MISS', ageSeconds:0`）
- **说明**：`readCache` 不更新顺序，热点 key 可能被长尾搜索挤掉；跟随者明明复用了在途结果却报 `MISS`，`X-Cache` 观测会误导排障。

#### 🟡-4 `aggregate-cache` 直接把缓存对象引用下发给调用方

- **位置**：`src/lib/aggregate-cache.ts:288-293`
- **说明**：`{...hit.value}` 只做浅拷贝，`items` 数组与其中 `refs` 数组是共享引用。目前两个调用方（`discover/list`、`tvbox/cms`）都只 `slice` + `map` 不改原对象，但任何人将来写一句 `items.sort()` 就会污染缓存。

#### 🟡-5 运行时修改预热环境变量不生效

- **位置**：`src/lib/warm-discover.ts:295-329`、`:356-362`
- **说明**：`interval` 在 `start` 时固化为 `setInterval` 的周期，`warmDiscoverCache` 每轮重读配置但**不检查 `enabled`**。因此运行时把 `DISCOVER_WARM_ENABLED` 改成 0 不会停掉已启动的定时器，改 `DISCOVER_WARM_INTERVAL` 也不会换周期——只能重启。`/api/status` 展示的 `enabled` 会与实际行为不一致。

#### 🟡-6 用户带 `nocache=1` 的请求会把预热写入的长 TTL 覆盖成 90s

- **位置**：`src/app/api/discover/list/route.ts:50,81` → `src/lib/aggregate-cache.ts:305-310`
- **说明**：`noCache` 只跳过读，写入仍用默认 TTL。调试一次 `?nocache=1`，该分类的预热成果就退化到 90s，下一轮预热前一直 MISS。

#### 🟡-7 代理口令用 `===` 比较；匿名图片白名单里写死了第三方镜像域

- **位置**：`src/lib/proxy-handlers.ts:213-222`（`token === expected`）、`:62-69`（`doubanio.viki.moe`）
- **说明**：口令比较非常量时间（`auth.ts` 里已用 `timingSafeEqual`，此处未对齐）；白名单里硬编码了与豆瓣无关的第三方镜像域，既是代码异味，也扩大了匿名可代理的范围。

#### 🟡-8 `/api/status` 无守卫，暴露源地址、缓存统计与版本

- **位置**：`src/app/api/status/route.ts:29-60`
- **说明**：未登录即可拿到 `defaultSources`（全部采集站 URL）、`serverCache.dir`（缓存目录绝对路径）、`serverWarm` 会话数、`discoverWarm` 统计。信息量偏大，建议脱敏或对未登录者只返回 `passwordRequired/verified/version`。

#### 🟡-9 `source-store` 的 `cached` / `writeChain` 是模块级，多入口各一份

- **位置**：`src/lib/source-store.ts:99,102`
- **说明**：`getSources()` 被 4 个路由 + 预热器调用，每个 bundle 各自 `fs.stat` + 各自持有缓存 → 每请求一次 `stat` 系统调用、mtime 变更时被重复读盘。`writeChain` 目前只有一个写入口（`/api/sources`），暂不会丢更新，但一旦新增写入口（如导入）就会跨 bundle 失效。建议同样迁到 `globalThis`。

#### 🟡-10 `live-cache` 同样是模块级 store

- **位置**：`src/lib/live-cache.ts:21`（`const store = new Map()`）
- **说明**：`/api/live/playlist` 与 `/api/live/epg` 是两个入口，各自持有一份 EPG/订阅缓存（EPG 可达数十 MB），内存占用翻倍且互不命中。

#### 🟡-11 用异常做控制流：`parseDetail` 抛错被多处 `try/catch` 当「无数据」用

- **位置**：`src/lib/cms-parser.ts:82-89`（无数据时 `throw new Error`），消费方 `src/app/api/detail/route.ts:73-78`、`src/lib/quality-probe.ts:281-288`
- **说明**：`catch {}` 掩盖了「上游格式异常」与「确实没有资源」的区别，排障时丢失信息（`proxy-handlers` 里对 SSRF 拒绝专门做了区分，这里没有）。

#### 🟡-12 `env-*` 五个模块各自读环境变量，没有统一配置层

- **位置**：`src/lib/env-sources.ts` / `env-live-sources.ts` / `env-subscriptions.ts` / `env-recommend-source.ts` / `env-image-mode.ts`
- **说明**：每个模块独立解析、独立兜底，缺少统一的「配置读取 + 校验 + 默认值 + 一次性打印生效配置」入口。`.env.example` 有 7KB，实际生效值只能靠猜。

---

## 架构总评

### 优点

1. **分层纪律好，业务逻辑真正下沉了**。24 个路由几乎都是「校验 + 守卫 + 调一个领域函数 + 装响应头」，`aggregate` / `aggregate-cache` / `source-rank` / `quality-probe` 都能被路由与后台任务复用。这是本分支相比上游最大的结构性进步，也是 TVBox 与发现页能「天然一致」的根本原因。
2. **单一事实源贯彻得彻底**。分类只在 `categories.ts` 定义一次（92 项由它派生）；源配置只在 `source-store` 一处权威；播放列表改写只在 `m3u8.ts`；分页切刀（60）在发现页与 TVBox 各写一次但有明确注释约束。这类「只允许一处定义」的意识在同类项目里少见。
3. **安全防护是分层且经过实战迭代的**。SSRF 做了「字面量校验 → DNS 预检 → 连接层 safeLookup（防 rebinding）→ 每跳重校验」四层，还处理了 IPv4-mapped IPv6、CGNAT、`evil-douban.com` 这类绕过；代理与直播用两把不同的尺子且有交集开关。注释里带 issue 编号（#941/#969/#980/#984/#992），说明是被真实攻击/故障驱动的，不是纸面设计。
4. **缓存体系的分层思考清晰**。服务端内容缓存（`aggregate-cache`，key 可复现 + 源指纹失效 + singleflight）、磁盘分片缓存（`segment-cache`，TTL/LRU 分离 + 原子写 + 定期校准）、HTTP 缓存（`http-cache`，ETag/304/private-public）、大对象缓存（`live-cache`，字节+条目双限）、浏览器缓存（`video-cache`）各司其职，且每处都有「为什么不用另一处」的说明。
5. **边界与降级处理相当克制**。上游响应体按流限长、环境变量一律 clamp、非法配置回落默认、单个源失败不影响整体、坏 JSON 回落种子而不是 500、写入失败只是不缓存。几乎每个可能炸的地方都有兜底。

### 三个最大的架构风险

1. **「多入口打包 = 多份模块级状态」这条暗礁只清了一半**。`aggregate-cache`、`segment-cache.totalBytes`、`warm-discover` 用 `globalThis` 修好了，但 `fetch-utils`（画质/搜索/详情/class 四类缓存）、`live-cache`、`segment-cache` 的两个 singleflight、`source-store` 的 `cached`/`writeChain` 仍是模块级。后果不是崩溃而是**静默失效**——缓存不命中、去重不生效、探测翻倍，且从外部完全看不出来（`X-Cache` 只是 MISS，没人知道是打包造成的）。这是当前最值得系统治理的一条。
2. **上游请求没有全局流量治理**。`host-gate` 只覆盖 `/api/quality` 与 `/api/live/probe`；`/api/search`（最多 250 并发）、`aggregateList`（21 请求/次）、预热器（378 请求/轮）、预取器（24 并发）全部直连上游。这些路径叠加时（用户搜索 + 预热进行中 + 两台设备在预取）没有任何机制保证采集站不被打挂。一旦被封 IP，全站所有源同时失效——这是「可用性单点」。
3. **慢源/大对象的时间与内存预算缺失**。`aggregateList` 无软死线（等最慢源）、分片代理 8s 全链超时（截断）、分片 tee 三份副本无全局内存预算（OOM）。三者共同点是：**用「单请求局部预算」代替「链路级预算」**，在单用户开发环境看不出问题，在多设备 + 慢源的生产环境会集中暴露。

### 改进优先级

| 优先级 | 事项 | 对应问题 | 理由 |
|---|---|---|---|
| **P0** | 修 `decodeAggregatedId` 切分方向 + 补 `sourceKey` 断言 | 🔴-2 | 一行改动，静默功能错误，TVBox 点播失败 |
| **P0** | 分片代理改用 `headerTimeoutMs`（只限响应头） | 🔴-1 | 一处改动，直接消除慢源截断；`fetchWithSafeRedirects` 已支持 |
| **P0** | 分片 tee 去掉 `map` 复制 + 预取改流式写盘 | 🔴-3 | 内存峰值降一个数量级，防 OOM |
| **P1** | `fetch-utils` / `quality-cache` / `live-cache` 状态迁 `globalThis` | 🟠-1、🟡-10 | 统一模式，一次性消除「静默失效」类问题 |
| **P1** | `aggregateList` 加软死线 + 阶段合并 | 🟠-2 | 冷启动 TTFB 从「最慢源」降到 2.5s 上限 |
| **P1** | 上游流量治理：搜索/聚合/预热接 `host-gate`，预热让路用户请求 | 🟠-3、🟠-9 | 防采集站封 IP（可用性单点） |
| **P1** | `detail/rank` 改走 `aggregateListCached`；TVBox 详情 id 并发化 | 🟠-4、🟠-5 | 播放页少 1.6~2.7s 前置耗时 |
| **P2** | 分片缓存 key 剥离临时签名参数 | 🟠-7 | 决定缓存卖点是否真的生效 |
| **P2** | 统一 m3u8 解析器（4 → 1） | 🟠-10 | 防长期漂移，减少维护面积 |
| **P2** | `store.ts` 拆 slice；`runWithConcurrency` 抽公共 | 🟠-11、🟠-13 | 可维护性 |
| **P2** | DNS 失败改 fail-closed；`/api/status` 脱敏；口令常量时间比较 | 🟠-12、🟡-7、🟡-8 | 纵深防御收口 |
| **P2** | 预热统计按「返回条数」判定；`nocache` 不降级 TTL | 🟠-9、🟡-6 | 可观测性准确性 |

---

## 附：本次审查对「已知关注点」的核对结论

| 关注点 | 结论 |
|---|---|
| `aggregate-cache` / `segment-cache` 用 globalThis 是否有内存泄漏或竞态 | **无泄漏**：`store` 有 `MAX_CACHE_ENTRIES=200` + FIFO 淘汰（`:74,224-233`），`inFlight` 有 `MAX_IN_FLIGHT=100` 且成功/失败双向清理（`:314-321`）；`segment-cache` 的 `evictChain` 串行化有效（`:267-280`）。仅有两处自愈型偏差：🟡-2（重扫覆盖增量）、🟡-3（FIFO 非 LRU） |
| `source-rank` 测速探测有无无界并发、超时后是否释放 | **并发有界**：`runPool` + `PROBE_CONCURRENCY=3`（`:186-196,243`）；**资源释放正确**：`budgetController.abort()` 后 `probeSource` 走 `signal.aborted → {aborted:true}` 且不写失败缓存（`:169-175`），`inflight` 在 `finally` 删除（`:176-178`）。唯一小问题：`inflight` Map 无上限，但 key 数受 `maxCandidates=5 × 并发请求数` 约束且必然清理，可接受 |
| `warm-discover` 是否与用户请求抢上游、失败重试策略 | **确实抢**（🟠-9：378 请求/轮、无 host 闸门、无让路机制）；**重试策略偏弱**：单页失败只记录不重试，下一轮 30 分钟后才补；`lastSuccess` 判定失真（`allSettled` 下全超时也算成功） |
| `instrumentation.ts` 的 dev 热重载是否真幂等 | **是幂等的**：两个 `start*` 都靠 `globalThis` 状态判重（`warm-discover.ts:199-230,305`、`segment-cache.ts:291-294`），热重载不会产生第二个定时器。但存在 🟡-5：运行时改 `enabled`/`interval` 不生效 |
| `aggregate.ts` 的 `Promise.allSettled` 多源聚合是否该加超时/竞速 | **应该加**（🟠-2）：当前是「等所有源」，最坏 18s（两阶段各 9s）。建议软死线 + 阶段合并，而非硬竞速（硬竞速会丢掉慢但可用的源） |
| 各处 `Map` 是否有上限 | `fetch-utils.cache`：有上限但用 `clear()` 兜底（🟠-6）；`segment-warmer.sessions`：`MAX_SESSIONS=4` 有界，`segmentIndex`/`warming` 随会话清理（有界）；`aggregate-cache.store`：200 有界；`live-cache.store`：10 条 + 256MB 有界；`host-gate.hostGates`：空闸自动删除（有界）；`auth.attemptMap`：60s 定时清理（有界）；`source-rank.inflight` / `segment-cache.inflight(Writes)`：**无显式上限**，但生命周期短且必然清理（可接受） |
