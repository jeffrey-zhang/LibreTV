# 发现页与 TVBox 共用同一套分类体系 · 系统设计

> 版本：v2（设计稿，不含实现代码）
> v2 变更：① 耽美提升为**第 9 个一级分类** `bl`（目录型，排在「其他」之前）；② 新增**第 6 章：源配置持久化与浏览器管理**（浏览器增删源 → 落盘服务端 → 所有端统一读取）；③ 任务列表按新增需求重排为 5 个任务（T01 / T02 可并行）。
> 目标：**一份分类定义 + 一份源配置 + 一条取数链路**，发现页（`public/discover.html`）与 TVBox 聚合接口（`/api/tvbox/cms`）展示内容与逻辑完全一致。
> 现状基线：`discover.html` 内联 14 个扁平分类 + 7 个硬编码源；`aggregate.ts` 内联 35 个 TVBox 分类 + 35 条正则规则；源配置只来自 `DEFAULT_SOURCES` 环境变量。

---

## Part A：系统设计

### 1. 实现方案（Implementation Approach）

#### 1.1 核心难点

| # | 难点 | 说明 |
|---|------|------|
| D1 | **静态 HTML 无法 import TS** | `discover.html` 放在 `public/`，不经打包器，拿不到 `src/lib/*.ts` |
| D2 | **两套分类语义不同** | 发现页是「14 个扁平 chip + 前端按中文名匹配」；TVBox 是「35 项 + 服务端正则规则 + 叶子展开」 |
| D3 | **父分类 `t` 常返回 0 条** | 实测「短剧」`t=31` 首页 0 条。一级分类浏览必须**展开成其下所有二级分类的 type_id 集合**再并发取数 |
| D4 | **请求量爆炸** | 9 个一级 + 82 个二级，若一级分类一次展开 20 个二级 × 7 个源 = 140 个请求，必然超时。必须**分页轮转窗口** |
| D5 | **源配置双份** | `discover.html` 硬编码 7 个源；TVBox 读 `DEFAULT_SOURCES`。用户改配置后两边不一致 |
| D6 | **耽美是「目录型」分类** | 采集站没有「耽美」class，数据来自 `public/bl-catalog.json`（`tools/refresh-bl.py` 用 38 个人工标题跨源搜索生成），内容**跨类型**（电影解说/动漫电影/现代都市/短剧/台湾剧/国产动漫都有），与「伦理片」（采集站自带分类）不重合 |
| D7 | **源要能在浏览器里增删并持久化** | 新增需求：浏览器添加的源要写回服务端并长期生效，所有端统一读服务端；`.env` 改完必须重启，不能作为可写介质 |

#### 1.2 关键技术选型（结论先行）

| 决策点 | 选择 | 理由 |
|---|---|---|
| 分类单一数据源载体 | **`src/lib/categories.ts`（TS 模块）** | 类型安全、可单测、可被 route / lib 直接 import |
| 静态页如何拿到分类定义 | **运行时 `fetch('/api/categories')`** | 见 1.3 |
| 发现页如何取内容 | **改为调用服务端 `/api/discover/list`（内部只调 `aggregateList`）** | 「内容完全一致」只有在**同一条取数链路**下才成立 |
| TVBox 分类列表 | **92 项扁平（9 一级 + 83 二级，二级名带 `一级·` 前缀）** | TVBox 分类栏是扁平列表；一级置顶保证「点一级看到该类全部内容」 |
| 匹配规则表达 | **精确中文名映射（`names: string[]`）+ 可选 `pattern` 兜底** | 82 个采集站分类名已穷举实测，精确匹配零歧义、可单测 |
| 耽美归属 | **第 9 个一级 `bl`**，目录型，排在「其他」之前 | 跨类型题材聚合，不属于任何单一采集站分类 |
| 敏感分类 | **照常纳入，不过滤**（`sensitive` 仅作 UI 标记位） | 用户明确要求保留伦理片 / 里番动漫 / 擦边短剧 |
| 源持久化介质 | **独立 JSON 文件（`data/sources.json`），env 仅作首次种子** | 见 6.1 |
| 源读取方式 | **`getSources(): Promise<SourcesView>`（异步，mtime 缓存）** | 文件 IO 必须异步；`getEnvSources()` 保留为种子解析器 |
| 新增依赖 | **无** | 全部用 `node:fs` + 现有 Route Handler |

#### 1.3 分类定义共享方案对比（D1 的解法）

**方案 A：运行时 API（推荐）**
`src/lib/categories.ts` 作为唯一数据源；`GET /api/categories` 返回分类树；`discover.html` 启动时 `fetch` 它。

**方案 B：构建时生成 `public/categories.json`**
`prebuild` 脚本从 TS 导出 JSON，`discover.html` 静态 `fetch('/categories.json')`。

**方案 C：A + B 混合（静态快照 + API 权威）**

| 评估维度 | A 运行时 API | B 构建产物 | C 混合 |
|---|---|---|---|
| 单一数据源程度 | ★★★★★ 只有 TS 一份 | ★★★☆ 仓库里多一份生成物，可能被手改/忘记重建而漂移 | ★★★ 两条通道，排查成本最高 |
| `discover.html` 改动量 | 小：一次 `fetch` + 异步初始化（页面本来就在 `fetch('/api/proxy')`） | 同 A | 比 A 多一段 fallback |
| 离线可用性 | 页面本就依赖 `/api/proxy`、`/api/sources`，服务不可用时页面已不可用，**无新增风险** | 静态文件可被 CDN 缓存，略优 | 最优 |
| 构建复杂度 | 0 | 中：要处理 `next dev`（不跑 prebuild）、`DOCKER_BUILD=1`、standalone 三处生成时机 | 高 |
| 缓存友好性 | Route Handler 可加 `Cache-Control: max-age=300`，几 KB | 静态资源天然可缓存 | 最优 |
| **运行时一致性** | **分类与源列表随服务端状态立即生效** | 改配置后必须重建镜像 → 与「两边必须一致」「浏览器加源立即生效」直接冲突 | 中（静态侧滞后） |

**推荐：方案 A。** 决定性理由是最后一行：源配置现在要支持「浏览器加源 → 立即全端生效」，任何构建期产物都会滞后。方案 B 在 `next dev` 下还会变成陈旧数据。

#### 1.4 架构模式

```
定义层  src/lib/categories.ts      纯数据 + 纯函数，零 IO
存储层  src/lib/source-store.ts    源持久化（文件读写 + 缓存 + 原子写）
聚合层  src/lib/aggregate.ts       分类解析 + 叶子展开 + 跨源合并 + 排序
        src/lib/bl-catalog.ts      目录型分类数据加载
传输层  app/api/categories|sources|discover/list|tvbox/cms|status
表现层  public/discover.html（薄客户端）/ TVBox 客户端
```
- 定义层与存储层互不依赖，可并行开发（T01 / T02 无依赖）。
- 表现层不再实现任何分类匹配逻辑，只负责渲染、翻页、源增删表单。

---

### 2. 文件清单（File List）

```
# —— 分类定义 ——
src/lib/categories.ts                     【新增】唯一分类数据源：类型 + CATEGORY_TREE(9 组/83 叶) + 派生索引 + 92 项 TVBox 列表 + 旧 id 别名
src/lib/categories.test.ts                【新增】分类树完整性单测
src/lib/types.ts                          【微改】SearchResultItem 增加 time?: string

# —— 源存储 ——
src/lib/source-store.ts                   【新增】源持久化：读写 data/sources.json、mtime 缓存、原子写、上限、只读锁
src/lib/source-store.test.ts              【新增】种子回落 / 文件优先 / 原子写 / 并发 / 坏文件 / 上限单测
src/lib/api-guard.ts                      【微改】新增 guardWrite(req)（写操作守卫，语义见 6.5）
src/app/api/sources/route.ts              【新增】GET / POST / DELETE 源管理接口
src/app/api/sources/route.test.ts         【新增】接口单测
src/app/api/status/route.ts               【微改】defaultSources 改为 await getSources()
src/lib/env-sources.ts                    【不改】降级为「env 种子解析器」，仍被 source-store 复用
.gitignore                                【微改】忽略 data/
Dockerfile                                【微改】创建 /app/data 并授权，ENV DATA_DIR=/app/data
docker-compose.yml                        【微改】挂载 ./data:/app/data

# —— 聚合层 ——
src/lib/aggregate.ts                      【改造】删除内联 35 项分类与 35 条规则；一级展开 + 分页轮转；h/year 参数；目录型分支；time 排序
src/lib/aggregate.test.ts                 【改造】按新语义重写
src/lib/cms-parser.ts                     【微改】parseSearchList 增加 vod_time → time
src/lib/cms-parser.test.ts                【微改】补 time 断言
src/lib/bl-catalog.ts                     【新增】耽美目录加载器（读 public/bl-catalog.json + 缓存 + 降级）
src/lib/bl-catalog.test.ts                【新增】加载 / 年份筛选 / 分页 / 文件缺失单测

# —— 传输层 ——
src/app/api/categories/route.ts           【新增】GET 分类树（9 组）+ 时间档 + 旧 id 别名
src/app/api/categories/route.test.ts      【新增】
src/app/api/discover/list/route.ts        【新增】GET 发现页列表（内部 aggregateList）
src/app/api/discover/list/route.test.ts   【新增】
src/app/api/tvbox/cms/route.ts            【改造】ac=class 与 list 的 class 改为统一 92 项；源改为异步读取
src/app/api/tvbox/cms/route.test.ts       【改造】35 → 92 项断言；新增一级分类取数断言

# —— 表现层与文档 ——
public/discover.html                      【改造】分类 chip 两级 + 源管理弹窗 + 取数改走 /api/discover/list
README.md                                 【改造】分类体系、源管理、DEFAULT_SOURCES 种子语义、SOURCES_LOCKED/SOURCES_MAX
deploy/libretv.env.example                【微改】新增源相关环境变量说明
public/tvbox.json                         【微改】说明文字
```

