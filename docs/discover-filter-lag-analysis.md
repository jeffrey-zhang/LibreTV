# 发现页「按类别筛选卡顿」机制分析 + TVBox 对照

> 纯分析文档，不含任何代码改动。
> **v5（本文档当前版本）**：已整合工程师（Kou）的**四轮**实测回执。凡标注 `【实测】` 的数字来自实测（关键实验带方法说明），其余为读代码推演。凡我推断但未隔离验证的，均显式标注。
> **v5 主要变更**：TTL 与「要不要条件回源」由上游响应头实测决定（**不做条件回源**）；配额共享机制确认安全（mtime-LRU）+ 三个附带改动；参数全部改为数据驱动。
> **历史修订**：v4 作废了 v3 的"MISS 耗时拆解"（跨分类相减，非配对实验）；v3 新增 A 机制（图片连接池饥饿）；v4 补充 542 张封面统计与 §5.0 测量陷阱。
> 关键行号已标注，便于核对。

分析范围：
- `src/lib/warm-discover.ts`（预热）
- `src/lib/aggregate-cache.ts`（缓存 / key / TTL）
- `src/lib/aggregate.ts`（聚合、软死线、请求放大）
- `src/lib/categories.ts`（分类树规模）
- `src/lib/host-gate.ts`（按 host 限流）
- `src/app/api/discover/list/route.ts`、`src/app/api/tvbox/cms/route.ts`
- `public/discover.html`（前端渲染）

---

## 0. v5 修订：整合四轮实测后的最终结论（先看这一节）

两轮实测的结果：
- **v1 的 5 条预判中 4 条被证实**（覆盖缺口、latest 永不预热、TTL 不降级、部分结果被缓存），**1 条被修正**（让路概率被高估）；
- **新增 1 条 v1 未识别的机制 A（图片连接池饥饿）**，v2 已提为感知第一；
- **v3 进一步证实 A（70× 隔离实验）**，并新增一条影响缓解方案的发现：**`/api/proxy` 没有服务端图片缓存**。

### 0.1 修订后的归因排序（按"用户感知到的卡顿"排序）

| 级别 | # | 机制 | 实测证据 | 触发条件 |
|---|---|---|---|---|
| **T1** | **A** | **图片连接池饥饿：服务端 HIT 也被拖成百毫秒~秒级** | 【实测·v3 隔离】同一 HIT 响应：图片空闲 **6ms** → 图片刚触发时 **422ms**（**70×**），最坏观察到 **2574ms**；`Network.setBlockedURLs('*/api/proxy*')` 屏蔽图片后稳定 **7ms** | 上一屏封面正在下载，**6 条 HTTP/1.1 连接被占满、其余排队** |
| **T1** | **B** | **覆盖缺口：latest + 83 叶子 + 翻页全部 MISS** | 【实测】`?pg=1` 三次 **MISS 2652 / 3996 / 3891ms**；配对实验屏蔽图片后 MISS 仍 **1.2~2.9s**（纯上游聚合，与 A 无关）；覆盖率 **9/94 = 9.6%** | 首屏 / 点二级 / 翻页 / 切时间档 / 关源 |
| **T2** | **C** | **连点丢请求（loading 互斥吞点击 + 内容串档）** | 【实测】点「记录片」(MISS 3490ms) → 300ms 后点「电影」→ **电影请求 0 条发出**；再点一次「电影」仍 0 请求（`selectCat` 因 `state.cat` 已是 movie 早退）→ **必须点第三个分类才自愈** | **只在 MISS 窗口必中**；HIT（6ms）时几乎不可能触发 |
| **T2** | **D** | **回访串行补页 8s + 期间点击全被吞** | 【实测】page=4 回访：pg1 HIT 1ms → pg2 MISS 4010 → pg3 MISS 2221 → pg4 MISS 1675 → **总墙钟 8005ms**；期间 `loading=true`，点击全被 C 吞掉 | 回访用户（sessionStorage 存了 page） |
| **T3** | **E** | **软死线部分结果被缓存** | 【实测】`wd=繁花` 在 4007ms 只拿到 **37 条**并被缓存 90s；`movie&h=24` 只有 **4 条**；同 URL 90s 内 4 次 items 恒为 60（不"先少后多"） | 上游慢 / 部分源超时 |
| **T3** | **F** | host-gate 3/主机 + 预热并发 2 分类 | 未实测 | 用户请求落在预热窗口内 |
| **T3** | **G** | `MAX_CACHE_ENTRIES=200` LRU 挤掉预热条目 | 未实测 | 长会话 >200 个 key |
| **latent** | **H** | 预热整轮让路 | 【实测】8s 间隔连打 5 分钟，那轮**照常执行**（9/9，13169ms，`lastSkippedReason=None`）→ **概率低于预期，降为潜在风险** | 最近 60s 内有**真正回源的 MISS**（HIT 不算） |

### 0.2 最重要的认知修正

**① 修好覆盖不等于修好卡顿。A 与 B 是两个独立成因，各自的作用域是干净的。**

> ⚠️ **v4 更正：本文档 v3 曾写「MISS = 上游 1.7~2.5s + 连接争用 1.0~2.1s」，该拆解已作废。**
> 它来自跨分类相减（blocked 喜剧片 2456ms vs unblocked 科幻片 1732ms），**不是配对实验**，不能相减。
> 严格配对实验（同一批 3 个二级分类、全部 `nocache=1` 强制 MISS、三种条件各测一遍）结果：

| leaf | ① 屏蔽图片 | ② 图片空闲 | ③ 图片在飞 |
|---|---|---|---|
| movie_comedy | 2872.5 ms | 1957.6 ms | 1070.4 ms |
| movie_scifi | 1232.6 ms | 1118.8 ms | 4007.4 ms |
| movie_horror | 1284.1 ms | 2804.6 ms | 1281.1 ms |
| **均值** | **1796 ms** | **1961 ms** | **2119 ms** |

→ 三组均值 1.80 / 1.96 / 2.12s，**差异完全落在单样本噪声里（1.07~4.01s）**。
→ **A 对 MISS 的额外贡献，本次实验测不出来。不要声称"A 给 MISS 加了 1~2s"。**

**正确的表述是「作用域分离」**：

```
HIT  点击：6~7ms（图片空闲）  →  422ms（图片在飞，70×），极端观察 2574ms   ← A 的全部作用域
MISS 点击：1.2~4.0s（上游聚合，屏蔽图片后仍 1.2~2.9s）                    ← B 的全部作用域，与 A 无关
```

→ **修 A 救的是「本来 6ms 却变成 0.4~2.5s」的 HIT 场景；修 B 救的是「1.2~4.0s」的 MISS 场景。**
→ **两条独立、必须分别修**（这个结论不变，且被配对实验加强：屏蔽图片后 MISS 仍 1.2~2.9s，上游聚合是硬底）。
→ **但不要再声称"只修 B 能到 2.5s / 只修 A 能到 2.0s"这类数字** —— 那是基于已作废拆解的推算。

**② grid 空白窗口 ≈ 那一个请求的耗时（差值 ≤5ms）。**

【实测】10/8/423/1734/2461ms 的空白窗口，对应请求 7/6/422/1732/2456ms。
→ **用户看到的白屏时长就是这一个请求的耗时，中间没有别的卡点。** 这条可以直接当"用户感知指标"用。

**③ "有时候卡有时候不卡"的完整解释。**
- **A 只在"首次访问某分类"触发**（封面未进浏览器磁盘缓存）；回访时只新发 1 张图、其余走磁盘缓存 → A 不触发。
- 但以下三种情况会**退化成"首次"**，线上容易漏判：无痕/清缓存/换设备换浏览器；30 天 `max-age` 到期；**采集站换了 `vod_pic` URL**（缓存 key 变 → 全量重下）。
- 首次访问（B 必中）→ MISS 窗口 1.7~4.6s → C 必中；回访（B 多为 HIT、无 A）→ 几乎不卡。

**④ C 的触发窗口 = 首个请求耗时，不是固定时长。**
实测：HIT 6ms（几乎撞不上）→ 图片在飞 422ms → MISS 1.7~4.6s（几乎必中）。
→ **不要在 HIT 环境里验 C，会误判为"不存在"。**
→ 附带推论：**修 A 会把 C 的触发窗口从 1.7~4.6s 压到 6~20ms，C 从"必现"降为"几乎不可复现"**；但 C 的代码缺陷仍在（`load()` 静默 return + `selectCat` 早退不自愈），该修还得修。

### 0.3 覆盖率分母修正

我原文档用"83 个可见叶子 + latest = 93"；实测 `/api/categories` 返回 **一级 9 + 二级 84 = 93**（84 含 1 个 hidden 的 `bl_pick`、1 个 catalog），加 `latest` 共 **94** 个分类维度取值。
→ **规范分母取 94**：命中 9 条（含收益≈0 的 `bl`）= **9.6%**；剔除 `bl` 的有效命中 8 条 = **8.5%**。两个数都成立，差别只在"算不算 bl"。
→ **叠加翻页**：`movie` 的 `pagecount=294` → 94 × 4（时间档）× 294 ≈ 11 万 key → 覆盖 **≈0.03%**（按 9/27636 计）。

