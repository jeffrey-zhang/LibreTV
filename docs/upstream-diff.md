# 相对上游的改动清单

本分支在 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) 的基础上做了哪些改动，逐文件列在这里。
功能层面的说明见 [README 的特色功能](../README.md#特色功能)。

规模：以 fork 起点（上游 `main` 的提交 `f1e98e9`，2026-12 同步）为基线，
`git diff --stat f1e98e9..HEAD | tail -1` 当前约 **133 个文件、+28988 / -2780 行**（数字随提交变动，以命令输出为准）。

> ⚠️ 这个数字**包含文档、架构图与测试**，不是纯产品代码量。想只看代码口径，用
> `git diff --stat f1e98e9..HEAD -- . ':(exclude)docs/*' ':(exclude)architecture.html' | tail -1` →
> **123 个文件、+21852 / -2780 行**（再排除 `*.md` 是 121 个文件、+20975 / -2625 行）。
> `docs/` 下的分析与评审报告、`architecture.html`、`README.md` 的体量都不小，引用总量时请说明口径，
> 别让读者以为是产品代码。
>
> 基线提交号只用于复现统计口径，**不代表本分支的版本号**（本分支用独立版本线，见 [docs/releasing.md](./releasing.md)）。

---

## 新增文件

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
| `src/lib/process-info.ts` | 进程启动时刻 / 运行时长（挂在 `globalThis`，跨路由 bundle 一致；启动时由 `src/instrumentation.ts` 预置，保证是真正的进程启动时刻而非首次查询时刻），供 `/api/status` 的 `startedAt` / `uptimeSeconds` 使用 |
| `deploy/start.sh` | 启动脚本模板（读 `.env` → 单实例保护 → `exec node server.js`），部署时复制到程序目录根下 |
| `deploy/com.libretv.server.plist` | launchd 用户代理模板（`RunAtLoad` + `KeepAlive`，日志写 `logs/libretv.{out,err}.log`），`__APP_DIR__` 占位符替换后放到 `~/Library/LaunchAgents/` |
| `scripts/release.mjs` | 版本号计算 + CHANGELOG 生成 + release notes 产出（见 [docs/releasing.md](./releasing.md)） |
| `.github/workflows/release.yml` | 发布主流程（push `main` 自动出包 + 建 Release） |
| `.github/workflows/ci.yml` | push / PR 的 typecheck + lint + test（Node 22/24/26 矩阵） |
| `.github/workflows/sync-upstream.yml` | 每天自动同步上游 |
| `CHANGELOG.md` | 变更记录 |
| `docs/releasing.md` | 版本规则与发布流程 |
| `docs/configuration.md` | 完整环境变量表 |
| `docs/operations.md` | 部署运维细节 |
| `docs/upstream-diff.md` | 本文件 |

## 修改的上游文件

| 文件 | 改动 | 行数（`git diff --numstat`） |
| --- | --- | --- |
| `src/lib/proxy-handlers.ts` | 代理层接入服务端缓存（命中直返、未命中边下发边攒、singleflight）、无进展看门狗、`Cache-Control` 分档、m3u8 触发预取、TVBox 口令放行 | +432 / -27 |
| `src/lib/hls-loader.ts` | cache-first loader，命中本地缓存直接合成响应（用真实 costMs 合成 stats 防 ABR 误判） | +174 / -16 |
| `src/lib/video-prefetcher.ts` | 在途分片去重、缺片插队并中止一个在途任务、卡顿让出带宽 | +135 / -12 |
| `src/app/watch/page.tsx` | 点播 m3u8 默认包装为本站代理；「回到发现页」入口 | +138 / -5 |
| `src/components/player-shell.tsx` | 直连 ↔ 代理链路切换 | +91 / -20 |
| `src/lib/ssrf.ts` | 新增 `createSSRFAgent` 连接池（strict / allowPrivate / proxy 三池隔离），保留逐跳 SSRF 校验 | +75 / -9 |
| `src/app/api/status/route.ts` | `serverCache`（含图片桶）/ `serverWarm` / `discoverWarm` / `startedAt` / `uptimeSeconds` / `tvboxApi` 字段，未授权时收敛 | +58 / -7 |
| `src/lib/m3u8.ts` | 新增 `shouldProxyVodUrl` / `toServerProxyUrl` / `unwrapServerProxyUrl` | +29 / -0 |
| `src/app/globals.css` | 宽屏自适应 | +26 / -0 |
| `src/components/source-manager.tsx` | 缓存下载并发设置 | +24 / -1 |
| `src/lib/video-cache.ts` | 缓存并发数可配（默认 6、上限 6） | +22 / -0 |
| `src/components/header.tsx` | 顶栏与手机菜单新增「点播」入口（指向 `/discover.html`） | +15 / -0 |
| `src/lib/auth.ts` | `DISABLE_AUTH=1` 免密开关 | +10 / -1 |
| `src/app/layout.tsx` | `<head>` 加载 `/ltv-extra.js` | +2 / -0 |

## 新增 / 修改的测试

当前规模：**1024 个用例 / 73 个测试文件**（`npx vitest run` 可复核；含 `src/**` 下全部 `*.test.ts`）。

| 文件 | 说明 |
| --- | --- |
| `src/lib/segment-cache.test.ts` | 缓存读写、TTL、LRU 淘汰、两桶隔离 |
| `src/lib/segment-warmer.test.ts` | 播放列表解析、会话窗口推进 |
| `src/lib/aggregate.test.ts` | 同名合并、分类映射、软死线部分结果 |
| `src/app/api/tvbox/cms/route.test.ts` | `ac=list` / `ac=class` / `wd=` / `ac=detail&ids=` 各分支（含「带 `ac` 不带 `ids` 按列表处理」） |
| `src/app/api/discover/list/route.partial.test.ts` | 部分结果响应头 `X-Cache-Partial: 1` 与 `partial` 字段 |
| `src/lib/proxy-handlers.test.ts`、`src/lib/qa-proxy-adversarial.test.ts` | 代理流式与溢出边界（32MB tee 上限、content-length 谎报）、超时看门狗（慢而持续吐字节不被切断 / 静默悬挂必须中止）、写流错误 |
| `src/lib/fetch-utils.test.ts` | 无进展看门狗语义（`REQUEST_TIMEOUT` 不再掐断慢而健康的下载） |
| `src/lib/qa-discover-gen.test.ts` | 发现页缓存代次令牌（源集合变更即失效，旧代次结果不得回填） |
| `src/lib/qa-aggregate-deadline.test.ts`、`src/lib/qa-aggregate-partial.test.ts` | 软死线到点返回已收集结果、partial TTL ≤ 20 秒、不覆盖完整缓存 |
| `src/lib/host-gate.test.ts`、`src/lib/qa-host-gate-adversarial.test.ts` | host 闸门跨实例（多 bundle 共享同一份配额） |
| `src/lib/qa-segment-cache-adversarial.test.ts` | 缓存上限压测（超限即淘汰到位、并发扫描互斥、写流错误不产生半截文件） |
| `src/lib/qa-warm-sessions.test.ts` | 预取会话软顶 4 / 硬顶 8 的淘汰策略 |
| `src/lib/process-info.test.ts` | 进程启动时刻 / 运行时长：ISO 格式、幂等（连续调用同值）、跨 bundle 一致、非法槽位重新初始化、非负整数、随时递增、时钟回拨不返回负数 |
| `src/lib/video-prefetcher.test.ts`、`src/lib/m3u8.test.ts` | 在途去重、代理地址包装与还原 |

---

## 保留的兼容脚本

`deploy/standalone/*`（`disable-auth.sh`、`apply-ui-patch.sh`、`apply-nav-patch.sh`、`apply-extra-script-patch.sh`）
是给「用**上游**预构建包部署」的场景打 UI / 免密补丁用的：上游包的编译产物里没有本分支的源码改动。

本仓库现在自己发布 standalone 包（由 `.github/workflows/release.yml` 从本分支源码构建，**已包含全部服务端功能**），
所以正常部署不再需要这些补丁脚本；它们保留给仍在使用上游包的人。详见 [README 的快速开始](../README.md#快速开始)。