> `public/discover.html`、`public/tvbox.json`、`public/bl-catalog.json`、`src/lib/aggregate.ts` 均为本仓库定制文件（上游没有），改造不与上游冲突。

---

### 3. 数据结构与接口（Data Structures & Interfaces）

#### 3.1 分类树（`src/lib/categories.ts`）

```ts
export interface CategoryLeaf {
  id: string;            // 'movie_action'，同时作为 TVBox 的 type_id
  name: string;          // '动作片'，展示名（= 采集站分类名，便于人工核对）
  names: string[];       // 精确匹配的采集站分类名，通常只有 1 个
  pattern?: RegExp;      // 可选：未知分类名的兜底匹配（优先补 names，慎用）
  sensitive?: boolean;   // 敏感分类标记：仅 UI 提示，绝不过滤
  catalog?: string;      // 目录型分类：数据来自 public/<catalog>，不参与 class 匹配
  hidden?: boolean;      // 可选：不出现在 chip 行与 ac=class，但仍参与一级展开
  groupId: string;       // 运行时填充的一级回指
}

export interface CategoryGroup {
  id: string;            // 'movie'，同时作为 TVBox 的 type_id
  name: string;          // '电影'
  children: CategoryLeaf[];
}

export const CATEGORY_TREE: CategoryGroup[];                        // 9 组 / 83 叶子
export const LEAF_BY_ID: ReadonlyMap<string, CategoryLeaf>;
export const GROUP_BY_ID: ReadonlyMap<string, CategoryGroup>;
export const LEAF_BY_TYPE_NAME: ReadonlyMap<string, CategoryLeaf>;  // 中文名 → 叶子（精确匹配唯一入口）
export const TVBOX_CLASS_LIST: Array<{ id: string; name: string; groupId?: string }>; // 92 项
export const LEGACY_CATEGORY_ALIASES: Record<string, string>;       // 旧 discover 分类 id → 新 id
export function isGroupId(id: string): boolean;
export function isLeafId(id: string): boolean;
export function leavesOf(categoryId: string): CategoryLeaf[];        // 一级 → children；二级 → [自身]；未知 → []
export function resolveLegacyCategoryId(id: string): string;
```

**分类清单（9 组 / 83 叶子）**

| # | 一级 id / 名称 | 二级（id · 名称） | 数量 |
|---|---|---|---|
| 1 | `movie` 电影 | `movie_action` 动作片、`movie_comedy` 喜剧片、`movie_romance` 爱情片、`movie_scifi` 科幻片、`movie_horror` 恐怖片、`movie_drama` 剧情片、`movie_war` 战争片、`movie_thriller` 惊悚片、`movie_costume` 古装片、`movie_history` 历史片、`movie_mystery` 悬疑片、`movie_crime` 犯罪片、`movie_disaster` 灾难片、`movie_western` 西部片、`movie_shortfilm` 短片、`movie_family` 家庭片、`movie_general` 电影、`movie_general_alt` 电影片、`movie_ethics` 伦理片（sensitive）、`movie_trailer` 预告片 | 20 |
| 2 | `tv` 电视剧 | `tv_us` 欧美剧、`tv_cn` 国产剧、`tv_kr` 韩剧、`tv_jp` 日剧、`tv_hktw` 港台剧、`tv_th` 泰剧、`tv_tw` 台湾剧、`tv_hk` 香港剧、`tv_kr_alt` 韩国剧、`tv_jp_alt` 日本剧、`tv_th_alt` 泰国剧、`tv_overseas` 海外剧、`tv_sea` 马泰剧、`tv_macao` 港澳剧、`tv_mainland` 内地剧、`tv_mainland_alt` 大陆剧、`tv_serial` 连续剧 | 17 |
| 3 | `variety` 综艺 | `variety_cn` 大陆综艺、`variety_hktw` 港台综艺、`variety_jpkr` 日韩综艺、`variety_west` 欧美综艺、`variety_general` 综艺、`variety_general_alt` 综艺片 | 6 |
| 4 | `anime` 动漫 | `anime_cn` 国产动漫、`anime_jpkr` 日韩动漫、`anime_west` 欧美动漫、`anime_hktw` 港台动漫、`anime_overseas` 海外动漫、`anime_cn_alt` 中国动漫、`anime_jp` 日本动漫、`anime_general` 动漫、`anime_general_alt` 动漫片、`anime_tv` 动画片、`anime_movie` 动漫电影、`anime_ai` AI漫剧、`anime_hentai` 里番动漫（sensitive） | 13 |
| 5 | `short` 短剧 | `short_general` 短剧、`short_costume` 古装仙侠、`short_urban` 现代都市、`short_revenge` 反转爽剧、`short_mystery` 脑洞悬疑、`short_timetravel` 穿越年代、`short_ceo` 言情总裁、`short_rebirth` 重生民国、`short_shuang` 爽文短剧、`short_era` 年代穿越、`short_female` 女频恋爱、`short_growth` 成长逆袭、`short_edge` 擦边短剧（sensitive） | 13 |
| 6 | `doc` 纪录片 | `doc_general` 纪录片、`doc_alt` 记录片 | 2 |
| 7 | `sports` 体育（新增） | `sports_football` 足球、`sports_basketball` 篮球、`sports_nba` NBA、`sports_billiards` 台球、`sports_tennis` 网球、`sports_snooker` 斯诺克、`sports_events` 体育赛事、`sports_other` 其他赛事、`sports_general` 体育 | 9 |
| 8 | `bl` 耽美（第 9 个一级，目录型） | `bl_pick` 精选（`catalog: 'bl-catalog.json'`，`names: []`，不参与 class 匹配） | 1 |
| 9 | `other` 其他 | `other_explain` 电影解说、`other_unknown` 未分类 | 2 |
| | **合计** | 82 个采集站分类 + 1 个目录型 = **83 叶子 / 9 组** | **83** |

**数量口径（避免歧义）**
- 一级：**9**（电影/电视剧/综艺/动漫/短剧/纪录片/体育/耽美/其他），顺序固定，`bl` 在 `other` 之前。
- 叶子：**83** = 82 个采集站 class 分类 + 1 个目录型 `bl_pick`。
- TVBox 分类总数：**92** = 9 + 83（9 个一级置顶，其后紧跟各自的二级）。
- 「电影解说」归 `other`（原归电影）；「动漫电影」归 `anime`（原归电影）。

**耽美为什么独立成一级**：`bl-catalog.json` 的 66 条是 38 个人工标题跨源精确搜索的产物，`type` 字段分布为电影解说 / 动漫电影 / 现代都市 / 短剧 / 台湾剧 / 国产动漫等，**跨越全部一级分类**；挂到「电视剧」下会与「伦理片」等采集站自带分类语义冲突，也不符合内容实际分布。`bl` 组只有一个子项 `bl_pick`（展示名「精选」），TVBox 显示为「耽美」+「耽美·精选」；若嫌二级多余，把 `bl_pick` 的 `hidden` 位打开即可（见 U1）。

**`LEGACY_CATEGORY_ALIASES`（旧 discover 分类 id → 新 id）**

```ts
export const LEGACY_CATEGORY_ALIASES = {
  us: 'tv_us', cn: 'tv_cn', kr: 'tv_kr', jp: 'tv_jp', hktw: 'tv_hktw', th: 'tv_th',
  mv: 'movie', show: 'variety', anime: 'anime', doc: 'doc', short: 'short',
  scifi: 'movie_scifi', bl: 'bl',
} as const;
```

**规则表达（为什么从正则换成精确名）**