### 0.4 渲染不是瓶颈（明确排除）

【实测】60 卡渲染：逐条 `innerHTML` **2.4ms** + 布局 **5.3ms**；一次性拼接 0.9 + 3.9ms。
→ **≤8ms，完全不是瓶颈，不要往渲染方向优化。** 所有耗时都在网络与连接调度上。

### 0.5 一个此前漏掉的交互细节

【实测】切分类后**滚动位置不清零**（滚到 2400 切分类，`scrollY` 仍 2438），全文件无 `scrollTo(0)`。
→ 用户在新分类下停在中部、看到的是第 20~40 张卡，配合 A（连接饥饿）会误以为"上面没内容"。

### 0.6 v3 新增、v5 补全：`/api/proxy` 没有服务端图片缓存（会改缓解方案）

【实测】同一张封面「直连原站」vs「经 `/api/proxy`」：

| # | 直连 | 代理首次 | 代理二次 | 原图 bytes | 代理 bytes |
|---|---|---|---|---|---|
| 1 | 3.39s | 1.43s | 0.57s | 26343 | **26343** |
| 2 | 1.55s | 0.56s | 0.96s | 27761 | **27761** |
| 3 | 0.91s | 0.51s | 0.65s | 31771 | **31771** |
| 4 | 1.24s | 0.86s | 0.56s | 32672 | **32672** |

- **字节数完全一致 → 纯透传，无重编码/降质**；TTFB 0.38~1.39s ≈ 上游耗时 → **代理本身不慢**。
- **关键**：响应头只有 `Cache-Control: public, max-age=2592000` + `etag`，**没有 `Age` / `X-Cache`**；同一 URL 间隔 30s 再打是 **1.99s → 2.46s**（没有变快）。
  → **每个"浏览器缓存未命中"的封面都要现打上游。**
- 这条直接改变 A 的缓解优先级：**服务端加图片缓存是收益最大、且不动前端的一条**（见 §4.1）。
- 代码印证：`proxy-handlers.ts:218-222` 只设响应头、把 `response.body` 直接流出去，确实没有任何服务端存储。

**更关键的是：仓库里已经有一整套磁盘缓存子系统，只是图片被排除在外。**

`src/lib/segment-cache.ts` 已经具备缓解 A 所需的**全部能力**：

| 能力 | 现成实现 |
|---|---|
| 磁盘缓存目录 | `cacheDir()`（:27） |
| 容量上限 + LRU 淘汰 | `MAX_CACHE_BYTES`（默认 **4GB**，:32）、`forceEvict()`（:404）、`startEvictTimer()`（:412，instrumentation 已启动） |
| TTL | `CACHE_TTL_MS`（默认 **72h**，:39） |
| 单条上限 | `MAX_ENTRY_BYTES = 32MB`（:42） |
| 读 / 写 / 流式写 | `getCachedSegment`（:134）、`putCachedSegment`（:432）、`putCachedSegmentFromStream`（:469） |
| singleflight（同 URL 只回源一次） | `fetchSegmentOnce`（:535）、`joinSegmentFetch`（:566） |
| 签名参数剥离（避免 token 抖动导致永不命中） | `DEFAULT_STRIP_PARAMS`（:63-67） |
| 运维可观测 | `getServerCacheStats`（:599，已接 `/api/status`）、`clearServerCache`（:624） |

**唯一的拦路条件**（这是关键）：

```ts
// segment-cache.ts:47-53
const SEGMENT_EXT = /\.(ts|m4s|m4v|m4a|mp4|aac|key)(?:$|[?#])/i;
export function isCacheableSegment(url: string): boolean {
  if (!ENABLED) return false;
  return SEGMENT_EXT.test(url);          // ← 图片（jpg/png/webp/avif）一律 false
}
```

→ **图片不是"没有缓存方案"，而是被这个正则挡在门外。**
→ 因此 A 的修复**不是新建子系统，而是给已有子系统加一类可缓存资源**（扩展名白名单 + 更小的单条上限 + 更短的 TTL），风险与工作量都远低于我原先的估计。

**白名单该加哪些扩展名（【实测】10 个分类共 542 张真实封面的统计）**：

| 扩展名 | 数量 | 占比 | 现行 `SEGMENT_EXT` 判定 |
|---|---|---|---|
| jpg | 405 | 74.7% | ❌ 挡在门外 |
| **webp** | **131** | **24.2%** | ❌ 挡在门外 |
| png | 4 | 0.7% | ❌ 挡在门外 |
| jpeg | 1 | 0.2% | ❌ 挡在门外 |
| 无扩展名 | 1 | 0.2% | ❌ 挡在门外 |
| **合计命中** | **0 / 542** | **0.0%** | — |

- **现行正则命中率 0%** → 正好解释了"图片完全没缓存"的实测结果。
- **真正会漏的是 webp（24.2%）**：只加 `jpg/png` 会漏掉四分之一。
- **建议白名单 `{jpg, jpeg, png, webp, avif, gif}` → 覆盖 99.8%**，剩 0.2% 走 content-type 兜底（可选，不做也无所谓）。
- **v3 我曾担心"封面 URL 常常没有扩展名、需要两段式 content-type 判定"——实测只有 0.2%（1 张 gstatic 的 `images?q=tbn:...`），性价比不高，不建议为此上两段式。**

**三个参数的实测依据（v5：全部改为数据驱动，不再拍脑袋）**：

| 参数 | 现值 | 建议 | 依据 |
|---|---|---|---|
| 单条上限 `MAX_ENTRY_BYTES` | 32MB | **图片单独 512KB~1MB** | 【实测】6 张封面：最小 26.3KB / 中位 32.2KB / 最大 34.4KB，**均值 30.4KB**。32MB 太宽：一旦有源返回异常大图或非图响应被误判，**一条就能吃掉 32MB** |
| TTL `CACHE_TTL_MS` | 72h | **图片取 `min(上游 max-age, 24h)`；无上游缓存头 → 6h 或不缓存** | 见下方「上游自己已声明不可变」 |
| 容量 `MAX_CACHE_BYTES` | 4GB（本机 `.env` 覆盖为 **5GB**） | **不动** | 图片工作集 = 93 分类 × 60 张 × 30.4KB ≈ **170MB = 配额的 3.3%**；要挤掉分片得先吃掉 2.62GB 余量 ≈ **8.9 万张**，实际达不到 |

**上游自己已经声明「不可变」——所以不需要条件回源（v5 关键结论）**

【实测】抽 6 个不同源站的封面，**直接问上游**（不经我们的代理）：

| host | upstream max-age | ETag | Last-Modified |
|---|---|---|---|
| www.imgzy360.com:7788 | 2592000 (30d) | 有 | 有 |
| web.feifeiacc.vip | 2592000 (30d) | 有 | 有 |
| p.lzp261211.com | 2592000 (30d) | 有 | 有 |
| image.jinyingimg.com | 604800 (7d) **+ immutable** | 有 | 有 |
| www.mdzypic.com | 2592000 (30d) | 有 | 有 |
| **encrypted-tbn0.gstatic.com** | **无任何缓存头** | **无** | **无** |

→ **5/6 的采集站封面自带 `max-age ≥ 7 天` + ETag + Last-Modified，其中一家显式写 `immutable`（内容永不变）。**

**结论（推翻 v3/v4 的建议）**：
- ❌ **不需要「每次命中带 `If-None-Match` 条件回源」**。上游已经声明"这个 URL 的内容 7~30 天不变"，去 304 校验等于质疑上游的承诺，**纯浪费往返，而且会把 A 的问题引回来一部分**。
- ✅ **TTL 也不必拍 6h**：取 `min(上游 max-age, 24h 上限)` → 本例 = 24h。既尊重上游语义，又有兜底上限。**我们设 24h 甚至比上游的 30d 还保守。**
- ⚠️ **唯一例外是 gstatic**（目录型「耽美」的封面，加密缩略图 `images?q=tbn:...`，**无任何缓存头**）→ 单独降级：TTL 6h，或干脆不缓存（它只占 0.2%，不值得为它设计策略）。
- 📌 **v3/v4 里「封面会换，所以必须尊重 etag」这条降级为「可选，gstatic 类无头源除外」，不再是 P0。** 实测**没有证据**支持"同一 URL 内容变化"——5 个源都声明 30 天/immutable。若真出现同 URL 换图，那是**上游违约**，不该由我们的缓存策略兜。

**配额共享的副作用：短期安全，但有三个值得一起改的点**

【实测】本机 8080 现场：`maxBytes=5.00GB`、`bytes=2.38GB (47.6%)`、`files=3,627`（平均 688KB）、剩余 2.62GB、TTL 72h。

**好消息（机制上确认安全）**——`segment-cache.ts` 的淘汰是**「最近使用」LRU，不是「最近写入」**：
1. `entries.sort` 先按过期、再按 **mtime 升序**（`:318-380`）；
2. `getCachedSegment` 命中时 `utimes(file, now, now)` **刷新 mtime**（`:157-160`）。

