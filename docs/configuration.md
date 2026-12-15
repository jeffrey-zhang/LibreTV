# 配置项

所有配置都通过环境变量（`.env` 或 `docker-compose.yml` 的 `environment`）。
仓库根目录的 [`.env.example`](../.env.example) 是完整清单——全部为注释状态，注释里的值即默认值，取消注释即可覆盖；
本机部署的精简示例见 [`deploy/libretv.env.example`](../deploy/libretv.env.example)。

- [本分支新增的环境变量](#本分支新增的环境变量)
- [源配置与分类](#源配置与分类)
- [上游环境变量（原样保留）](#上游环境变量原样保留)

---

## 本分支新增的环境变量

以下两张表共 **40 项**环境变量，其中 **39 项**的键名与默认值都能在仓库根目录的 [`.env.example`](../.env.example) 里找到对应条目（缓存、预取、预热、搜索、安全等小节；全部为注释状态，注释里的值即默认值，取消注释即可覆盖）；剩下那项是 `DEFAULT_SOURCES`——它是长 JSON 数组，`.env.example` 只在注释里说明用法、没给示例行，见下方「源配置与分类」表。`.env.example` 里其余的变量是上游原有的（`DEBUG`、`LIBRETV_IMAGE` 等），见下方「上游环境变量」表。本机部署的精简示例见 [`deploy/libretv.env.example`](../deploy/libretv.env.example)。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DISABLE_AUTH` | 未设置 | 设为 `1` 关闭登录验证，打开即用。**仅限个人设备 / 可信局域网，对公网提供服务时不要开** |
| `SERVER_CACHE` | `1` | 服务端分片缓存开关，`0` 关闭。关闭后 `/api/proxy` 分片一律回源，`X-Cache` 不再出现 |
| `SERVER_CACHE_DIR` | `./.cache/segments` | 缓存目录（相对 `process.cwd()`）。Docker 部署要持久化请挂卷并指向挂载点 |
| `SERVER_CACHE_MAX_BYTES` | `4294967296`（4GB） | **分片桶**容量上限，超出后按最近最少使用淘汰到上限的 90%。非数字或非法值回落到默认。注意区分：`deploy/libretv.env.example`（本机示例配置）与线上 `.env` 里写的是 `5368709120`（5GB），那是**部署选择**，代码默认仍是 4GB |
| `SERVER_CACHE_TTL_MS` | `259200000`（72h） | 条目有效期；`0` 表示永不过期。写入时刻记在旁路 `.meta`，与 mtime 分离 |
| `SERVER_IMAGE_CACHE` | `1` | **封面图桶**开关，`0` 关闭（`SERVER_CACHE=0` 时一并关闭） |
| `SERVER_IMAGE_CACHE_DIR` | `./.cache/images` | 图片缓存目录（相对 `process.cwd()`），与分片目录互不影响 |
| `SERVER_IMAGE_CACHE_MAX_BYTES` | `536870912`（512MB） | 图片桶容量上限，超限只在图片桶内淘汰，不会挤掉媒体分片 |
| `SERVER_IMAGE_CACHE_TTL_MS` | `86400000`（24h） | 图片桶条目有效期；`0` 表示永不过期 |
| `SERVER_IMAGE_MAX_ENTRY_BYTES` | `1048576`（1MB） | 单张图片上限，超过则不入缓存、直接透传 |
| `SERVER_CACHE_KEY_STRIP` | 内置签名参数表 | 生成缓存 key 时剥离的一次性签名参数（正则源码，不区分大小写）。默认表含 `expires`/`auth_key`/`sign`/`token`/`wsSecret` 等；不剥离会让带签名的同一分片永远 MISS。配错正则不会让缓存整体失效（回落内置表） |
| `SERVER_SEGMENT_IDLE_TIMEOUT_MS` | `30000`（毫秒） | 分片下载的**「无进展」超时**（不是整条下载的总时长）：只要还在持续吐数据就不断续期，只有连续这么久一个字节都没收到才中止。取值 5000~300000，超范围回落默认 |
| `SEARCH_CONCURRENCY` | `8` | 搜索的源级并发上限。取值 1~50，超范围回落默认。原来 50 源全并发（每源再并行 5 页 = 最多 250 个同时出网）会把同一采集站的镜像域瞬时打满 → 触发限流 → 全部超时 |
| `FETCH_CACHE_MAX_ENTRIES` | `1000` | 搜索 / 详情 / 画质 / 采集站 class 列表共用的进程内缓存条目上限（LRU 逐出，不再整体清空）。须为正整数，非法值回落默认 |
| `ANON_IMAGE_HOSTS` | `doubanio.viki.moe` | 未登录即可代理的图片域（逗号分隔，精确后缀匹配）。默认放行第三方豆瓣图片镜像以保证热榜封面可用；设成**空字符串**即关闭该额外放行，缩小匿名可代理范围 |
| `SSRF_DNS_FAIL_OPEN` | `0` | 配置了出网代理（`HTTPS_PROXY`）时连接层校验失效、只剩应用层 DNS 校验；DNS 解析失败默认**拒绝**（fail-closed）。设为 `1` 放宽（仅当代理侧 DNS 与本地不一致时才需要） |
| `SERVER_PREFETCH` | `1` | 服务端并发预取开关，`0` 关闭 |
| `SERVER_PREFETCH_CONCURRENCY` | `6` | 同时下载的分片数，取值 1~12。默认保持 6，避免多会话叠加把采集站打爆 |
| `SERVER_PREFETCH_AHEAD` | `100` | 从播放位置往后预取的片数上限，取值 5~5000 |
| `SERVER_PREFETCH_IDLE_MS` | `600000`（10 分钟） | 多久没有播放动静就停止预取，取值 30000~21600000 |
| `SERVER_PREFETCH_TIMEOUT_MS` | `15000` | 单个分片下载超时，取值 3000~120000 |
| `TVBOX_TOKEN` | 未设置（回退 `PASSWORD`） | TVBox 接口口令，用于 `?t=<口令>`；未设置时用 `PASSWORD` |
| `NEXT_PUBLIC_SERVER_MEDIA_PROXY` | `1` | 浏览器点播 m3u8 是否包装为本站 `/api/proxy`；设 `0` 回滚为直连采集站（**需要重新构建**，Next 只把 `NEXT_PUBLIC_` 前缀内联进浏览器包） |

---

## 源配置与分类

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `DEFAULT_SOURCES` | 空 | 源**种子**：仅在 `data/sources.json` 不存在（或解析失败）时生效。一旦发生过一次写操作，就以文件为准 |
| `DATA_DIR` | `./data` | 源配置持久化目录（Docker 内为 `/app/data`） |
| `SOURCES_FILE` | `$DATA_DIR/sources.json` | 直接指定源配置文件路径，优先级最高（单测用它指向临时目录） |
| `SOURCES_MAX` | `20` | 源数量上限，clamp 到 1..100；超出后 `POST /api/sources` 返回 409 |
| `SOURCES_LOCKED` | 空 | 设为 `1` 时源只读：写接口返回 403，发现页弹窗禁用增删。**公网部署建议开** |
| `SOURCES_ALLOW_PRIVATE` | 空 | 设为 `1` 时允许内网/回环采集站地址取数（自建 LAN CMS），默认仍走严格 SSRF 校验 |
| `TVBOX_CLASS_LEAVES` | `0` | 默认 `0`：`ac=class`（及列表响应的 `class` 字段）只返回 9 个一级分类——TVBox 分类栏只能顶部一字排开、无一级/二级折叠菜单，92 项会拉得很长。设为 `1` 恢复 92 项全量（9 个一级 + 83 个可见二级，二级名带 `一级·` 前缀）。一级分类点进去由服务端展开全部叶子，浏览能力不受影响 |
| `DISCOVER_CACHE_TTL` | `90`（秒） | 分类**内容**的服务端缓存时长，取值 0~3600；`0` 关闭缓存（响应头变 `no-store`）。发现页与 TVBox 共用同一份缓存，源集合变更会自动失效；发现页增删源后会自动带 `nocache=1` 重取，`?nocache=1` 也可手动强制刷新。配了 `PASSWORD` 且未开 `DISABLE_AUTH` 时，`/api/tvbox/cms` 的响应头是 `private` + `Vary: Cookie`（共享缓存不得跨客户端复用），免密部署为 `public` |
| `DISCOVER_WARM_ENABLED` | `1` | 分类内容后台定时预热开关；`0` 关闭（`/api/status` 的 `discoverWarm.enabled` 同步为 false） |
| `DISCOVER_WARM_INTERVAL` | `1800`（秒） | 预热间隔，clamp 300~86400。启动后延迟 `DISCOVER_WARM_DELAY` 秒开始首轮 |
| `DISCOVER_WARM_TTL` | `1800`（秒） | 预热写入的缓存 TTL，clamp 60~3600，建议 ≥ 间隔；普通请求仍用 `DISCOVER_CACHE_TTL` |
| `DISCOVER_WARM_PAGES` | `1` | 每个分类预热前几页，clamp 1~5。默认 1：2 页 ≈ 420 请求/轮，会和用户请求抢带宽，而首页第一屏只需 1 页 |
| `DISCOVER_WARM_CONCURRENCY` | `2` | 同时预热的分类数，clamp 1~4；分类内串行翻页，避免触发上游限流 |
| `DISCOVER_WARM_CATEGORIES` | 空 | 逗号分隔的分类 id 白名单（一级或叶子）；空 = 9 个一级 + 最新（共 10 个） |
| `DISCOVER_WARM_DELAY` | `10`（秒） | 启动后延迟多少秒开始首轮预热，clamp 0~300，避免与启动抢资源 |
| `DISCOVER_WARM_YIELD_MS` | `60000`（毫秒） | 最近这么久内有用户请求就跳过本轮预热（让带宽给用户路径）。取值 0~600000，超范围回落默认；`0` = 不让路 |
| `AGGREGATE_SOFT_DEADLINE_MS` | `4000`（毫秒） | 聚合列表的**软死线**：到点就把已收集到的结果先返回（未完成的源继续在后台跑、下次命中缓存）。取值 0~30000，超范围回落默认；`0` = 关闭软死线，退回等全部源。发现页与 TVBox 共用这条链路，到点返回的部分结果会带 `X-Cache-Partial: 1`（TTL ≤ 20 秒） |

> 客户端侧的「缓存下载并发」（2~6 路，默认 6）保存在浏览器设置里，不是环境变量，路径为「设置 → 偏好设置 → 播放与过滤」。

---

## 上游环境变量（原样保留）

| 变量 | 必填 | 说明 |
| --- | --- | --- |
| `PASSWORD` | 是 | 访问密码；未设置时站点会提示管理员配置（`DISABLE_AUTH=1` 时不需要） |
| `PROXY_SECRET` | 否 | 会话/代理签名密钥；不设置时从 PASSWORD 派生（多实例部署建议显式设置） |
| `DEFAULT_SOURCES` | 否 | 预置采集站（JSON 数组），用户端自动出现且默认勾选 |
| `REQUEST_TIMEOUT` | 否 | 代理上游的**两段等待上限**（毫秒），默认 8000：① 等响应头；② 响应体「无进展」（连续这么久一个字节都没收到）。**不是整条响应的总时长**——慢而持续吐字节的源（限速分片、大文件拖动）会完整下载完，0 字节悬挂仍会被切断。首包慢的采集站可调大（如 30000） |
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
| `DEBUG` | 否 | 上游 `.env.example` 里遗留的开关，**本仓库代码未读取**（设 `true` / `false` 都没有任何效果），保留只为与上游 `.env` 兼容 |
| `LIBRETV_IMAGE` | 否 | 仅 `docker-compose.yml` 使用（`image: ${LIBRETV_IMAGE:-ghcr.io/jeffrey-zhang/libretv:latest}`）。默认指向本仓库自己发布的镜像；不设置即拉 `latest`，需要固定版本时写 `ghcr.io/jeffrey-zhang/libretv:<版本>`（可用版本见 [Releases](https://github.com/jeffrey-zhang/LibreTV/releases)） |