现网 35 条规则用 `{include, exclude, preferred}` 正则，是因为当时不知道各站到底有哪些分类名。现在 82 个采集站分类名已穷举归组，改成「精确名 → 叶子」的 Map 查找：
- 零歧义：`古装片` 不会命中 `古装仙侠`，`短片` 不会命中 `短剧`，`电影解说` 不会命中 `电影`——正则时代的 `exclude` 补丁全部消失；
- 可测：`LEAF_BY_TYPE_NAME` 的每个 key 都是可断言的常量；
- 可维护：新增分类只改 `CATEGORY_TREE` 一处。

保留 `pattern?: RegExp` 作为**未知分类名的兜底**（仅当精确名未命中时按树序尝试）。

#### 3.2 聚合层（`src/lib/aggregate.ts`）

```ts
export interface AggregatedItem {
  title: string; pic?: string; remarks?: string; year?: string; area?: string;
  typeName?: string; actor?: string; director?: string;
  time?: string;                                   // 新增：vod_time，用于排序
  refs: Array<{ sourceKey: string; vodId: string }>;
}

export const AGGREGATED_CATEGORIES = TVBOX_CLASS_LIST;   // 92 项
export const TVBOX_CATEGORIES = TVBOX_CLASS_LIST;        // 兼容别名
export const MAX_CATEGORY_LEAVES = 3;

export function resolveCategoryTypeIds(
  classes: SourceClass[], categoryId: string,
  opts?: { max?: number; page?: number }
): string[];

export async function aggregateList(
  sources: SourceConfig[],
  options: {
    wd?: string; page?: number; categoryId?: string;
    h?: number;        // 新增：最近 N 小时（透传 &h=）
    year?: string;     // 新增：目录型分类年份筛选
    timeoutMs?: number;
  }
): Promise<{ items: AggregatedItem[]; page: number; pageCount: number }>;
```

**`resolveCategoryTypeIds` 新语义**

```
输入：某站 class 列表、分类 id（一级/二级）、{max=3, page=1}

1) 目录型叶子（有 catalog）→ []
2) 二级叶子：该叶子 names/pattern 命中的 type_id（去重，最多 max 个）
3) 一级：leaves = group.children（树序），逐叶子精确匹配收集 type_id
        ids.length <= max → 全返回
        否则轮转窗口：start = ((page-1) * max) % ids.length，取 max 个（不足 wrap）
4) 未知 id → []
```

**为什么一级分类要轮转窗口（D4）**：一级 `movie` 有 20 个二级，一次全展开 = 20 × 7 源 = 140 请求必超时；取窗口 3 → 7 源 × 3 = 21 个并发列表请求（现状 14），量级可控；`page` 参与取模，翻页换一批叶子，持续翻页即可覆盖全部二级；TVBox 与发现页传同一个 `pg`，因此**同一页两边内容一致**。

**排序**：合并后按 `time`（`vod_time`）倒序，缺 `time` 的置后并保持稳定顺序。

**目录型分类分支**：`categoryId` 命中带 `catalog` 的叶子 → `loadCatalog(file)`（读 `public/<file>`，5 分钟缓存，失败降级 `[]` 并 warn）→ 年份筛选 → time 倒序 → 每页 60 分页 → `refs = [{ sourceKey: row.srcKey, vodId: row.vodId }]`。

**源的来源**：`aggregateList` 只接收 `sources` 参数，不自己读配置；调用方（route）用 `await getSources()` 拿源。这样聚合层与存储层解耦，也便于单测注入。

#### 3.3 传输层

**`GET /api/categories`（新增，公开只读）**

```jsonc
{
  "version": 3,
  "groups": [
    { "id": "movie", "name": "电影",
      "children": [
        { "id": "movie_action", "name": "动作片", "sensitive": false, "catalog": null },
        { "id": "movie_ethics", "name": "伦理片", "sensitive": true,  "catalog": null }
      ] },
    { "id": "bl", "name": "耽美",
      "children": [{ "id": "bl_pick", "name": "精选", "sensitive": false, "catalog": "bl-catalog.json" }] }
  ],
  "times":        [{ "id": "all", "name": "全部", "h": 0 }, { "id": "day", "name": "今日更新", "h": 24 }],
  "catalogTimes": [{ "id": "all", "name": "全部" }, { "id": "y2025", "name": "2025" }],
  "legacyAliases": { "mv": "movie", "us": "tv_us", "bl": "bl" }
}
```
- 响应头：`Cache-Control: public, max-age=300, stale-while-revalidate=3600`；
- **不含 sources**（源列表统一由 `/api/sources` 提供，避免两种响应结构）；
- **不加 `guardRequest`**（与 `/api/proxy` 一致）：只读、无用户数据，配置了 `PASSWORD` 时发现页仍需可用。

**`GET /api/discover/list`（新增，发现页专用）**

参数：`cat`（一级/二级/缺省=最新）、`pg`、`h`（0/24/168/720）、`src`（逗号分隔源 key，缺省=全部）、`year`（仅目录型）

```jsonc
{
  "items": [{
    "vodId": "12345", "name": "影片名", "pic": "https://...", "remarks": "更新至20集",
    "year": "2025", "score": "", "time": "2026-03-09 16:07:09",
    "srcKey": "env_0", "srcName": "非凡", "srcUrl": "https://...", "nsrc": 3
  }],
  "page": 1, "pageCount": 20, "total": 60
}
```
- 实现：`const { sources } = await getSources()` → 按 `src` 过滤 → `aggregateList(...)` → `refs[0]` 填 `srcKey/srcUrl/vodId`，`nsrc = refs.length`；
- 不加 `guardRequest`；上游 SSRF 校验沿用 `aggregateList` 内已有逻辑；
- **不新增任何分类匹配代码**。

**`GET /api/tvbox/cms`（改造）**

| 分支 | 现状 | 改造后 |
|---|---|---|
| `ac=class` | 35 项 | **92 项**（9 一级在前，其后紧跟各自二级，二级名 `电影·动作片`） |
| `t=<一级 id>` | 3 个 preferred 叶子 | 展开该一级下所有叶子，按 `pg` 轮转取 3 个 |
| `t=<二级 id>` | 正则规则 | 精确名匹配 |
| `t=bl` / `t=bl_pick` | 不支持 | 读 `bl-catalog.json` 分页返回，`vod_id` 可正常播放 |
| `wd=` 搜索 | 不变 | 不变（含 `ac=detail&wd=` 的 TVBox 真实形态） |
| `ac=detail&ids=` | 不变 | 不变 |
| 无 `t` / 无 `wd` | 各站最新 | 不变（新增可选 `h` 透传） |
| 源 | `getEnvSources()` | `const { sources } = await getSources()` |

---

### 4. 程序调用流程（Program Call Flow）

#### 4.1 发现页首屏 + 分类浏览

```mermaid
sequenceDiagram
    autonumber
    participant B as discover.html
    participant CA as GET /api/categories
    participant SR as GET /api/sources
    participant DL as GET /api/discover/list
    participant AG as aggregate.ts
    participant SS as source-store.ts
    participant CMS as 采集站 ×N

    B->>CA: fetch('/api/categories')
    CA->>CA: CATEGORY_TREE(9 组) + TIMES + CATALOG_TIMES + LEGACY_ALIASES
    CA-->>B: { groups, times, catalogTimes, legacyAliases }
    B->>SR: fetch('/api/sources')
    SR->>SS: getSources()
    SS->>SS: 读 data/sources.json（缺失/损坏 → 回落 DEFAULT_SOURCES 种子）
    SS-->>SR: { sources, origin, writable, limit }
    SR-->>B: { sources, origin:'file'|'env', writable, limit:20 }
    B->>B: 渲染一级 chip(9) + 片源 chip + 「＋管理源」入口
    B->>B: 迁移 sessionStorage 旧分类 id（mv→movie, bl→bl）

    B->>DL: /api/discover/list?cat=movie&pg=1&h=0&src=env_0,env_1
    DL->>SS: getSources()
    DL->>AG: aggregateList(sources, {categoryId:'movie', page:1, h:0})
    AG->>AG: leavesOf('movie') → 20 个二级；每站精确名解析 → 轮转取 3 个
    AG->>CMS: ?ac=list（class 缓存 15min）
    AG->>CMS: ?ac=videolist&t=<type_id>&pg=1&h=0（每站 3 个并发）
    AG->>AG: 同名合并 + 按 vod_time 倒序
    AG-->>DL: { items, page, pageCount }
    DL->>DL: refs[0] → srcKey/srcUrl/vodId；nsrc = refs.length
    DL-->>B: { items, page, pageCount }
    B->>B: 渲染卡片（“等 N 个源”），点击 → /watch?...
```

#### 4.2 浏览器增删源（第 6 章）