→ **正在播的分片只要被读就一直在队尾，不会被图片挤掉。** 这点可以直接写进修复设计。

**但有三个真问题，建议一起改**：

| # | 问题 | 缓解 |
|---|---|---|
| ① | `MAX_ENTRY_BYTES=32MB` 对图片太宽（见上表） | 图片单独 512KB~1MB |
| ② | **「预取但未播」的分片有被挤的理论风险**：预取器会 ahead 写入 ~100 个分片，它们的 mtime = **写入时间**；用户暂停 10 分钟 → mtime 变老，而图片在被疯狂 touch → 排序时排到图片前面 → **可能被淘汰，恢复播放时要重新下载** | 预取写入时把 mtime 设成「未来 N 分钟」，或给分片/图片设独立配额下限。风险低（要跨 5GB 线才触发），但机制成立 |
| ③ | `getServerCacheStats`（:599）只报总字节数，**无法区分谁占的** | meta 里加 `kind: 'segment' \| 'image'`，stats 按 kind 分桶 |

> 关于 ③ 的诚实说明：**Kou 无法回答"有没有观察到分片被挤"，因为图片还没进缓存，这个交互现在无法观测**。不是"观察到没问题"，是"观测不到"。加 `kind` 字段是让这个交互可观测的前提。
> **结论：短期不需要分桶、不需要调配额**（图片工作集仅 3.3%）；但 ①②③ 建议与 P0-1 一并处理，成本很低。

---

## 1. 预热覆盖矩阵

### 1.1 预热实际写了哪些 key

`resolveWarmConfig()`（warm-discover.ts:147-179）默认值：

| 配置项 | 默认值 | 位置 |
|---|---|---|
| `DISCOVER_WARM_ENABLED` | 开 | :151 |
| `DISCOVER_WARM_INTERVAL` | 1800s | :26 / :152 |
| `DISCOVER_WARM_TTL` | 1800s | :28 / :158 |
| **`DISCOVER_WARM_PAGES`** | **1**（注释明确：2 页 = 378 请求/轮，留给用户路径） | :36 / :164 |
| `DISCOVER_WARM_CONCURRENCY` | 2 | :44 / :165 |
| `DISCOVER_WARM_CATEGORIES` | 空 → `CATEGORY_TREE.map(g => g.id)` = **9 个一级**（movie/tv/variety/anime/short/doc/sports/bl/other） | :127-130 |
| `DISCOVER_WARM_DELAY` | 10s | :46 |
| 让路窗口 | 60s | :39-42 |

`warmDiscoverCache()` 调用 `aggregateListCached` 传的 options（:436-440）：

```ts
aggregateListCached(
  sources,                                        // 全量源（getSources 顺序）
  { categoryId, page, background: true },          // ← 只有 categoryId + page
  { noCache: true, ttlSeconds: config.ttlSeconds } // ← 写 1800s
)
```

**没有 `h`、没有 `year`、没有 `src`** → 归一化后 `hours=0`、`year=''`、`srcsHash` = 全量源指纹。

因此一轮预热**只写 9 个 key**（key 模板见 aggregate-cache.ts:194-209）：

```
list:v1:-:<group>:1:0:-:<H(全量源)>
   ↑   ↑    ↑     ↑ ↑ ↑        ↑
   |   |    |     | | |        └─ sha1(所有源 key:url)[0:12]
   |   |    |     | | └─ year 空
   |   |    |     | └─ hours=0（不限时间）
   |   |    |     └─ page=1
   |   |    └─ 9 个一级 id 之一
   |   └─ wd 空
   └─ 版本
```

具体 9 条：`...:movie:1:0:-:H`、`...:tv:1:0:-:H`、`...:variety:1:0:-:H`、`...:anime:1:0:-:H`、`...:short:1:0:-:H`、`...:doc:1:0:-:H`、`...:sports:1:0:-:H`、`...:bl:1:0:-:H`、`...:other:1:0:-:H`。

> 其中 `bl` 的预热条目**确实写进去了、也确实能被命中**，但**收益≈0**：`aggregateList` 对目录型分类走 `loadCatalog` 静态 JSON 分支（aggregate.ts:386-403），0 个上游请求，本身就有 5 分钟文件缓存（bl-catalog.ts:37），MISS 路径只要几毫秒。
> 所以：**写了 9 条，其中真正节省时间的只有 8 条。**

### 1.2 用户会请求哪些 key

| 请求来源 | 实际参数 | key 片段 | 是否被预热覆盖 |
|---|---|---|---|
| **发现页首屏（默认「全部」）** | 无 `cat`、`pg=1`、无 `h`、全源 | `-:latest:1:0:-:H` | ❌ **MISS（必然）** |
| 发现页点一级「电影/电视剧/…」 | `cat=movie`、`pg=1`、`h=0`、全源 | `-:movie:1:0:-:H` | ✅ HIT（8 条有效） |
| 发现页点二级「动作片/国产剧/…」 | `cat=movie_action` 等 **83 个可见叶子** | `-:movie_action:1:0:-:H` | ❌ MISS（83/83 全未预热） |
| 翻页「加载更多」 | `pg=2..N`（N 可达数千） | `-:<cat>:<pg>:0:-:H` | ❌ MISS（`pages=1`） |
| 时间档「今日更新 / 近 7 天 / 近 30 天」 | `h=24 / 168 / 720` | `-:<cat>:1:<h>:-:H` | ❌ MISS（3 档全未预热） |
| 片源子集（关掉任意一个源） | `src=env_0,env_1,…` | `-:<cat>:1:0:-:<H(子集)>` | ❌ MISS（`srcsHash` 变了，天然分桶） |
| 耽美年份档 | `cat=bl&year=y2025` 等 5 档 | `-:bl:1:0:y2025:H` | ❌ MISS（但 0 上游请求，代价≈0） |
| 搜索 | `wd=xxx` | `<wd>:latest:1:0:-:H` | ❌ MISS（设计上就不预热） |
| TVBox 首页（不传 t） | 同 latest | `-:latest:1:0:-:H` | ❌ MISS |
| TVBox 点一级 | `t=movie&pg=1` | `-:movie:1:0:-:H` | ✅ HIT |
| TVBox 点二级（分类栏 83 项） | `t=movie_action&pg=1` | `-:movie_action:1:0:-:H` | ❌ MISS |
| TVBox 翻页 | `pg=2..N` | `-:<cat>:<pg>:0:-:H` | ❌ MISS |

### 1.3 覆盖率结论

**「第一页 + 不限时间 + 全源」这个最常用切片内的 key 空间：**

| 分类维度 | key 数 | 预热命中 |
|---|---|---|
| `latest`（首屏 / TVBox 无 t） | 1 | 0 |
| 一级分类 | 9 | 8（第 9 条 `bl` 收益≈0，见上） |
| 二级叶子 | 83 | 0 |
| **合计** | **93** | **8** |

> **覆盖率 = 8 / 93 ≈ 8.6%**（把"能命中但没收益"的 `bl` 也算进去是 9/93 ≈ 9.7%）
>
> **v2 分母修正**：实测 `/api/categories` 返回一级 9 + 二级 84 = 93 个 id（84 含 1 个 hidden、1 个 catalog），加 `latest` 共 **94**。规范取 94 → **9/94 = 9.6%**（有效 8 条 = 8.5%）。上面表里用 83 是因为发现页只渲染 83 个可见叶子，两个口径都对，差别只在"算不算 hidden 的 `bl_pick`"。

**再叠加时间档（×4）：** 93 × 4 = 372 → 8/372 ≈ **2.2%**
**再叠加翻页（pg 1..3）：** 93 × 3 = 279 → 8/279 ≈ **2.9%**
**再叠加源子集：** key 空间 ×(2^7−1) 量级 → 覆盖率趋近 **0**

### 1.4 必然 MISS 的组合（逐条点名）

1. **首屏「全部」`latest`——永远 MISS，且无法通过配置修好。**
   `resolveWarmCategories` 用 `GROUP_BY_ID / LEAF_BY_ID` 校验（:136），`'latest'` 不在任何一张表里，配 `DISCOVER_WARM_CATEGORIES=latest` 会被当成「不存在的分类」告警并忽略。**这是当前设计的一个结构性盲区：最高频的 key 恰好是唯一不可能被预热的 key。**
2. **83 个二级分类全部 MISS**（`pages`/`categories` 都覆盖不到，只能靠配 `DISCOVER_WARM_CATEGORIES` 手工列 83 个 id，且每轮请求量 ×10）。
3. **`pg ≥ 2` 全部 MISS**（`DEFAULT_WARM_PAGES=1`，最大可配 5）。
4. **`h = 24 / 168 / 720` 全部 MISS**（预热不传 `h`）。
5. **任意 `src` 子集 MISS**（`srcsHash` 参与 key）。
6. **`bl` 的 5 个年份档 MISS**（无 `year`），但因走静态目录，代价≈0。
7. **预热条目过期后的所有请求**（见 §M5：TTL == 间隔 + 让路跳过 = 忙时长期冷）。

---

## 2. 机制层归因（按影响排序）

> **阅读提示（v2）**：`§M0`（图片连接池饥饿）是 v2 新增条目，物理位置排在前端小节之后，
> 但**实际感知优先级最高**——请以 §0.1 的排序表为准。M1~M8 是 v1 的原始编号，保留以便对照。

### M1（最高）首屏 key 从未预热 + 它是最高频请求

- **触发条件**：打开 `/discover.html`（默认 `state.cat='all'`，discover.html:158）→ 无 `cat` 参数 → route `cat=''` → `categoryId: undefined` → key 落 `latest`。
- **后果**：`aggregateList` 走「最新」分支（aggregate.ts:433-445），**7 个源 × 1 个 `?ac=videolist&pg=1`**，TTFB = 最慢源。
- **量级**：实测注释给的区间 1.6~2.7s（aggregate-cache.ts:11-12）；软死线下限 4s 上限可达 9s+（§M4）。
- **为什么最严重**：它不只是「第一次」，而是 `DISCOVER_CACHE_TTL=90s` + 浏览器 `max-age=90` + `stale-while-revalidate=180`，用户 4.5 分钟后重新打开就是全新 MISS。且**首屏无任何旧内容兜底**（§M3）。
- **一个补充事实（影响复现方法）**：`restoreState()`（discover.html:616-629）会把上次的 `cat` 从 sessionStorage 恢复回来，所以**回访用户可能直接落在某个一级分类上（那样就命中预热了）**。要稳定复现 `latest` 的 MISS，请用**全新会话 / 无痕窗口 / 先点一下「全部」chip**。

### M2 预热覆盖率 8.6%：点分类 = 结构性 MISS

- **触发条件**：点任意二级分类 chip（83 个里的任意一个）、点「加载更多」、切时间档、关掉一个源。
- **后果**：每次都走完整 MISS 路径 → 冷启动一次聚合。
- **单次成本**：
  - 二级分类：7 源 × 1 叶子 = **7 个 `videolist`**（+ 冷启动 7 个 `ac=list`，15 分钟内复用，aggregate.ts:65）；
  - 一级分类：7 源 × 3 叶子 = **21 个 `videolist`**（+ 冷 7 个 `ac=list`）；
  - `latest`：7 个 `videolist`（不需要 class）；
  - `bl`：0 个。
- **关键放大器**：一级分类的「3 叶子」是按 `page` 轮转取窗口的（aggregate.ts:196-199），所以 **`pg=1` 与 `pg=2` 的内容互不重叠**，翻页永远是新 MISS，永远 21 个请求。
- **结论**：用户感知的「每点一次分类等 2~4 秒」= M2 的直接表现。预热只挡住了 9 个一级 chip 的第一次点击，其余全部漏。

### M3 前端切分类 = 清空重建 + 无骨架屏 + 无防抖 + loading 互斥吞点击

代码事实（public/discover.html）：

| 行为 | 位置 | 事实 |
|---|---|---|
| `reset()` | :342-345 | `state.items=[]`、`state.seen={}`、**`grid.innerHTML=''` 立即清空**；没有骨架屏、不保留旧内容 |
| `selectCat()` | :333-340 | 先 `reset()` 再 `load()`，顺序上必然先白屏再等网络 |
| `load()` 互斥 | :396-398 | `if (state.loading) return Promise.resolve();` ← **静默丢弃** |
| 无防抖 | 全局 | 分类 chip 的 `onclick` 直接调 `selectCat`，无 debounce/throttle |
| 状态文案 | :427 | 只有 `加载中…` 一行小字 |
| 渲染 | :362-372 | `renderAppend` 逐卡片 `tmp.innerHTML = cardHtml(it)`（60 次 HTML 解析，约 10-20ms，**不是主因**） |
| 图片 | :348-360 | `loading="lazy"` ✅；但 `src` 走 `/api/proxy?url=`（:187），切分类后 **60 个新 URL 全部重新请求** |
| 去重集合 | :431-436 | `state.seen` 是普通对象，`reset` 重建，成本可忽略 |
| 首屏请求 | :644-655 | `/api/categories` + `/api/sources` 是 `Promise.all` **并行** ✅，然后才 `load()` |
| 恢复会话 | :657-663 | `savedPage`（最多 6）**串行**补页：`load().then(more)` ← 6 次串行 MISS |

**M3 里有一个真实功能 bug（不只是慢）**：
`selectCat` 先把 `state.cat` 改成新分类并清空 grid，然后 `load()` 因 `state.loading===true` **直接返回、不发请求**。于是：
- 在途的旧请求回来后，把**旧分类的 items 追加进已清空的 grid** → 新 chip 下显示旧分类内容；
- 且**不会补发新分类的请求**，必须再点一次（此时 `loading=false`）才有数据。
- 用户观感：「点了没反应 / 列表卡住 / 内容对不上」。

**图片链路的独立成本**（proxy-handlers.ts:218-222）：
`/api/proxy` 对图片是**流式透传、无服务端缓存**，只给浏览器 `Cache-Control: public, max-age=2592000`。所以：
- 首次进某分类：60 张海报（lazy 后约 12~24 张进入视口）= 12~24 个**经本站回源的实时请求**，浏览器 HTTP/1.1 每 host 6 连接 → 3~4 批；
- 文字列表已经出现、海报一张张"补"上来 → 主观"卡"的第二个来源；
- 第二次回同一分类才吃浏览器 30 天缓存（这是唯一免费的路径）。

> ⚠️ **v2 升级**：这条不只是"海报补得慢"，它还会**反向拖慢 API 请求本身**（见 §M0）。
> 【实测】`/api/proxy` 单张 **0.67 / 1.35 / 3.15s**，6 并发墙钟 **1.04s**、12 并发 **2.21s**（线性排队，说明服务端+上游都是串行化瓶颈）。

### M0（v2 新增，实际感知第一）图片连接池饥饿：服务端 HIT 也被拖成秒级

- **机制**：HTTP/1.1 同域最多 6 条并发连接。切分类时 `reset()` 清空 grid 并立刻重建 60 个 `<img>`，**上一屏已发出的封面请求仍在占用连接**（按 Chrome 行为推断，从 DOM 移除不会 abort 已发出的请求 —— ⚠️ **此点未做隔离实测，仅由现象推断**），于是用户点下一个分类发出的 `/api/discover/list` **必须排队**等连接空闲。
- **【实测·v3 决定性隔离】**（CDP `Network.setBlockedURLs(['*/api/proxy*'])` + `setCacheDisabled(true)`）：

  | 场景 | 请求耗时 | grid 空白 | X-Cache |
  |---|---|---|---|
  | **屏蔽图片** · 点「电影」 | **7 ms** | 10 ms | HIT |
  | **屏蔽图片** · 点「喜剧片」 | **2456 ms** | 2461 ms | MISS |
  | 放开图片 · 点「电影」（图片空闲） | **6 ms** | 8 ms | HIT |
  | **放开图片 · 封面刚触发时点「电影」** | **422 ms** | 423 ms | HIT |
  | 放开图片 · 点「科幻片」 | **1732 ms** | 1734 ms | MISS |

  → **同一份 HIT 响应：图片空闲 6ms → 图片在飞 422ms（70×）**；屏蔽图片后稳定 7ms。
  → **屏蔽图片后 MISS 仍 1.2~2.9s** → **A 与 B 确实相互独立**，不存在"修一个就够"。
- **作用域（v4 更正，替代原"耗时构成"）**：
  ```
  HIT  点击 = 6~7ms（图片空闲） → 422ms（图片在飞，70×），极端 2574ms   ← A 只影响这里
  MISS 点击 = 1.2~4.0s（上游聚合；屏蔽图片后仍 1.2~2.9s）               ← B 只影响这里，与 A 无关
  ```
  > ⚠️ v3 曾写「MISS = 上游 1.7~2.5s + 连接争用 1.0~2.1s」，**该拆解已作废**（跨分类相减，非配对实验）。
  > 严格配对实验（同批 3 个叶子、全 `nocache=1`、三条件各测一遍）三组均值 **1.80 / 1.96 / 2.12s**，差异落在噪声内 → **A 对 MISS 的贡献测不出来**。
- **为什么这条排第一**：它让"命中缓存"这个本该 <50ms 的路径也变成 0.4~2.6s。**只扩预热（修 B）无法消除它。**
- **触发条件**：上一屏封面正在下载 → **6 条连接被占满、其余排队**。
- **为什么"回访不卡"**：图片有 `max-age=2592000`；【实测】切回已访问过的分类只新发 **1** 张图、其余 23 张走磁盘缓存 → A 不触发。
- **会退化成"首次"的三种情况（线上容易漏判）**：① 无痕/清缓存/换设备换浏览器；② 30 天 `max-age` 到期；③ **采集站换了 `vod_pic` URL**（缓存 key 变 → 全量重下）。
- **加剧因素（v3 新增）**：`/api/proxy` **没有服务端图片缓存**（§0.6）→ 每个"浏览器未命中"的封面都要现打上游，占用连接的时间被拉长到 0.5~2.5s/张 → A 更严重。**加服务端图片缓存是缓解 A 最直接的一步。**
- **协议前提（已确认一半）**：【实测】本机 `next start` 三个 URL 全是 **HTTP/1.1** → A 在本地成立。**线上若前面有 nginx/Caddy 开 h2，A 会大幅缓解甚至消失 → 线上必须单独验一次**（§5.10）。