```mermaid
sequenceDiagram
    autonumber
    participant B as discover.html（源管理弹窗）
    participant API as /api/sources
    participant G as api-guard.guardWrite
    participant SS as source-store.ts
    participant FS as data/sources.json

    B->>API: POST /api/sources {name, url}
    API->>G: guardWrite(req)
    Note over G: DISABLE_AUTH=1 或未配置密码 → 放行<br/>配置了 PASSWORD → 无会话返回 401
    G-->>API: ok
    API->>API: 校验 name/url/去重/上限(20)
    API->>SS: addSource({name,url})
    SS->>SS: 串行化（内存 promise 链）
    SS->>SS: 当前无文件 → 先把 env 种子整体落盘，再追加
    SS->>FS: 写 sources.json.tmp → rename（原子）→ 保留 sources.json.bak
    SS->>SS: 失效 mtime 缓存
    SS-->>API: StoredSource{ key:'web_xxx', addedBy:'web' }
    API-->>B: 201 { source }
    B->>B: 重新 GET /api/sources → 重渲染片源行

    B->>API: DELETE /api/sources?key=env_3
    API->>G: guardWrite(req)
    API->>SS: removeSource('env_3')
    SS->>FS: 原子写回
    API-->>B: 200 { ok:true }
    B->>B: 若删的是当前勾选源 → 取消勾选并重新加载列表

    Note over B,FS: 下一次任意端请求（发现页 / TVBox / 搜索）都读到新源，无需重启
```

#### 4.3 TVBox 分类栏 + 一级分类浏览

```mermaid
sequenceDiagram
    autonumber
    participant TV as TVBox
    participant RT as GET /api/tvbox/cms
    participant SS as source-store.ts
    participant CT as categories.ts
    participant AG as aggregate.ts
    participant CMS as 采集站 ×N

    TV->>RT: ?ac=class
    RT->>CT: TVBOX_CLASS_LIST（92 项：9 一级 + 83 二级）
    RT-->>TV: { class:[{type_id:'movie',type_name:'电影'},{type_id:'movie_action',type_name:'电影·动作片'},...,{type_id:'bl',type_name:'耽美'}] }

    TV->>RT: ?ac=videolist&t=movie&pg=1
    RT->>SS: getSources()
    RT->>AG: aggregateList(sources,{categoryId:'movie',page:1})
    AG->>CT: leavesOf('movie') → 20 叶子
    AG->>CMS: ?ac=list（class 缓存）
    AG->>CMS: ?ac=videolist&t=<type_id>&pg=1（每站 3 叶子）
    AG-->>RT: { items, page, pageCount }
    RT-->>TV: { list:[{vod_id:'env_0-123~env_3-456', ...}], pagecount }

    TV->>RT: ?ac=detail&ids=env_0-123~env_3-456
    RT->>CMS: ?ac=videolist&ids=123 / ids=456
    RT-->>TV: { vod_play_from:'非凡$$$360', vod_play_url:'第1集$...' }
```

#### 4.4 目录型分类（耽美）

```mermaid
sequenceDiagram
    autonumber
    participant C as 客户端（发现页 / TVBox）
    participant API as /api/discover/list 或 /api/tvbox/cms
    participant BL as bl-catalog.ts
    participant FS as public/bl-catalog.json

    C->>API: ?cat=bl（或 ?t=bl）&pg=1
    API->>BL: loadCatalog('bl-catalog.json')
    alt 缓存命中（5 分钟）
        BL-->>API: rows
    else 缓存未命中
        BL->>FS: readFile(process.cwd()/public/bl-catalog.json)
        FS-->>BL: JSON（失败 → [] + warn，不抛错）
    end
    API->>API: 年份筛选 + time 倒序 + 分页 60/页
    API-->>C: 列表（vod_id = srcKey-vodId，可正常播放）
```

---

### 5. 不确定点与假设（Anything UNCLEAR）

| # | 不确定点 | 本设计的处理（假设） |
|---|---|---|
| U1 | 耽美一级分类下是否需要一个「精选」二级 | 保留 `bl_pick`（展示名「精选」），TVBox 显示「耽美·精选」；若嫌多余，给 `CategoryLeaf` 加 `hidden?: boolean` 并在 `TVBOX_CLASS_LIST` 过滤即可（取数不受影响） |
| U2 | 发现页原 `scifi`（科幻）独立 chip | **取消独立 chip**，并入 `电影·科幻片`（`movie_scifi`）。原 chip 的 `科幻电影/科幻剧/科幻` 在 7 站 class 中不存在，无内容损失 |
| U3 | 一级分类单页只覆盖 3 个二级 | 采用「按页轮转」，翻页覆盖全部二级；单页仍能凑满 60 条。若要单页全量覆盖需服务端循环多页（请求量 ×N），不建议 |
| U4 | 92 项进 TVBox 分类栏是否过长 | 保留全量 + `一级·` 前缀 + 9 个一级置顶；预留 `TVBOX_CLASS_LEAVES=0` 只返回 9 个一级 |
| U5 | 采集站未来新增分类名（不在 82 个清单内） | 精确名未命中时用 `leaf.pattern` 兜底；仍不命中则该内容不进入任何分类（可在「全部」最新流看到）。维护方式是往 `names` 补名字 |
| U6 | 发现页是否支持浏览器本地自定义源（localStorage） | **不支持**。源只有服务端一份（`data/sources.json` + env 种子），这是「两边完全一致」的前提；浏览器加源通过 `/api/sources` 写服务端 |
| U7 | `PASSWORD` 开启时发现页能否用 | 读接口（`/api/categories`、`/api/sources` GET、`/api/discover/list`）不加守卫；写接口按 6.5 的 `guardWrite` 语义 |
| U8 | 一级分类 `t` 的 `pagecount` 语义 | 取窗口内各站 `pagecount` 最大值（沿用现有逻辑）；轮转窗口下它只代表当前窗口，不影响可用性 |
| U9 | 「父子同名」二级（`电影·电影`、`综艺·综艺`、`体育·体育`）观感 | 本期保留（部分站这些是唯一有内容的分类）；需要隐藏时用 `hidden` 位 |
| U10 | 源管理是否需要「编辑 / 排序」 | 本期只做**增 / 删 / 列表**；编辑=删了重加；排序留到 P2（`PUT /api/sources` 整体替换已预留） |
| U11 | 多实例部署下的文件并发 | 假设单 Next 进程（现有部署形态）。多副本共享同一卷时原子 rename 仍不会写坏文件，但「读-改-写」可能丢更新，文档标注 |
| U12 | 内网采集站（LAN 自建 CMS） | 添加时**不做严格 SSRF 拦截**（会误杀），只做协议/格式校验并给出 warning；实际取数需 `SOURCES_ALLOW_PRIVATE=1` 放行（见 6.8） |

---

### 6. 源配置持久化与浏览器管理（新增需求）

> 需求原话：「修改，通过浏览器添加，添加到服务器，然后统一从服务配置读」。
> 目标：**源只有服务端一份**，浏览器可增删，所有端（发现页 / TVBox / 搜索）立即生效，且不破坏「两边完全一致」。

#### 6.1 持久化介质：`.env` vs 独立文件

| 维度 | 写 `DEFAULT_SOURCES`（.env） | **独立文件 `data/sources.json`（推荐）** |
|---|---|---|
| 生效时机 | 改完必须重启 Next 进程 | 下一次请求即生效（无需重启） |
| 写入安全性 | 需重写整个 `.env`（注释、顺序、引号、多行 JSON 转义），一次写坏整站配置全丢 | 只写一个 JSON 文件，结构自校验 |
| Docker 部署 | `.env` 只是 compose 的输入，容器内根本不存在该文件 → 无法写 | 挂卷即可持久化 |
| 与「浏览器加源」匹配度 | 差（写环境变量对运行中的进程无效） | 好 |
| 配置可审计/可备份 | 差 | 好（一个 JSON，可 diff、可备份、可删） |
| 运维习惯 | 部署者习惯改 env | 需要接受 `data/` 目录 |

**推荐：独立文件 `data/sources.json`，env 只作「首次种子」。**

**生效规则（快照模型，避免合并歧义）**

```
1. 文件存在且可解析   → 文件是唯一权威（env 被忽略）
2. 文件不存在         → 用 DEFAULT_SOURCES 作为种子（origin='env'，只读态）
3. 文件存在但解析失败 → 视为「不存在」，回落 env 种子并 warn（origin='env'）
4. 第一次写操作       → 把「当前生效列表」整体落盘（种子条目标 addedBy='seed'），
                        从此 origin='file'
5. 删除文件           → 回滚到 env 种子（一条命令的逃生通道）
```
为什么不用「env + 文件合并」：删除 env 源需要墓碑（tombstone）机制，模型复杂且容易误解；快照模型只有一个权威、回滚语义清晰。

#### 6.2 文件格式

`data/sources.json`（gitignore，容器挂卷）：

```jsonc
{
  "version": 1,
  "updatedAt": "2026-12-14T08:30:00.000Z",
  "sources": [
    { "key": "env_0", "name": "非凡", "url": "https://api.ffzyapi.com/api.php/provide/vod",
      "addedBy": "seed", "addedAt": "2026-12-14T08:30:00.000Z" },
    { "key": "web_m1x9k2a7", "name": "我的源", "url": "https://example.com/api.php/provide/vod",
      "addedBy": "web",  "addedAt": "2026-12-14T08:31:12.000Z" }
  ]
}
```

**`key` 的硬约束（必须写进实现）**：`key` 会被编进 TVBox 的 `vod_id`（`encodeAggregatedId` 用 `-` 连接、`~` 分隔多条线路，`decodeAggregatedId` 用 `lastIndexOf('-')` 反解），也会出现在 `?src=` 的逗号分隔列表里。因此 **`key` 只允许 `[a-z0-9_]`，禁止 `-`、`~`、`,`**。
- 种子源：沿用 `env_<i>`（与现状一致，历史收藏不失效）；
- 网页新增：`web_<8 位 base36>`，**删除后不复用、永不重编号**（重编号会让历史收藏与 `vod_id` 失效）。

#### 6.3 存储层接口（`src/lib/source-store.ts`）

```ts
export interface StoredSource extends SourceConfig {
  addedBy: 'seed' | 'web';
  addedAt?: string;              // ISO
}

export interface SourcesView {
  sources: StoredSource[];
  origin: 'file' | 'env';        // 当前权威来源
  writable: boolean;             // SOURCES_LOCKED=1 时 false
  updatedAt?: string;
  limit: number;                 // 上限，默认 20
}

export function getSourcesFilePath(): string;   // SOURCES_FILE || path.join(DATA_DIR || './data', 'sources.json')
export async function getSources(): Promise<SourcesView>;
export async function addSource(input: { name: string; url: string; detail?: string; isAdult?: boolean }): Promise<StoredSource>;
export async function removeSource(key: string): Promise<boolean>;
export async function replaceSources(list: StoredSource[]): Promise<SourcesView>;   // P2：排序/批量
export function resetSourceStoreForTest(): void;  // 清模块级缓存（单测用）
export const MAX_SOURCES_DEFAULT = 20;
```

实现要点：
1. **读取**：`fs.readFile` + JSON 解析 → 逐条 `normalizeSourceEntry()` 校验（复用 `env-sources.ts` 的规则：`name` 必填、`url` 必须 `http(s)`、去尾斜杠）；**非法条目丢弃并 warn，绝不因一条坏数据整站瘫痪**。
2. **缓存**：模块级 `{ mtimeMs, view }`；每次 `getSources()` 先 `fs.stat` 比对 `mtimeMs`（外部手工改文件也能感知），命中直接返回；写操作主动失效。
3. **原子写**：`writeFile(file.tmp)` → `fs.rename(tmp, file)`（同目录 rename 原子）；写前把旧文件 `rename` 成 `sources.json.bak`（保留一份，便于人工恢复）。
4. **并发串行化**：模块级 `let chain = Promise.resolve()`，每个写操作 `chain = chain.then(doWrite)`，保证「读-改-写」不交错（单进程内有效）。
5. **上限**：`MAX_SOURCES`（env `SOURCES_MAX`，clamp 1..100，默认 20）。理由：一级分类单页请求量 = 源数 × 3；20 源 = 60 请求，已是可接受上限。
6. **只读锁**：`SOURCES_LOCKED=1` 时 `addSource/removeSource` 抛 `SourceLockedError`，`writable=false`。
7. **目录**：`DATA_DIR`（默认 `./data`）或 `SOURCES_FILE` 绝对路径覆盖；首次写入时 `fs.mkdir(recursive:true)`。

#### 6.4 API 设计（`src/app/api/sources/route.ts`）

| 方法 | 路径 | 鉴权 | 说明 |
|---|---|---|---|
| `GET` | `/api/sources` | 无（与 `/api/categories` 一致） | 返回 `SourcesView`（含 `origin/writable/limit`） |
| `POST` | `/api/sources` | `guardWrite` | body `{name, url, detail?, isAdult?}` → 201 `{source, warnings?}` |
| `DELETE` | `/api/sources?key=<key>` | `guardWrite` | 200 `{ok:true}` / 404 / 403（只读锁） |
| `PUT` | `/api/sources` | `guardWrite` | P2：整体替换（排序/批量导入） |

**`GET` 响应**

```jsonc
{
  "sources": [{ "key":"env_0","name":"非凡","url":"https://...","addedBy":"seed" }],
  "origin": "env",          // 'env' = 还在用 DEFAULT_SOURCES 种子；'file' = 已落盘
  "writable": true,
  "updatedAt": null,
  "limit": 20
}
```

**`POST` 校验规则（按顺序）**

| 校验 | 失败码 | 说明 |
|---|---|---|
| 写守卫 | 401 / 403 | 见 6.5 |
| 只读锁 | 403 `源配置已锁定（SOURCES_LOCKED=1）` | |
| `name` 非空、≤ 40 字 | 400 | trim 后判空 |
| `url` 合法（`http(s)`、无 `user:pass@`、≤ 500 字、去尾斜杠） | 400 | **不做 DNS/内网拦截**（会误杀 LAN 采集站） |
| 重复（同名 或 同 url） | 409 `该源已存在` | 归一化后比较 |
| 数量上限 | 409 `源数量已达上限 20` | |
| 文件写失败（只读挂载等） | 500 `源配置写入失败：<原因>` | 页面提示检查 `data/` 挂载 |

**内网地址处理**：`POST` 时若 `isValidProxyUrl(url) === false`（内网/回环）→ 仍然接受，但响应带
`warnings: ['该地址为内网地址，需要 SOURCES_ALLOW_PRIVATE=1 才能取数']`；不阻断（部署者可能确实有 LAN 采集站）。

#### 6.5 鉴权语义（`guardWrite`）

在 `src/lib/api-guard.ts` 新增：

```
guardWrite(req):
  if isAuthDisabled()            → 放行           // DISABLE_AUTH=1（当前部署形态）
  if !isPasswordConfigured()     → 放行           // 未设密码的裸部署
  if sessionFromCookieHeader ok  → 放行
  else                           → 401 未登录
```

- 与现有 `guardRequest` 的差别：`guardRequest` 在「既没密码也没 DISABLE_AUTH」时返回 503，会让裸部署的写操作彻底不可用；`guardWrite` 在这种情况下放行，保持「能打开就能配置」的现状。
- **安全提示（必须写进 README）**：对公网暴露且无密码的部署，任何访问者都能改源。请二选一：设 `PASSWORD`（写操作需登录），或设 `SOURCES_LOCKED=1`（源只读，只能用 env 配置）。
- 读接口（`GET /api/sources`、`/api/categories`、`/api/discover/list`）不加守卫，与 `/api/proxy` 一致。

#### 6.6 调用点适配（同步 → 异步）

`getEnvSources()` 保持同步且**签名不变**，降级为「env 种子解析器」；新增 `getSources()` 异步读取。需要改的调用点：

| # | 文件 | 现状 | 改动 |
|---|---|---|---|
| 1 | `src/app/api/status/route.ts` | `defaultSources: getEnvSources()` | `defaultSources: (await getSources()).sources`（字段名不变，前端 `subscription-sync.ts` 零改动） |
| 2 | `src/app/api/tvbox/cms/route.ts` | `const sources = getEnvSources()` | `const { sources } = await getSources()` |
| 3 | `src/app/api/categories/route.ts`（新） | — | 不读源（源走 `/api/sources`） |
| 4 | `src/app/api/discover/list/route.ts`（新） | — | `const { sources } = await getSources()`，再按 `src` 过滤 |
| 5 | `src/app/api/sources/route.ts`（新） | — | 见 6.4 |
| 6 | `src/lib/aggregate.ts` | 内部不读源（已接收 `sources` 参数） | **无需改结构**；只把 `checkUpstreamAllowed` 换成 6.8 的 `checkSourceUrlAllowed` |
| 7 | `src/lib/env-sources.ts` | — | **不改**（被 source-store 复用为种子） |
| 8 | `src/app/api/source/test/route.ts` | 单源测试接口 | 确认无需改（它接收 url 参数） |
| 9 | 单测（`cms/route.test.ts` 等） | 设 `DEFAULT_SOURCES` | 加 `SOURCES_FILE=<tmp 下不存在的路径>` + `resetSourceStoreForTest()`，保证确定性地回落到 env 种子（行为与今天一致） |

> 注意：`status` 的 `defaultSources` 是 React 首页 store 的数据源（`subscription-sync.ts:214`），字段名与结构保持不变，客户端无需改动；语义从「env 预置源」变为「当前生效源」，对用户是增强。

#### 6.7 发现页源管理 UI（`public/discover.html`）

**入口**：片源行末尾追加一个 chip「＋ 管理源」（`<button class="chip ghost" id="srcManageBtn">`）。

**弹窗**（原生 `<dialog>`，样式复用现有 CSS 变量，无新依赖）：