### M4 软死线 4000ms + 「成功即写缓存」= 部分结果被钉住

- **代码**：`SOFT_DEADLINE_MS=4000`（aggregate.ts:324-328）、`MIN_EARLY_ITEMS=12`（:331）、`Promise.race([all, deadline])`（:451-465）。
- **到点返回什么**：`collected` 的当前快照（已完成源的并集），**未完成源的结果在返回后被丢弃**——`items` 已算完，且 `writeCache` 存的就是这份快照（aggregate-cache.ts:330-331）。
- **关键后果（此前容易误判）**：不是「先少后多」，而是 **"少的内容被缓存 90 秒"**。同一个 URL 在 90 秒内反复访问都只看到这份被截断的列表；90 秒后重新聚合才可能变多 → 表现为**跨请求的列表跳变/数量抖动**。
- **【实测】证据**：`wd=繁花` 在 **4007ms 只拿到 37 条**并被缓存；`movie&h=24` 只有 **4 条**；同一 URL 90s 内连打 4 次 items 恒为 60（**确认不会"先少后多"**）。
- **更糟的一条**：`MIN_EARLY_ITEMS=12` 表示"到点不足 12 条就继续等全部"，而单请求 `timeoutMs=9000`（:376），叠加 host-gate 排队（排队时间**不**计入 timeout 预算，host-gate.ts:48）→ **最坏 TTFB 可达 9~15s**。
- **预热同样受软死线约束**（`background:true` 不影响 `SOFT_DEADLINE`）→ **预热写下的 1800s 条目本身可能就是部分结果**，并且 `lastSuccess` 只判 `items.length > 0`（warm-discover.ts:443）→ `/api/status` 显示 9/9 成功，实际内容是残缺的。这份残缺会以 1800s 的寿命服务用户。

### M5 预热 TTL == 预热间隔 + 「让路」= 忙时预热整体失效

> **v2 修正：让路的触发概率被我高估了。** 【实测】以 8s 间隔连续打 5 分钟请求，15:29:44 那一轮预热**照常执行**（9/9，13169ms，`lastSkippedReason=None`）。
> 根因：`lastUserActivityAt` 只在 `aggregateList` 内、且 `!background` 时更新（aggregate.ts:378），而**缓存 HIT 根本不进 `aggregateList`**（`aggregateListCached` 在读缓存成功时直接 return，:307-315）。
> → **"纯 HIT 浏览"不构成用户活动**，让路只在"最近 60s 内有人触发了真正回源的 MISS"时才生效。
> **结论：降级为潜在风险（latent），不列入主因。** 但"TTL == 间隔 → 跳过一次 = 30 分钟零覆盖"这个结构性缺陷依然存在，只是需要 MISS 密集的场景才会暴露。

- **代码**：`DEFAULT_WARM_INTERVAL_SECONDS = DEFAULT_WARM_TTL_SECONDS = 1800`（warm-discover.ts:26-28）；让路检查 `Date.now() - getLastUserActivityAt() < 60000`（:427-430）。
- **零余量设计**：条目在**下一轮开始的那一刻**正好过期。而一轮预热要跑 9 分类 × 21 请求 = **189 个上游请求**（并发 2 分类），耗时数十秒。这期间旧条目已过期、新条目还没写完 → **每 30 分钟出现一个几十秒的"全冷窗口"**。
- **让路**：只要最近 60s 内有**回源的 MISS**，本轮**整轮跳过**（不是延后，是 `return`）。而条目 TTL 恰好 = 间隔，跳过一次就意味着**接下来 30 分钟预热覆盖为 0**，直到下一个 tick。**（v2：概率低，见上方修正；但在 MISS 密集的场景下仍可连续跳过。）**
- 让路判定只在**轮开始时**做一次（:427），一轮跑几十秒期间用户开始浏览不会被中止（这一条不受 v2 修正影响，仍然成立：**用户会在预热执行期间与它抢连接**，见 §M6）。

### M6 host-gate 3/主机 + 预热并发 2 → 用户请求排队

- `PER_HOST_CONCURRENCY = 3`（host-gate.ts:12）。
- 一个一级分类 MISS 对**每个源**要发 3 个叶子请求 → 正好占满该 host 的 3 个名额；若 class 也在取（冷），是 4 个 → 1 个排队。
- 预热并发 2 分类 → 同一 host 同时想要 **6 个**名额 → 被压到 3 → 预热轮次时长翻倍，且**用户请求排在预热请求之后**（FIFO）。
- 排队时间不计入 `timeoutMs`（host-gate.ts:48 注释）→ 用户侧 TTFB = 排队 + 上游耗时，可能远超 4s 软死线的心理预期。
- 这条解释了「为什么有时候明明命中率没变，某些时刻特别慢」——命中预热窗口时段的用户会额外吃 1~5s 排队。

### M7 `MAX_CACHE_ENTRIES = 200` 的 LRU 会挤掉预热条目

- aggregate-cache.ts:76 + `evict()` :240-249。
- 一个"把每个分类都点一遍"的会话：93 个分类 key + 时间档 + 翻页，很容易逼近/超过 200 条。
- 预热写入的 9 条若**没人点**（长期不被 `readCache` 命中 → 不会被移到队尾），就是最旧的一批 → **优先被淘汰**。之后用户点它 → MISS。

### M8 恢复会话串行补页

- discover.html:615-663：`savedPage`（clamp 1..6）恢复后 `more()` 递归串行 `load()`。
- 6 次串行，若每次都 MISS（`pg=2..6` 全未预热）→ **6 × 2~4s**，表现为「回到发现页要等十几秒才稳定」。这条对"回访用户"影响显著。

### 2.x 关于「TTL 语义冲突」的明确结论（原问题的关键澄清）

**用户一次 MISS 不会把预热写入的长 TTL 降级。** 代码显式防了这一手：

```ts
// aggregate-cache.ts:257-260
const prev = store.get(key);
const remaining = prev ? Math.max(0, prev.expiresAt - now) : 0;
const effectiveTtl = Math.max(ttlMs, remaining);   // ← 90 与 1700 取大
```

但存在两个**反向**失效点，让预热的"寿命"打折（注意：不是"降级"，是"没写进去"）：

1. **singleflight 先到者决定 TTL**（aggregate-cache.ts:318-345）：若某 key 恰有**用户请求在途**（leader，90s TTL），预热这一轮**跟随**该 Promise、自己**不执行 writeCache** → 该条目只活 90s，下一轮之前一直 MISS。warm-discover.ts:390-391 的注释已承认这个行为（"这一页本轮就以较短 TTL 结束"）。
2. **条目已过期后**（`readCache` 已 delete）自然回落 90s——这是正常语义，不是 bug。

**所以：TTL 冲突不是主因，覆盖才是主因。** 把 TTL 调更长、或做 stale-while-revalidate 都不能解决"点分类必 MISS"，只能减少"同一个 key 被反复回源"。

### 2.y 「90s TTL + 几分钟浏览节奏」下缓存命中率的量级估算

- **服务端**：一个 key 的寿命 = 90s（普通）/ 1800s（预热，且只在 §1.3 那 8 条上）。用户切分类的节奏是几十秒到几分钟 → 同一 key 在 90s 内被二次访问的概率不高（回退到上一个分类时有可能）。
- **量级判断**：非预热 key 的服务端命中率 ≈ **10%~30%**（主要来自"点错再点回来"、"同页内多标签"、以及 singleflight 合并的并发请求）。
- **浏览器侧会显著抬高"体感命中"**：`max-age=90` + `stale-while-revalidate=180`（http-cache.ts:51-58）→ 同一 URL 在 **270s** 内第二次访问会**立即渲染旧内容**、后台 revalidate（304，无 body）。所以"点回上一个分类"往往是"瞬间出来（旧内容）"。
- **合起来**：**第一次访问某个 (分类,页,时间档,源集合) 组合永远是 2~4s 白屏**——这正是用户抱怨的"按类别筛选卡顿"。命中率不是主要矛盾，"首次覆盖率"才是。

---

## 3. 发现页 vs TVBox 机制对照 + 结论

### 3.1 对照表