```
┌ 片源管理 ──────────────────────────────┐
│ 共 7 个 / 上限 20                       │
│ 当前来源：环境变量种子（修改后将写入    │
│ data/sources.json，之后以文件为准）      │
│ ┌────────────────────────────────────┐ │
│ │ 非凡   api.ffzyapi.com   [预置] [删]│ │
│ │ 金鹰   jyzyapi.com       [预置] [删]│ │
│ │ 我的源 example.com       [自建] [删]│ │
│ └────────────────────────────────────┘ │
│ 名称 [__________]  地址 [__________]    │
│                            [ 添加 ]     │
│ 提示：源地址形如 https://xxx/api.php/provide/vod │
└────────────────────────────────────────┘
```

交互与状态：
- 打开时 `GET /api/sources`；`writable=false` 时禁用输入与删除按钮并显示「源配置已锁定（SOURCES_LOCKED=1）」；
- 添加成功后重新拉列表并重渲染片源行；新增源默认**勾选**（用户刚加就想用）；
- 删除当前唯一勾选源后，自动勾选剩下的第一个；一个源都不剩时显示「服务端未配置点播源，请在上方添加」；
- 错误提示直接展示接口的 `error` 字段（409 重复 / 403 锁定 / 401 未登录 / 500 写盘失败）；
- 关闭弹窗不重新加载列表（避免打断浏览）；只有源集合真的变了才 `reset()+load()`。

**改动量评估**：约 **+180 行** HTML/CSS/JS（弹窗 DOM 模板 + 4 个 fetch 调用 + 渲染函数），无构建、无依赖；同时因为删除 `SOURCES/CATS/getClasses/typeIdsFor/跨源合并` 逻辑，**净减约 150 行**，整体体量基本持平。

#### 6.8 回滚、安全与上限

| 主题 | 方案 |
|---|---|
| 回滚到 env 种子 | `rm data/sources.json`（或 `mv` 备份走）→ 下次请求自动回落，文档写进 README |
| 文件被写坏 | 解析失败按「不存在」处理 → 回落 env 种子 + `console.warn`；每次写入前保留 `sources.json.bak` |
| 误删源 | 删除只影响该 `key`；`sources.json.bak` 可人工恢复；README 提示定期备份 `data/` |
| 只读部署 | `SOURCES_LOCKED=1`（UI 禁用 + 写接口 403） |
| 数量上限 | 默认 20，`SOURCES_MAX` 可调 1..100；超出返回 409 并提示 |
| 写盘失败（容器未挂卷/只读） | 500 + 明确文案；Dockerfile 建 `/app/data` 并 chown，compose 挂 `./data:/app/data` |
| 内网源 | 添加时只警告不阻断；取数侧 `SOURCES_ALLOW_PRIVATE=1` 时改用 `checkSourceUrlAllowed`（仅校验协议），否则沿用严格 `checkUpstreamAllowed`（现状） |
| 无密码公网部署 | 写接口开放属已知风险，README 用醒目段落给出两种收紧方式（`PASSWORD` / `SOURCES_LOCKED=1`） |

**新增环境变量汇总**

| 变量 | 默认 | 说明 |
|---|---|---|
| `DEFAULT_SOURCES` | 空 | 源种子（文件不存在时生效） |
| `DATA_DIR` | `./data` | 持久化目录 |
| `SOURCES_FILE` | `$DATA_DIR/sources.json` | 直接指定文件路径（优先级最高） |
| `SOURCES_MAX` | `20` | 源数量上限（1..100） |
| `SOURCES_LOCKED` | 空 | `1` = 源只读，写接口 403 |
| `SOURCES_ALLOW_PRIVATE` | 空 | `1` = 允许内网采集站地址取数 |
| `TVBOX_CLASS_LEAVES` | `1` | `0` = `ac=class` 只返回 9 个一级 |

#### 6.9 TVBox 侧确认：**零改动**

`/api/tvbox/cms` 每次请求都执行 `await getSources()`，源集合变化后**下一次列表/搜索请求立即生效**，无需重启 TVBox、无需改 `tvbox.json`、无需改客户端配置。TVBox 侧唯一可感知的变化是：分类栏从 35 项变为 92 项，以及新增的源会出现在聚合结果里。

#### 6.10 与「两边完全一致」的关系

| 一致性维度 | 保证方式 |
|---|---|
| 分类 | 只有 `categories.ts` 一份定义，两端都从它派生 |
| 源 | 只有服务端一份（`data/sources.json` 或 env 种子），发现页/TVBox/搜索都经 `getSources()` |
| 取数逻辑 | 发现页走 `/api/discover/list` → `aggregateList`；TVBox 走 `/api/tvbox/cms` → `aggregateList`，**同一个函数** |
| 合并/排序 | 都在 `aggregateList` 内（同名合并 + `vod_time` 倒序） |
| 差异（有意保留） | 发现页可勾选源子集（`src=`）与时间档（`h=`）；TVBox 无此 UI，传缺省值。抽样比对时按「全集 + 无时间筛选」对齐 |

---

## Part B：任务分解（Task Decomposition）

### 7. 依赖包（Required Packages）

**无新增第三方依赖。**

```
- next@^16.5.1: Route Handler（app/api/*/route.ts）
- typescript@^5.7.2: 类型定义（resolveJsonModule 已开启）
- vitest@^5.1.2: 单测
- node:fs / node:path: data/sources.json 与 public/bl-catalog.json 读写（runtime='nodejs'）
```

复用内部模块：`@/lib/env-sources`（种子解析）、`@/lib/fetch-utils`、`@/lib/ssrf`、`@/lib/cms-parser`、`@/lib/tvbox-auth`、`@/lib/api-guard`。

---

### 8. 任务列表（5 个任务，T01 与 T02 可并行）

#### T01 · 分类数据源 `categories.ts`（9 组 / 83 叶子）

- **涉及文件**：`src/lib/categories.ts`（新增）、`src/lib/categories.test.ts`（新增）、`src/lib/types.ts`（微改）
- **依赖**：无
- **优先级**：P0
- **内容**：
  1. 按第 3.1 节清单落地 `CATEGORY_TREE`：9 组（movie/tv/variety/anime/short/doc/sports/**bl**/other，`bl` 在 `other` 之前），82 个采集站叶子 + 1 个目录型叶子 `bl_pick`；
  2. 运行时填充 `groupId`，构建 `LEAF_BY_ID` / `GROUP_BY_ID` / `LEAF_BY_TYPE_NAME`；
  3. 模块加载自检：id 全局唯一、`names` 无跨叶子重复（重复即 `console.warn` 保留首个）、每组至少 1 个子项；
  4. 导出 `TVBOX_CLASS_LIST`（92 项：一级在前、其后紧跟其二级，二级 `name = 一级·二级`）、`LEGACY_CATEGORY_ALIASES`、`isGroupId` / `isLeafId` / `leavesOf` / `resolveLegacyCategoryId`；
  5. `sensitive` 只打标记，**不做过滤**。
- **验收标准**：
  - 组数 = 9；叶子总数 = 83；各组叶子数 = 20/17/6/13/13/2/9/**1**/2；
  - `TVBOX_CLASS_LIST.length === 92`；`[0] = {id:'movie',name:'电影'}`；`[1] = {id:'movie_action',name:'电影·动作片'}`；`bl` 的索引小于 `other` 的索引；
  - `LEAF_BY_TYPE_NAME.get('伦理片').sensitive === true`、`.get('里番动漫').groupId === 'anime'`、`.get('电影解说').groupId === 'other'`、`.get('动漫电影').groupId === 'anime'`；
  - `LEAF_BY_ID.get('bl_pick').catalog === 'bl-catalog.json'` 且 `leavesOf('bl').length === 1`；
  - `leavesOf('movie').length === 20`、`leavesOf('movie_action')` 返回自身、`leavesOf('nope')` 返回 `[]`；
  - `resolveLegacyCategoryId('mv') === 'movie'`、`('bl') === 'bl'`、未知 id 原样返回；
  - `npx tsc --noEmit`、`npm test` 通过。

#### T02 · 源存储层 + 源管理 API（可与 T01 并行）

- **涉及文件**：`src/lib/source-store.ts`（新增）、`src/lib/source-store.test.ts`（新增）、`src/lib/api-guard.ts`（新增 `guardWrite`）、`src/app/api/sources/route.ts`（新增）、`src/app/api/sources/route.test.ts`（新增）、`src/app/api/status/route.ts`（改为 `await getSources()`）、`.gitignore`、`Dockerfile`、`docker-compose.yml`
- **依赖**：无
- **优先级**：P0
- **内容**：
  1. `source-store.ts` 按 6.3 实现：`getSources/addSource/removeSource/replaceSources/resetSourceStoreForTest`；读取回落 env 种子、mtime 缓存、临时文件+rename 原子写、`.bak` 备份、内存 promise 链串行化、上限、`SOURCES_LOCKED`、`DATA_DIR`/`SOURCES_FILE` 路径解析；
  2. `key` 生成规则：种子 `env_<i>`，网页新增 `web_<base36>`，**禁止 `-` `~` `,`**，删除后不复用；
  3. `api-guard.ts` 新增 `guardWrite(req)`（6.5 语义）；
  4. `/api/sources` 的 GET / POST / DELETE 与 6.4 的错误码表；
  5. `status/route.ts` 改为异步读源（字段名不变）；
  6. `.gitignore` 加 `data/`；`Dockerfile` 建 `/app/data` + chown + `ENV DATA_DIR=/app/data`；`docker-compose.yml` 挂 `./data:/app/data`。
- **验收标准**：
  - 文件不存在时 `getSources()` 返回 env 种子且 `origin === 'env'`；文件存在时以文件为准且 `origin === 'file'`；文件内容为坏 JSON 时回落种子并 `origin === 'env'`（不抛错）；
  - `addSource` 后文件存在且内容可解析，`origin` 变 `file`，种子条目 `addedBy === 'seed'`、新条目 `addedBy === 'web'`；`sources.json.bak` 存在；
  - 并发 10 个 `addSource` 后文件内条目数 = 种子数 + 10（无丢写）；
  - 所有 `key` 匹配 `/^[a-z0-9_]+$/`（单测断言不出现 `-` `~` `,`）；
  - 第 21 个源返回 409；`SOURCES_LOCKED=1` 时 `POST/DELETE` 返回 403 且 `GET.writable === false`；
  - 未配置密码时 `POST` 放行；配置 `PASSWORD` 且无 cookie 时 `POST` 返回 401，带合法会话返回 201；
  - `GET /api/status` 的 `defaultSources` 与 `GET /api/sources` 的 `sources` 一致；
  - `npm test` 全绿（测试用 `SOURCES_FILE` 指向临时目录，互不干扰）。

#### T03 · 聚合层：分类解析 + 叶子展开 + 目录型 + 排序

- **涉及文件**：`src/lib/aggregate.ts`（改造）、`src/lib/aggregate.test.ts`（改造）、`src/lib/cms-parser.ts`（微改）、`src/lib/cms-parser.test.ts`（微改）、`src/lib/bl-catalog.ts`（新增）、`src/lib/bl-catalog.test.ts`（新增）
- **依赖**：T01、T02
- **优先级**：P0
- **内容**：
  1. 删除 `TVBOX_CATEGORIES` / `TVBOX_CATEGORY_RULES_EXTRA` / `CATEGORY_RULES` 内联数据，改为 `AGGREGATED_CATEGORIES = TVBOX_CLASS_LIST`（保留 `TVBOX_CATEGORIES` 别名）；
  2. 重写 `resolveCategoryTypeIds(classes, categoryId, {max=3, page=1})`：二级精确名匹配；一级「展开全部二级 → 轮转窗口」；目录型叶子返回 `[]`；未知 id 返回 `[]`；
  3. `aggregateList` 新增 `h` / `year`；`categoryId` 合法性判断改 `isGroupId || isLeafId`；
  4. 目录型分支：`bl-catalog.ts` 提供 `loadCatalog(file)`（`fs.readFile(process.cwd()/public/<file>)`，5 分钟缓存，失败降级 `[]`）+ `filterAndPage(rows, {year, page, pageSize=60})`；
  5. `AggregatedItem` 增加 `time`，合并后按 `time` 倒序；`parseSearchList` 增加 `time: vod.vod_time`；
  6. `checkSourceUrlAllowed(url)`：`SOURCES_ALLOW_PRIVATE=1` 时只校验协议，否则沿用 `checkUpstreamAllowed`（替换 `aggregate.ts` 内 3 处调用）。
- **验收标准**：
  - `resolveCategoryTypeIds(classes,'movie')` 返回该站前 3 个命中的电影二级 type_id；`page:2` 返回接下来的 3 个；`page` 超出后 wrap；
  - `resolveCategoryTypeIds(classes,'movie_action')` 只返回「动作片」的 type_id；站内无「动作片」时返回 `[]`；
  - `resolveCategoryTypeIds(classes,'short')` 在「短剧」父分类为空的站上仍能通过 12 个二级取到内容（回归 D3）；
  - `resolveCategoryTypeIds(classes,'bl')` 与 `('bl_pick')` 均返回 `[]`；
  - `aggregateList([...],{categoryId:'bl',page:1})` 返回 `bl-catalog.json` 分页结果，`refs[0].sourceKey` 非空；
  - 合并结果按 `time` 倒序；`h` 出现在上游 URL 查询串中（mock fetch 断言）；
  - `npm test` 全绿（`aggregate.test.ts` 旧 35 项断言同步改写）。

#### T04 · 传输层：`/api/categories`、`/api/discover/list`、TVBox 92 项

- **涉及文件**：`src/app/api/categories/route.ts`（新增）、`categories/route.test.ts`（新增）、`src/app/api/discover/list/route.ts`（新增）、`discover/list/route.test.ts`（新增）、`src/app/api/tvbox/cms/route.ts`（改造）、`tvbox/cms/route.test.ts`（改造）
- **依赖**：T03
- **优先级**：P0
- **内容**：
  1. `/api/categories`：按 3.3 结构返回 `groups/times/catalogTimes/legacyAliases/version`（**不含 sources**），`runtime='nodejs'`，`Cache-Control: public, max-age=300, stale-while-revalidate=3600`，不加守卫；
  2. `/api/discover/list`：解析校验 `cat/pg/h/src/year`（`pg` clamp 1..1000；`h` 只允许 0/24/168/720；未知 `src` key 忽略），`await getSources()` → 过滤 → `aggregateList` → 整形（`refs[0]`、`nsrc`）；无源时返回 `{items:[], hint:'服务端未配置点播源'}`；
  3. `/api/tvbox/cms`：`ac=class` 与列表响应的 `class` 统一走 `AGGREGATED_CATEGORIES`（92 项）；`TVBOX_CLASS_LEAVES=0` 时只返回 9 个一级；源改为 `await getSources()`；`t` 原样交给 `aggregateList`。
- **验收标准**：
  - `GET /api/categories` 返回 9 组、含 `bl` 组、响应头含 `max-age=300`、响应体**不含** `sources`；
  - `GET /api/discover/list?cat=movie&pg=1` 有结果且每项含 `srcKey/srcUrl/vodId/nsrc`；`cat=bl` 走目录分支；`src=env_0` 时只请求该源（mock fetch 断言上游 URL 数量）；
  - `GET /api/tvbox/cms?ac=class` 返回 **92** 项，`class[0] = {type_id:'movie',type_name:'电影'}`，含 `{type_id:'bl',type_name:'耽美'}`；`TVBOX_CLASS_LEAVES=0` 时返回 9 项；
  - `?ac=list&t=movie&pg=1` 有结果；`?wd=老友记&ac=detail` 仍走搜索分支（**原有回归锁不可破**）；`?ac=detail&ids=env_0-123` 仍返回 `vod_play_url`；
  - 源变化后无需重启：`addSource` 后同一进程内 `?ac=list&t=movie` 的上游请求集合包含新源（单测）；
  - `npm test` 全绿。

#### T05 · 发现页（分类 + 源管理）+ 文档 + 回归

- **涉及文件**：`public/discover.html`（改造）、`README.md`、`deploy/libretv.env.example`、`public/tvbox.json`
- **依赖**：T04
- **优先级**：P0（UI）/ P1（文档）
- **内容**：
  1. 删除内联 `SOURCES`、`CATS`、`getClasses`、`typeIdsFor`、`loadCms` 内的分类匹配与跨源合并；
  2. 启动：`Promise.all([fetch('/api/categories'), fetch('/api/sources')])` → 渲染 9 个一级 chip + 选中一级的二级 chip 行 + 片源 chip；失败时显示「配置加载失败，请刷新」，**不回退硬编码**；
  3. 取数统一走 `/api/discover/list`（`cat/pg/h/src/year`）；卡片用返回的 `srcKey/srcName/srcUrl/vodId/nsrc`；
  4. 源管理弹窗按 6.7 实现（列表 / 添加 / 删除 / origin 与 writable 提示 / 错误展示 / 变更后重渲染）；
  5. `sessionStorage` 恢复：用 `legacyAliases` 迁移旧分类 id（`mv/us/cn/kr/jp/hktw/th/show/anime/doc/short/scifi/bl`），失败回 `all`；
  6. 保留：搜索框、观看历史、`/watch` 跳转、「加载更多」、`state.done` 判定、目录型年份档；
  7. README：分类体系（9 一级 / 83 二级 / 敏感保留）、源管理（浏览器增删、`data/sources.json` 快照模型、回滚=删文件）、新环境变量表、**无密码公网部署的写接口风险与两种收紧方式**；`deploy/libretv.env.example` 补全部新变量；`public/tvbox.json` 补说明。