| 维度 | 发现页 | TVBox | 差异对卡顿的影响 |
|---|---|---|---|
| 接口 | `/api/discover/list?cat&pg&h&src&year` | `/api/tvbox/cms?ac=list&t&pg`（+可选 `h`） | — |
| 服务端取数 | `aggregateListCached` | `aggregateListCached`（同一函数、同一份缓存） | **完全共享** |
| 请求 key 自由度 | `cat × pg × h × src × year` = 5 维 | `t × pg`（TVBox 不传 `h/year/src`，`h` 默认 0） | **TVBox 的 key 空间小 1~2 个数量级** |
| 与预热 key 的形状匹配 | 只有「一级 + pg1 + h0 + 全源」匹配 | 同样只有这一档匹配 | 两边命中率**同构** |
| 首屏 key | `latest`（无 cat） | 多数版本首页无 `t` → `latest`；部分版本自动选中 class 第 1 项 → `movie` | TVBox **有机会**首屏就命中预热（若它选中了第一项 `movie`） |
| 二级分类入口 | 有（`subRow`，83 个 chip，discover.html:279-288） | **有**（分类栏 92 项 = 9 一级 + 83 可见叶子，`TVBOX_CLASS_LIST`） | **点二级 → 两边同样 MISS，同样 7 个上游请求** |
| 翻页 | 有「加载更多」，`pg=2..N` | 有（TVBox 列表向下翻页，`pg=2..N`） | 两边同样 MISS（`pages=1`） |
| 渲染 | DOM，`innerHTML` 逐卡片重建 60 张（:362-372） | **原生列表控件**，无 DOM 解析 | 发现页多 ~10-20ms（**不是主因**） |
| 切分类是否清空 | 是，`grid.innerHTML=''` + 无骨架屏（:344） | 原生控件通常保留列表直到新数据到达（各版本实现不一） | 发现页多一段**可见白屏** |
| 图片 | 60 张走 `/api/proxy`，**服务端无图片缓存**、实时回源，浏览器 6 连接上限（proxy-handlers.ts:218-222） | TV 端**直接拉 `vod_pic` 原始 URL**，不经本站 | **发现页独有的第二大开销**（12~24 个回源请求/次） |
| 请求防抖 | **无**；且 `state.loading` 互斥会**静默吞掉**点击（:396-398） | 原生控件有自身 loading 状态 | 发现页有「点了没反应/串内容」的 bug |
| 客户端超时 | 无（fetch 默认无限等） | **OkHttp 默认读超时 10s** | TVBox 在 M4 最坏路径（9~15s）上会**直接报错**，而不是"慢" |
| 客户端缓存 | `max-age=90` + `swr=180` + ETag 304 | OkHttp **默认不读 Cache-Control**（route 注释 :223-224） | TVBox **每次点击都打到服务端**，没有浏览器那层 90/270s 缓冲 |

### 3.2 明确结论：TVBox 有没有同类问题？

**有。根因完全相同，且是同一个函数、同一份缓存、同一批 MISS key。**

分场景给结论：

| 场景 | TVBox 是否卡 | 原因 |
|---|---|---|
| **点一级分类（9 个），pg=1，未开时间档** | ❌ 不卡（≈命中预热） | key 形状 = 预热 key；服务端 <50ms |
| **点二级分类（83 个）** | ✅ **卡，且和发现页一模一样** | 83 个叶子全未预热 → 7 个上游请求 → 1.6~4s |
| **翻页 pg≥2** | ✅ **卡** | `pages=1`，全部 MISS |
| **首屏（不传 t，`latest`）** | ✅ **卡** | `latest` 从未被预热（与发现页同因） |
| **服务端缓存过期/预热跳过（M5）** | ✅ **卡，且比发现页更明显** | OkHttp 不读 Cache-Control，没有浏览器那层 90/270s 兜底 |
| **最坏路径（M4：不足 12 条→等全部）** | ⚠️ **比发现页更糟：直接超时报错** | OkHttp 读超时 10s < 最坏 TTFB 9~15s |
| **渲染/图片阶段** | ❌ 明显更轻 | 原生列表无 DOM 重建；图片由 TV 直连上游，不占本站带宽 |

**一句话**：TVBox 不是"没有这个问题"，而是**把同一个服务端问题换了一种表现**——
发现页表现为"白屏 2~4 秒 + 海报慢慢补"，TVBox 表现为"转圈 2~4 秒，最坏情况直接报错/空列表"。
TVBox 唯一的结构性优势是 **key 维度少（无 `h`/`src`/`year`）**，所以它的 key 空间更小、预热形状匹配面相对更大（同样 9 条预热 key 占它 key 空间的比重要高得多）；但**二级分类和翻页这两条高频路径，两边一样全漏**。

> 反过来说：**修好服务端覆盖（`latest` + 叶子 + 翻页），两端的 B/E 会同时消失**——这正是"两端共用一条链路"的红利。
> **但 v2 修正**：发现页还有客户端成因 A/C/D（图片连接饥饿、连点丢请求、串行补页），**扩预热解决不了这三条**。见 §4 与 §4.1。

---

## 4. 结论汇总（给决策用，v5 已按四轮实测重排）

1. **卡顿有两个独立成因，不是一个（已用隔离实验证实），且作用域干净分离。**
   - **A（感知第一）**：图片连接池饥饿 —— 6 条 HTTP/1.1 连接被上一屏封面占满。**只影响 HIT**：屏蔽图片后 HIT 稳定 7ms；图片在飞时 **422ms（70×）**，极端 2574ms。
   - **B**：覆盖缺口 —— `latest` + 83 叶子 + 翻页全 MISS。**只影响 MISS**：屏蔽图片后 MISS 仍 **1.2~2.9s**（纯上游聚合）。
   - **两条必须分别修**（互不覆盖）。⚠️ v3 曾给"只修 B→2.5s / 只修 A→2.0s"的推算，**该拆解已作废**（跨分类相减，非配对实验；配对实测三组均值 1.80/1.96/2.12s，A 对 MISS 的贡献测不出来）。
2. **主因不是 TTL。** 实测已证明 `max(ttlMs, remaining)` 兜住了长 TTL（TTL=5s 时 age=47s 仍 HIT）。覆盖率才是问题：**9/94 = 9.6%**（有效 8 条 = 8.5%），叠加时间档 2.4%，叠加翻页（`movie` pagecount=294）**≈0.03%**。
3. **首屏 `latest` 是唯一不可能被预热的 key**，而它是最频繁的请求 —— 实测三次连打 **MISS 2652 / 3996 / 3891ms**，且**无法通过配置修好**（`resolveWarmCategories` 只认 GROUP/LEAF）。
4. **前端把"慢"放大成"坏"**：`reset()` 先清空、无骨架屏、无防抖、`loading` 互斥吞点击。实测 **MISS 窗口内连点必丢请求，且再点同一分类仍不补发（需点第三个分类才自愈）**；HIT（6ms）时几乎撞不上 —— 这是"有时卡有时不卡"的一半来源。
5. **回访串行补页 8s**（实测 1ms + 4010 + 2221 + 1675 = 8005ms），期间点击全被吞 → 体感"筛选坏了"。这条把 B 和 C 串成一个完整故障链。
6. **软死线把"慢"变成"少且被缓存"**：实测 `wd=繁花` 4007ms 只拿 37 条、`movie&h=24` 只有 4 条，且这份残缺被缓存（用户 90s / 预热 1800s）。
7. **`/api/proxy` 没有服务端图片缓存**（v3 新增）：字节数与上游完全一致（纯透传、代理不慢），但同一 URL 间隔 30s 再打仍是 1.99s→2.46s、无 `Age`/`X-Cache` → **每个浏览器未命中的封面都要现打上游**，把 A 的连接占用时间拉长到 0.5~2.5s/张。**这是缓解 A 最直接的一刀。**
8. **渲染不是瓶颈**（实测 60 卡 ≤8ms），**滚动位置不清零**（实测 scrollY 2438 不变），**grid 空白窗口 ≈ 那一个请求的耗时（差值 ≤5ms）**。
9. **预热"让路"概率低于我原先判断**（实测 8s 间隔连打 5 分钟仍照常执行 9/9）→ 降为潜在风险；但"TTL == 间隔"的结构性缺陷仍在。
10. **A 只在"首次访问某分类"触发**（回访时 23/24 张图走磁盘缓存）；但无痕/清缓存/换设备、30 天 max-age 到期、**采集站换 `vod_pic` URL** 三种情况会退化成"首次"。
11. **TVBox 同因同果**，差异只在表现层：**没有 A**（原生列表、图片由 TV 直连上游不占本站连接）→ **TVBox 反而比发现页轻**；但无客户端缓存 + OkHttp 10s 超时 → 最坏路径**直接报错**而不是"慢"。
12. **P0-1 的每个参数都已数据驱动（v5）**：白名单 `{jpg,jpeg,png,webp,avif,gif}` 覆盖 **99.8%**（webp 占 24.2% 必须加）；单条上限 **512KB~1MB**（实测均值 30.4KB）；TTL 取 **`min(上游 max-age, 24h)`**（上游 5/6 已声明 `max-age≥7d` + `immutable` → **不需要条件回源**，唯一例外是无缓存头的 gstatic）；**不需要分桶/调配额**（图片工作集仅占 3.3%，且淘汰是 mtime-LRU，正在播的分片不会被挤）。