- **验收标准**：
  - 首屏 9 个一级 chip（含「耽美」），点「电影」出 20 个二级 chip，点任一二级有内容；
  - 「短剧」「体育」「其他」「耽美」均有内容；「伦理片」「里番动漫」「擦边短剧」**有内容且未被过滤**；
  - 片源 chip 与 `GET /api/sources` 一致；在弹窗里加一个源 → 片源行立即出现该源且默认勾选，选中后结果含该源；删源后片源行消失、结果不再含该源；
  - 弹窗在 `SOURCES_LOCKED=1` 时输入与删除被禁用并显示锁定提示；重复添加提示「该源已存在」；第 21 个提示上限；
  - 刷新/离开再回来恢复分类、时间、片源、页数（含旧 id `{"cat":"mv"}` 迁移）；
  - `grep -c 'api.php/provide/vod' public/discover.html` 为 0；
  - README / env.example 与实际环境变量完全对应；手工回归清单（第 10.2 节）100% 通过并留档。

---

### 9. 共享约定（Shared Knowledge）

```
- 分类 id 全局唯一：一级 'movie'，二级 'movie_action'；TVBox 的 type_id 直接使用该 id（字符串）
- 采集站分类匹配只认「中文名精确匹配」：LEAF_BY_TYPE_NAME 是唯一入口；禁止再写 include/exclude 正则
- 父分类 t 不可靠（常空），一级分类必须展开为叶子集合后取数
- 每个采集站每页最多请求 MAX_CATEGORY_LEAVES(3) 个叶子，page 参与轮转取模
- 源配置唯一出口：await getSources()（文件优先，env 为种子）；前端与 TVBox 都不得硬编码源
- 源 key 硬约束：只允许 [a-z0-9_]；禁止 '-'（vod_id 分隔符）、'~'（多线路分隔符）、','（?src= 分隔符）
- 源 key 一经分配永不改变、删除后不复用（否则历史收藏与 vod_id 失效）
- 敏感分类只标记不过滤：CategoryLeaf.sensitive 仅用于 UI 提示
- 目录型分类（catalog 字段）不走采集站 class，读 public/<catalog>，条目自带 srcKey/vodId，可编码成聚合 id 播放
- 写源接口一律走 guardWrite；读接口不加守卫（与 /api/proxy、/api/categories 一致）
- 文件写入必须「临时文件 + rename」原子替换，并保留 .bak；单进程内用 promise 链串行化读-改-写
- 新增/修改接口一律 runtime='nodejs'（需要 fs 与上游 fetch）
- 聚合结果按 vod_time 倒序；合并键沿用 normalizeTitle|year
- 改分类只改 categories.ts；改源只改 data/sources.json（或 env 种子）
```

---

### 10. 风险与回归点

#### 10.1 风险

| # | 风险 | 影响 | 缓解 |
|---|---|---|---|
| R1 | TVBox 分类栏 35 → 92 项 | 电视端分类栏很长 | 9 个一级置顶 + `一级·` 前缀；`TVBOX_CLASS_LEAVES=0` 只返回 9 项；后续可评估 filters 方案 |
| R2 | 一级分类单页只覆盖 3 个二级 | 第一页看不到某些二级内容 | 按页轮转 + 文档写明；全量覆盖需请求量 ×N，不建议 |
| R3 | 发现页取数上移服务端 | 服务端压力上升（≈ 7 次 class + 21 次列表/页） | class 缓存 15 分钟；`SOURCES_MAX=20` 封顶扇出；必要时给 `/api/discover/list` 加 60s 结果缓存 |
| R4 | `bl-catalog.json` 改为服务端 fs 读取 | 容器路径失效则耽美空白 | `process.cwd()` + 失败降级 `[]` + warn；Dockerfile 已 COPY public；单测覆盖文件缺失 |
| R5 | 未配 `DEFAULT_SOURCES` 且无文件 | 页面「看起来坏了」 | 空源提示「服务端未配置点播源，请在源管理里添加」；README/env.example 同步 |
| R6 | 旧 `sessionStorage` 存着 `cat:'mv'` | 老用户分类高亮丢失 | `legacyAliases` 迁移，失败回 `all` |
| R7 | 旧测试断言与新语义冲突 | CI 红 | T03/T04 内同步改写；新增一级分类取数用例作为新回归锁 |
| R8 | 「父子同名」二级（`电影·电影` 等） | 观感重复 | 保留；`hidden` 位作为后续开关 |
| **R9** | **无密码公网部署下写源接口开放** | 任何人可增删源 | `guardWrite` 语义 + README 醒目提示：设 `PASSWORD` 或 `SOURCES_LOCKED=1` |
| **R10** | **删除源导致历史收藏/继续观看失效** | 该源的 `vod_id` 无法解析 | 删除弹窗二次确认文案提示；`decodeAggregatedId` 未知源已安全跳过（不崩） |
| **R11** | **容器内 `data/` 未挂卷/只读** | 写入 500，重启后丢失 | Dockerfile 建目录并 chown、compose 挂卷；写失败返回明确文案 |
| **R12** | **文件读-改-写在多副本部署下丢更新** | 并发加源偶发丢失 | 单进程假设（现有部署）；原子 rename 保证不写坏；文档标注 |
| **R13** | **内网采集站被 SSRF 拦下** | 添加成功但取不到数据 | 添加时给 warning；`SOURCES_ALLOW_PRIVATE=1` 放行 |

#### 10.2 回归清单（T05 逐项手工验证）

**发现页**
1. 首屏 9 个一级 chip（含「耽美」），默认「全部」有内容；
2. 一级逐个点开（电影/电视剧/综艺/动漫/短剧/纪录片/体育/耽美/其他）均有内容；「体育」为新增必验；
3. 每个一级抽查 2 个二级有内容；重点：`短剧`（父分类常空）、`伦理片`、`里番动漫`、`擦边短剧`（敏感保留，**不得为空/不得被过滤**）；
4. 「耽美」年份筛选（全部/2026/2025/2024/2023/更早）正常；
5. 时间档（全部/今日/近 7 天/近 30 天）切换后请求带 `h=` 且结果变化；
6. 片源 chip 与 `GET /api/sources` 一致；取消勾选某源后结果不含该源；
7. 「加载更多」可用且跨页不重复；卡片显示「等 N 个源」；点卡片能进 `/watch` 并播放；
8. 离开再回来恢复分类/时间/片源/页数；手写 `{"cat":"mv"}` 验证迁移。

**源管理**
9. 弹窗列表条数、`origin` 文案（env 种子 / 服务端文件）、`预置/自建` 标记正确；
10. 添加合法源 → 201、列表 +1、片源行出现、默认勾选、选中后结果含新源；
11. 重复源 → 409「该源已存在」；非法 URL → 400；第 21 个 → 409 上限；
12. 删除源 → 列表 -1、片源行消失；删掉当前唯一勾选源后自动改选其他；
13. `data/sources.json` 内容正确、`sources.json.bak` 存在；`rm data/sources.json` 后回落 env 种子（`origin=env`）；
14. 手工把 `sources.json` 写成坏 JSON → 回落 env 种子且站点不崩；
15. `SOURCES_LOCKED=1` → UI 禁用 + POST/DELETE 403；
16. 设 `PASSWORD` 后未登录 POST → 401，登录后 → 201。

**TVBox 聚合接口**
17. `?ac=class` 返回 92 项，9 个一级在首位段，含 `bl`；`TVBOX_CLASS_LEAVES=0` 返回 9 项；
18. `?ac=list&t=movie&pg=1`、`t=movie_action`、`t=short`、`t=sports`、`t=bl` 均有结果且能播放；
19. `?wd=老友记&ac=detail` 有结果（**不可回退为详情分支**）；
20. `?ac=detail&ids=<id>` 返回非空 `vod_play_from` / `vod_play_url`，多线路并列；
21. 无 `t` / 无 `wd` 返回各站最新；
22. 在浏览器加一个源后，TVBox 下一次分类请求结果里出现该源内容（无需重启）；
23. 发现页与 TVBox 同分类同页内容一致（抽样比对 `cat=movie&pg=1` 与 `t=movie&pg=1` 的片名集合：允许顺序差异，不允许集合差异）。

---

### 11. 任务依赖图

```mermaid
graph LR
    T01["T01 分类数据源<br/>categories.ts 9组/83叶"] --> T03["T03 聚合层<br/>aggregate.ts + bl-catalog.ts"]
    T02["T02 源存储层+管理API<br/>source-store.ts + /api/sources"] --> T03
    T03 --> T04["T04 传输层<br/>/api/categories · /api/discover/list · tvbox 92项"]
    T04 --> T05["T05 发现页+文档+回归<br/>discover.html(分类+源管理) · README · env.example"]
```