> **对 TVBox 结论的 v2 修正**：M0（图片连接饥饿）是**发现页独有**的。所以"两端同样卡"要精确表述为：
> **服务端成因（B/E）两端相同；客户端成因（A/C/D）仅发现页有。**
> 因此**修 B 两端同时受益；修 A/C/D 只改善发现页**。这也意味着：如果用户的抱怨来自浏览器，扩预热**不足以**解决。

### 4.1 修复方向（v3 按实测重排，仅供参考，不含实现）

| 优先级 | 方向 | 解决哪条 | 两端受益 | 依据 |
|---|---|---|---|---|
| **P0** | **让 `/api/proxy` 复用 `segment-cache` 缓存图片**：白名单加 `{jpg,jpeg,png,webp,avif,gif}`（覆盖 99.8%）+ 图片单独单条上限 512KB~1MB + TTL 取 `min(上游 max-age, 24h)`、无缓存头源 6h/不缓存；**不做条件回源** | **A（收益最大且不动前端）** | 仅发现页 | §0.6：现行正则对 **542 张真实封面命中率 0%**；`segment-cache.ts` 已有磁盘/5GB LRU/72h TTL/singleflight/签名剥离，只是 `SEGMENT_EXT`（:47-53）把图片挡住了；上游 5/6 已声明 `max-age≥7d` + `immutable` |
| **P0** | **三个附带改动**：① 图片单条上限 512KB~1MB；② 预取分片写入时 mtime 置未来值（防被图片挤）；③ cache meta 加 `kind: 'segment'\|'image'` 并按 kind 分桶统计 | A 的健壮性 + 可观测性 | 仅发现页 | §0.6 三个真问题；图片工作集仅占配额 3.3%，**不需要分桶/调配额** |
| **P0** | **把 `latest` 纳入预热**（让 `resolveWarmCategories` 接受"无分类"语义） | **B** | ✅ 两端 | 首屏 3 次 MISS 2652/3996/3891ms |
| **P0** | **线上确认是否 HTTP/1.1**（§5.10）。本机已确认是 1.1；若线上挂了开 h2 的反代，A 会自然缓解 → 决定 P0 第一条是否必做 | 前提校验 | — | 实测本机三个 URL 全 1.1 |
| P1 | **修 `loading` 互斥**：改请求代次（generation token），丢弃过期**响应**而不是丢弃**请求** | C | 仅发现页 | MISS 窗口内点击必丢、且不自愈 |
| P1 | **预热 key 形状对齐真实请求**：补 `pg`、`h`，或做"访问即续期"的反馈式预热，而非固定 9 条 | B | ✅ 两端 | 覆盖率 9.6% → 叠加翻页 0.03% |
| P1 | **回访补页改并行**（`Promise.all` 或只恢复第 1 页） | D | 仅发现页 | 实测总墙钟 8005ms |
| P2 | **切分类保留旧内容/骨架屏 + `scrollTo(0)`** | 观感（A 的辅助缓解） | 仅发现页 | 空白窗口 ≈ 请求耗时；滚动位置不清零 |
| P2 | 软死线部分结果**不写长 TTL**（标 `partial` 短 TTL + 后台补齐） | E | ✅ 两端 | 37 条 / 4 条被缓存 |
| P2 | 首屏只加载视口内 N 张（IntersectionObserver 分片补图） | A 的辅助 | 仅发现页 | 6 连接被 60 张瓜分 |
| P3 | 预热 `lastSuccess` 加"条数下限"，避免 `/api/status` 虚报 9/9 | 可观测性 | — | 只判 `items.length>0` |

**明确排除的两条**（避免白费力气）：
- ❌ **"优化 `/api/proxy` 代理代码"** —— 实测字节数与上游完全一致、TTFB ≈ 上游耗时，**它已经是最薄的一层**；要动就加缓存，不是优化转发。
- ❌ **"优化前端渲染"** —— 60 卡 ≤8ms，完全不是瓶颈。

**两条 P0 的先后判断**：A 与 B 独立（屏蔽图片后 MISS 仍 1.2~2.9s），所以**两条都要做**；但从 ROI 看，
**服务端图片缓存**（不改前端、不碰分类体系、风险最低、复用现成子系统）应当先做。

---

## 5. 可验证排查点清单

> 目标：用最少的手工操作，证明「命中率不是问题、覆盖才是问题」以及「两端同因」。
> 前置：确保有一个可用实例（dev 或 prod），并记录当前源数量（下面用 7 源举例）。

### 5.0 ⚠️ 测量陷阱（先读，否则测出来的数全是假的）

**`nocache=1` 只绕服务端缓存，不绕浏览器缓存。**

实测踩坑记录：用 `?nocache=1` 测「浏览器侧耗时」，第一版跑出 `idle`/`busy` 全是 **2~3ms 却标着 `X-Cache: MISS`** ——
因为同一 URL 在 90 秒内的浏览器本地副本直接命中了，而 `X-Cache: MISS` 是那份缓存副本里**带回来的旧响应头**。

→ **测浏览器侧耗时，必须同时做两件事**：
1. URL 追加**随机参数**（如 `&_r=Date.now()`），让浏览器视为新 URL；
2. `fetch(..., { cache: 'no-store' })` 或 DevTools 勾 **Disable cache**。

→ **curl 不受此影响**（无浏览器缓存），所以 §5.1~5.7 的命令可以直接用。
→ **凡是"点击 → 记录耗时"类测试（§5.8、§M0 的隔离实验），必须按上面两条做**，否则会把"浏览器缓存命中"误读成"服务端 MISS 很快"。

> 同理：`X-Cache` 头在浏览器缓存命中时**不会刷新**，看到的是上一次响应的头。**判断服务端状态请以 curl 为准，不要看 DevTools 里的响应头。**


### 5.1 证明首屏 `latest` 永远 MISS

```bash
# 连续三次，间隔 > 100s（跨过 90s TTL）
curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?pg=1' | grep -i 'x-cache\|cache-control\|etag'
```
- **预期**：每次都 `X-Cache: MISS`，`Cache-Control: public, max-age=90, stale-while-revalidate=180`，无 `X-Cache-Age`。
- **说明**：首屏 key 从未被预热（`latest` 无法进预热白名单）。
- **对照**：把预热跑完（`DISCOVER_WARM_DELAY=0` 重启，或等首轮）后再打
  `curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?cat=movie&pg=1'` → 预期 `X-Cache: HIT` + `X-Cache-Age: <秒>`。
  **两个 URL 只差一个 `cat` 参数，命中状态相反 → 直接证明覆盖盲区。**

### 5.2 证明二级分类全 MISS

```bash
for c in movie movie_action tv_cn short_general anime_jp; do
  echo "== $c"; curl -sD- -o /dev/null "http://localhost:8080/api/discover/list?cat=$c&pg=1" \
    | grep -i '^x-cache' ; sleep 0.2
done
```
- **预期**：`movie` → `HIT`（预热过）；其余 4 个叶子 → `MISS`。
- **说明**：预热白名单只有 9 个一级 id（warm-discover.ts:128）。

### 5.3 证明翻页 / 时间档 / 源子集 MISS

```bash
curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?cat=movie&pg=2'        | grep -i '^x-cache'  # 预期 MISS（pages=1）
curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?cat=movie&pg=1&h=24'   | grep -i '^x-cache'  # 预期 MISS（h 不进预热）
curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?cat=movie&pg=1&src=env_0' | grep -i '^x-cache' # 预期 MISS（srcsHash 变）
curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?cat=bl&pg=1&year=y2025' | grep -i '^x-cache'  # 预期 MISS，但耗时≈ms
```
- **说明**：key 是 5 维（cat/pg/h/year/srcsHash），预热只固定了其中 3 维的一个取值。
- **额外观察**：`bl&year=y2025` 的 MISS **耗时应 <100ms**（走静态目录，aggregate.ts:386-403）→ 证明"MISS ≠ 慢"，慢的是"需要打 7~21 个上游的 MISS"。

### 5.4 证明「TTL 不会被用户 MISS 降级」

```bash
# 1) 等预热写完（看 X-Cache-Age 很小、且 HIT）
curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?cat=movie&pg=1' | grep -i 'x-cache'
# 2) 用户 nocache 强刷一次（等价于一次 MISS 回写）
curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?cat=movie&pg=1&nocache=1' | grep -i 'x-cache'
# 3) 等 120s 后再看
sleep 120; curl -sD- -o /dev/null 'http://localhost:8080/api/discover/list?cat=movie&pg=1' | grep -i 'x-cache'
```
- **预期**：第 3 步仍是 `HIT`（`X-Cache-Age ≈ 120`），**不是** MISS。
- **说明**：`writeCache` 取 `max(ttlMs, remaining)`（aggregate-cache.ts:259）→ 长 TTL 不被降级。**这条用于排除"TTL 冲突"假设**。

### 5.5 证明预热会「整轮跳过」导致 30 分钟零覆盖

```bash
curl -s 'http://localhost:8080/api/status' | jq '.discoverWarm | {enabled,pages,ttlSeconds,intervalSeconds,lastRunAt,lastSkippedReason,lastSuccess,lastTotal,nextRunAt}'
```
- **预期**：`lastSkippedReason` 出现 `"user-active"` 时，`lastSuccess=0`，而 `ttlSeconds == intervalSeconds == 1800`。
- **说明**：跳过一轮 = 条目在 1800s 后过期且没人补 → 忙时预热等于关闭（M5）。
- **同时看** `lastSuccess/lastTotal`：若等于 9/9 但用户仍看到"内容偏少"，说明预热写的是**部分结果**（M4），不是没跑。

### 5.6 证明请求放大与软死线（看服务端耗时）

```bash
# 冷 MISS 的 TTFB
curl -s -o /dev/null -w 'ttfb=%{time_starttransfer}s total=%{time_total}s\n' \
  'http://localhost:8080/api/discover/list?cat=movie&pg=3&nocache=1'
```
- **预期**：`ttfb ≈ 1.6~4.0s`（软死线到点）；偶发 9~15s（不足 12 条 → 等全部）。
- **对照**：`cat=bl&year=y2025&nocache=1` → `ttfb < 0.1s`（0 上游请求）。
- **说明**：慢的根因是"每个 MISS 都要打 7~21 个上游"，不是本站计算。

### 5.7 证明 TVBox 同因

```bash
# TVBox 点二级分类（= 发现页同一个 key）
curl -sD- -o /dev/null 'http://localhost:8080/api/tvbox/cms?ac=list&t=movie_action&pg=1' | grep -i '^x-cache\|cache-control'
# TVBox 点一级（应 HIT）
curl -sD- -o /dev/null 'http://localhost:8080/api/tvbox/cms?ac=list&t=movie&pg=1'        | grep -i '^x-cache'
# TVBox 首屏（不传 t）
curl -sD- -o /dev/null 'http://localhost:8080/api/tvbox/cms?ac=list&pg=1'               | grep -i '^x-cache'
```
- **预期**：`t=movie` → `HIT`；`t=movie_action` → `MISS`；不传 `t` → `MISS`。
- **说明**：与 §5.2/§5.1 完全同构 → **TVBox 与发现页共享同一份缓存、同一个盲区**。
- **额外**：TVBox 响应头是 `private` + `Vary: Cookie`（配了口令时，http-cache.ts:45-48 / tvbox route :242），OkHttp 默认不读 `Cache-Control` → 电视端**没有**浏览器那层 90/270s 缓冲。

### 5.8 前端现象复现（浏览器）

> **v2 修正（重要）**：验证 C（连点丢请求）**必须在 MISS 场景下做**。
> 实测：HIT（5ms）时 300ms 间隔两次点击**都正常发出**；MISS（3490ms）时 300ms 后的点击**必被吞**。
> 触发窗口 = **首个请求的实际耗时**，不是固定时长。在 HIT 环境里验这个 bug 会得出"不存在"的错误结论。

1. 打开 `/discover.html`，DevTools → Network，确认**浏览器缓存开启**（不要勾 Disable cache）。
2. 依次点「电影」→「动作片」→「电视剧」，每次记录：`x-cache` 头 + 客户端耗时 + **grid 是否瞬白**。
   - 预期：`movie` 可能 HIT 但**客户端仍要 0.5~2.6s**（§M0 连接饥饿）；`movie_action` 空白 2~4s。
3. **验 C（连点丢请求）**：先点一个**必然 MISS** 的二级分类（如「记录片」，实测 3490ms），**300ms 后**点「电影」：
   - 预期：Network 里**没有** `cat=movie` 的请求；chip 高亮变成「电影·全部」，但 grid 里是**记录片的内容**；
   - **再点一次「电影」仍然 0 请求**（`selectCat` 因 `state.cat` 已是 movie 早退）→ **必须点第三个分类才自愈**。
4. **验 A（连接饥饿）**：DevTools Network 按 waterfall 排序，观察 `/api/discover/list` 的 **Queueing/Stalled** 时间；与 `/api/proxy` 的图片请求对比时间轴。
   - 预期：列表请求排在多个 proxy 图片请求之后 → Stalled 数百 ms~1s+。
   - **决定性对照**：把网络限速关掉、等图片全部加载完（Network 空闲）后再点同一分类 → 耗时骤降到 ~5ms。
5. **验 D（回访 8s）**：翻到第 4 页后刷新页面 → 预期 pg1 HIT 1ms → pg2/pg3/pg4 各 1.7~4.0s 串行，总墙钟 ≈8s；期间点击任何 chip 都被吞（与 3 同因）。
6. 观察 Performance 面板：60 卡渲染 **≤8ms**（实测逐条 innerHTML 2.4ms + 布局 5.3ms）→ **渲染不是瓶颈，不要往这里优化**。
7. 顺带确认滚动行为：滚到中部再切分类，**滚动位置不清零**（实测 `scrollY` 2438 保持不变，全文件无 `scrollTo(0)`）。

### 5.9 一个"反证"检查（确认不是别的因素）

```bash
curl -s 'http://localhost:8080/api/status' | jq '.serverCache'
```
- 若分片缓存/磁盘压力正常，且 §5.6 的 `ttfb` 与 §5.2 的 MISS 一一对应 → **可以排除"本站计算慢 / 磁盘慢"，把根因锁定在"上游扇出 + 预热覆盖不足"**。

### 5.10 确认是 HTTP/1.1 还是 HTTP/2（**本机已确认，线上待验**）

M0（图片连接饥饿）的成立**完全依赖 HTTP/1.1 的 6 连接上限**。若前面有 nginx/Caddy 开了 HTTP/2，多路复用会让 6 连接限制消失，M0 大幅缓解。

```bash
# 本机（已跑过，结果见下）
curl -s -o /dev/null -w '%{http_version}\n' 'http://localhost:8080/api/discover/list?pg=1'
curl -s -o /dev/null -w '%{http_version}\n' 'http://localhost:8080/discover.html'
curl -s -o /dev/null -w '%{http_version}\n' 'http://localhost:8080/api/proxy?url=<任一封面>'

# 线上必须单独跑一次（拓扑不同，结论可能相反）
curl -s -o /dev/null -w '%{http_version}\n' 'https://你的域名/api/discover/list?pg=1'
```
- **【实测·本机】** 三个 URL 全部 `http_version=1.1`（`next start` 直出、无 `Server` 头）→ **M0 在本机成立**。
- **【待办】线上**：若前面挂了开 h2 的反代 → M0 大幅缓解，问题回到 B；若仍是 1.1 → P0 的"服务端图片缓存"必做。
- **注意**：**不要用本机结论推断线上**。本机是 `next start`，线上可能是 Nginx/Caddy/Docker/云托管，协议与拓扑都不同。

---

## 6. 附：关键代码位置索引

| 事实 | 文件:行 |
|---|---|
| 预热默认 pages=1 / ttl=1800 / interval=1800 / concurrency=2 | `src/lib/warm-discover.ts:26-46` |
| 预热分类 = 仅 9 个一级（`latest` 会被校验拒绝） | `src/lib/warm-discover.ts:127-144` |
| 预热调用不带 h / year / src | `src/lib/warm-discover.ts:436-440` |
| 让路 60s → 整轮 return | `src/lib/warm-discover.ts:427-430` |
| 预热 success 只判 items>0（部分结果也算成功） | `src/lib/warm-discover.ts:443-447` |
| 默认 TTL 90s / 上限 3600s | `src/lib/aggregate-cache.ts:70-73` |
| key 5 维模板 | `src/lib/aggregate-cache.ts:194-209` |
| `writeCache` 不降级长 TTL | `src/lib/aggregate-cache.ts:252-261` |
| singleflight 先到者定 TTL | `src/lib/aggregate-cache.ts:318-345` |
| `MAX_CACHE_ENTRIES=200` + LRU | `src/lib/aggregate-cache.ts:76, 240-249` |
| 软死线 4000ms / MIN_EARLY_ITEMS=12 | `src/lib/aggregate.ts:324-331, 451-465` |
| 一级分类按 page 轮转 3 叶子 | `src/lib/aggregate.ts:162-200` |
| class 缓存 15 分钟 | `src/lib/aggregate.ts:65` |
| 每 host 3 并发、排队不计超时 | `src/lib/host-gate.ts:12, 48` |
| 发现页路由：PAGE_SIZE 60、h 白名单、src 子集 | `src/app/api/discover/list/route.ts:26-34, 52-82` |
| TVBox 路由：只传 wd/pg/t/h，不传 year/src | `src/app/api/tvbox/cms/route.ts:199-208` |
| 前端 reset 清空 / loading 互斥 / 无防抖 | `public/discover.html:333-345, 396-398` |
| 前端图片走 /api/proxy + lazy | `public/discover.html:187, 348-360` |
| 恢复会话串行补页（≤6 次） | `public/discover.html:615-663` |
| 图片代理无服务端缓存、30 天浏览器缓存 | `src/lib/proxy-handlers.ts:218-222` |
| 浏览器 max-age / swr / ETag | `src/lib/http-cache.ts:50-58, 111-131` |
