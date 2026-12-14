# 同类缺陷系统排查 · 修复结果报告

- 日期：2026-12-15
- 提交：`708dc97`（修复）+ `5f4c320`（部署脚本）
- 部署：本机 8080，`BUILD_ID = YKk594YiW7i-nhF_PEcxu`
- 测试基线：**939 → 1013 例**（64 → 72 文件），全绿
- 复核证据：`docs/defect-audit-verify.md`（架构师逐条代码取证）

---

## 0. 结论摘要

排查起点是「与已修复问题同类或相关」的潜在缺陷，而不是泛化的代码审查。共 11 条候选 + 复核中新发现 11 条，
逐条用代码路径推演、失败用例、生产构建实测三种手段验证后：

- **确认并修复 16 项**（含 1 项测试脆弱、1 项部署脚本缺陷、1 项构建产物泄漏）
- **否决 4 项误报**（C5 / C7 / N1 / C9），其中 3 项是我自己提的假设，被证据推翻
- **撤回 2 项**（QA 的 P3-1 竞态、P2 的「30/30 确定性复现」——后者实为断言写早，非产品缺陷）
- **接受风险 2 项**（N7 并发记账漂移、P3-2 分片路径未链 `req.signal`，均为存量且自愈）

一个必须纠正的前提：**「Next 按路由分入口打包 → 每个路由一份模块实例」在生产构建里不成立。**
实测同一编译层内所有 `route.js` 共用同一模块 registry；真正重复的是**跨编译层**（app 层 vs instrumentation 层），
同一源文件被赋予两个模块 id。这解释了此前那批 `globalThis` 修复为什么真实有效，也决定了 C5/C7 的误报判定。

---

## 1. P0：直接影响播放与进程存活

### 1.1 超过 32MB 的响应被截断后当成完整文件写入缓存

- **位置**：`src/lib/proxy-handlers.ts` `streamAndCacheSegment`
- **关联**：与「缓存记账/边界判定失真」同族——上一轮修的是「超限不淘汰」，这一轮是「边界判定恒真」。
- **描述**：`if (total + value.byteLength <= MAX_TEE_BYTES) { chunks.push(value); total += value.byteLength; }`
  把 `total` 永久钳制在 ≤32MB，于是 `done` 分支的 `total <= MAX_TEE_BYTES` **恒真**，溢出永远识别不出来。
  `putCachedSegment` 的单条上限比较是 `>`，32MB 恰好放行，第二道闸门也拦不住。
- **验证**：mock 上游注入 100MB 流 → 客户端收满 `104,857,600` 字节，缓存落盘 `33,554,432` 字节；
  二次请求 `X-Cache: HIT` + `Content-Length: 33,554,432`（只有 1/3 内容，且 72h 内不自愈）。
  边界反向验证：恰好 32MB 仍缓存、32MB+1 不缓存、`content-length` 谎报（头 10MB 实吐 40MB）被 `overflowed` 兜住。
- **影响**：直链 mp4 / 超大 `.m4s` 二次播放中断；内存侧溢出后仍持有 32MB 直到流结束（100MB@250KB/s ≈ 400s 常驻）。
- **修复**：`content-length` 头阶段预判 + `overflowed` 标记；溢出即 `chunks.length = 0; total = 0`（保持
  `total === chunks 字节和` 的不变量，否则 `Buffer.concat` 抛 `RangeError`），数据照常下发给客户端；
  `putCachedSegment` 增加可选 `expectedBytes` 作最后一道保险。
- **风险**：低。溢出后只是「不缓存」，不影响播放；正常分片路径零行为变化。
- **批准**：✅ 已修（T1）。

### 1.2 通用透传仍是整链 8s 超时（已修缺陷的同类残留）

- **位置**：`src/lib/proxy-handlers.ts` `handleProxyRequest` 通用分支
- **关联**：与上一轮修的「`AbortSignal.timeout` 拿到响应头后不清除、掐断的是 body」**完全同类**，
  当时只修了分片流式路径，通用路径原样保留。
- **验证**：`REQUEST_TIMEOUT=1500` + 23MB 公开 mp4，带 `Range` → `206`，**1.511s 被切断，只发出 358,948 字节**。
  生产错误日志里找到直接证据：`failed to pipe response` 出现 **20 次**、`aborted due to timeout` **24 次**。
- **影响**：拖动进度条（Range）拉大文件被切断 → 播放器报错/黑屏；直链 mp4 播到 8s 断流；
  两台设备同看一集时，后加入的 singleflight follower 等 leader 2.5s 未果会落回这条 8s 路径，同样被切断。
- **修复**：新增 `fetch-utils.watchBodyProgress()`（头超时 + 响应体无进展看门狗，`kick/stop` 幂等、定时器 `unref`）；
  通用分支改 `headerTimeoutMs` 限响应头 + body 逐块 `kick()`；`req.signal` 链入同一 controller（客户端断开即中止上游）；
  `REQUEST_TIMEOUT` 由模块常量改为 `proxyTimeoutMs()` 现读。`m3u8-downloader.ts`（浏览器端）就地实现等价看门狗。
- **风险**：中→低。重试循环每跳新建 controller，只有成功那一跳接管看门狗（已用「第 1 跳 reject、第 2 跳成功」验证）；
  m3u8 文本读取保留整链死线并注释说明例外（文本极小，不存在「切断大文件」问题）。
- **批准**：✅ 已修（T2）。

### 1.3 缓存写流没有 `'error'` 监听 → 磁盘满时整进程退出

- **位置**：`src/lib/segment-cache.ts` `putCachedSegmentFromStream`
- **关联**：与「void 异步吞错 / 稳定性」同族。
- **验证**：`createWriteStream` 后只有 `write/once('drain')/end(cb)`，`end(cb)` 的 cb 只覆盖 `finish`，
  接不住 open/write 阶段的 error。用 `chmod 555` 制造 EACCES 复刻同写法 → `uncaughtException`，`exit=7`；
  补 `ws.on('error')` 后进程存活。另外 `drain` 等待在流被销毁后永不到来 → 永久挂起。
- **影响**：磁盘满/权限/路径消失时**整进程退出**（`docker-compose` 是 `restart: unless-stopped` →
  表现为「全站用户一起掉线数秒 + 预热与内存缓存全丢」）。预取器 24 路并发写放大了命中概率。
- **修复**：常驻 `ws.on('error')` 记录错误；`drain` 等待同时监听 `error`；所有失败路径 `destroy` + 清 `.tmp`；
  函数改为**永不抛出**（调用方是后台预取，没人接得住）。
- **风险**：低。错误路径只多一条 `console.warn`。
- **批准**：✅ 已修（T3）。

---

## 2. P1：用户可见

### 2.1 切分类后显示上一个分类的内容（且无法自愈）

- **位置**：`public/discover.html` `load()` / `reset()` / `selectCat()`
- **关联**：上一轮遗留的 P1 项（「`if (state.loading) return` 静默丢请求」），本质是客户端竞态。
- **验证**：`selectCat()` 先 `reset()`（清空 grid 与 `state.items`）再 `load()`；此时上一请求在途，
  `load()` 直接 return，旧请求 resolve 后把**旧分类**条目 `renderAppend` 进已清空的 grid，
  且 `state.seen` 被旧数据污染 → 新分类的真实条目被误去重，切回去也不自愈。
  QA 用 `node:vm` 真跑 `discover.html`：乱序返回 3 次切分类 → 最终只渲染最后一代、`seen` 键数正确、
  `saveState` 落的是最后一代的 `cat`。**变异测试**：把 gen 逻辑回退成旧代码 → 同一套用例 4/5 变红。
- **影响**：用户点分类看到错内容，误以为「分类没数据」。
- **修复**：`state.gen` 代次令牌 —— `reset()` 自增并作废在途请求；`load()` 捕获代次，过期响应
  不碰 DOM/`seen`/`done`/状态栏/`saveState`；`loading` 只由当前代释放；同代内仍防抖。
  `selectCat` 早退条件改为「同分类且已有内容且已到底」，保证卡住/失败后再点能自愈。
- **风险**：低。ES5 风格保持一致，无构建步骤、无外部依赖。
- **批准**：✅ 已修（T4）。

### 2.2 软死线的部分结果继承预热的长 TTL

- **位置**：`src/lib/aggregate.ts` / `src/lib/aggregate-cache.ts` / 两个路由 / `warm-discover.ts`
- **关联**：上一轮遗留的 P2（「软死线部分结果不写长 TTL」），本质是内容新鲜度与缓存 TTL 的耦合。
- **验证**：`aggregateList` 软死线到点即返回已收集的部分结果，调用方无法区分「完整/部分」；
  `writeCache` 的 `effectiveTtl = Math.max(ttlMs, remaining)` 会让部分结果**继承预热写入的 1800s**
  → 分类页可能 30 分钟只有残缺内容。实测：partial 结果 18s 内 HIT、21s MISS；已存在完整条目时 partial 不覆盖。
- **影响**：慢源抖动一次，分类页半小时内容残缺。
- **修复**：`aggregateList` 返回可选 `partial`（只在「软死线到点且 `all` 未完成且条目够」时置位，
  用 race 胜者精确判定，避免同拍 settle 的误标）；`writeCache` 对 partial 用 `min(ttl, 20s)` 且
  **不覆盖已有完整条目**、不参与 `Math.max(prev.remaining)`；两个路由加 `X-Cache-Partial: 1` + JSON `partial: true`
  （TVBox 忽略未知字段，协议字段一个没动）；预热把 partial 计为失败；到点同时 `abort` 仍在跑的 pipeline
  （原实现只是「不等」，慢源继续跑满 9s，白占 host 名额）。
- **风险**：中→低。`partial` 是可选字段，`aggregateList` 的 `signal` 是可选参数，现有调用点零改动。
- **批准**：✅ 已修（T5）。

---

## 3. P2：资源、一致性与可观测性

### 3.1 `host-gate` 的闸门表跨编译层各一份 → 同一 host 实际 6 并发
- **位置**：`src/lib/host-gate.ts` ｜ **关联**：与已修「模块级状态跨编译层」同类
- **验证**：`instrumentation`（预热）与路由层是两个编译层，同一源文件被编译成两份（模块 id 46342 / 9887），
  模块级 `Map` 因此是两份 → 「同一 host 最多 3 个在途」变成 3+3=6。用 `vi.resetModules()` 造两个实例验证：
  A 占满 3 名额后 B 拿不到名额；释放 1 个 B 立即拿到。
- **影响**：预热轮与用户请求同时打同一个弱源时并发翻倍，正是闸门注释想避免的场景。
- **修复**：闸门表挂 `globalThis` + `Symbol.for`；`active` 与 `waiters` 必须同对象（否则唤醒跨实例会泄漏名额）。
- **风险**：低 ｜ **批准**：✅ 已修（T6）

### 3.2 「全局按 host 限并发」被两处链路绕过
- **位置**：`src/lib/source-rank.ts` 探测、`src/lib/aggregate.ts` `aggregateDetail`
- **关联**：3.1 的同类遗漏点（列表路径过了闸门，详情/择优没走）
- **验证**：`/api/quality` 的深探测过了 `withHostLimit`，但 `source-rank` 的轻量探测与 `aggregateDetail` 直接
  `fetchUpstream` —— 而详情/择优是「每次开影片都会走」的链路，`PROBE_CONCURRENCY=3` 只是单请求内限制。
- **修复**：两处各包 `withHostLimit`。**注意**：限流键用 `source.url`（采集源域）而非最终 CDN 域，这是有意取舍——
  若按 CDN 域限，7 条 m3u8 落在同一 CDN 上会被串成 3 轮，3s 预算内必然有源探不完 → 被标「未探测」排到已知清晰度之后 →
  择优质量下降，等于用播放体验换一个很弱的防护。
- **风险**：低（实测无死锁、无名额泄漏）｜ **批准**：✅ 已修（T6）

### 3.3 HIT 路径把整片读进内存再复制一份
- **位置**：`src/lib/proxy-handlers.ts` `cachedResponse` ｜ **关联**：与已修「写入流式化」同类——读取没跟上
- **验证**：`new Uint8Array(data)` 对 Node Buffer 是**内容拷贝**，单次 32MB HIT 峰值 ≈ 64MB，6 路并发 ≈ 384MB
  （512MB 容器 OOM）。改为 `(buffer, byteOffset, byteLength)` 零拷贝视图后，MISS/落盘/HIT 三者 `Buffer.compare === 0`，
  连续 3 次 HIT 一致，池化小 Buffer（8 字节）不错位。
- **风险**：低（视图构造不复制内存；`byteOffset` 必须带上，小 Buffer 可能来自共享池化 ArrayBuffer）｜ **批准**：✅ 已修（T7）

### 3.4 并发扫描互相覆盖记账 → 淘汰被跳过、桶停在超限状态
- **位置**：`src/lib/segment-cache.ts` `withScanAccounting` ｜ **关联**：与已修「淘汰失效 / 磁盘无限增长」同类
- **验证**：两个扫描并发进入都置 `scanning=true`；先完成者清零 `pendingBytes`；后完成者用**更早的磁盘快照**
  + 更小的 pending 写回 `totalBytes` → 记账偏小 → `evictIfNeeded` 读到 `total <= maxBytes` 就 `return`。
  负载型复现（`segment-cache.test.ts` 与重负载文件并跑）修前 8 次撞 3 次红，修后 8/8 绿；
  并发探针 20 轮全部 `accounted >= disk`，0 次低估。
- **生产可达路径**：`forceEvict()`（绕过防抖但曾绕过互斥）与 `/api/status` 的 `bucketStats`（T6 新接入）都会与链上淘汰并发。
- **修复**：`scanChain` 互斥链 + `scanDepth` 深度计数 + **排队前**同步置位 `scanning`（保证排队期写入仍走 `pendingBytes`）；
  `getGlobals()` 补旧形状归一化（缺 `scanChain`/`scanDepth` 时补默认值，避免热重载后 `.then` 抛）；
  `evictIfNeeded` 提前返回条件加 `&& !state.scanning`；写入完成且已超限时 `await` 淘汰落地（消除 3s 防抖空窗）。
- **风险**：中→低。超限时写路径会等一次目录扫描（自限速，正常写入不受影响）；无死锁（淘汰不依赖写者）。
- **批准**：✅ 已修

### 3.5 预取会话数失去硬上限
- **位置**：`src/lib/segment-warmer.ts` ｜ **关联**：与已修「并发上限」同类；**这条是我给的指令引入的回归**
- **验证**：为「别踢用户正在看的会话」改成「跳过 running>0 或 60s 内活动的」+「全都不可淘汰就放弃」之后，
  所有会话都活跃时会话数无上限：上游钉住不返回 + 连切 20 次 → 20 会话 × 6 路 = **120 路并发且继续增长**。
- **修复**：软顶 + 硬顶双阈值。软顶（4）只淘汰闲置会话以保护正在观看的；硬顶（8）**无条件**淘汰 `lastActive` 最小者，
  保证「切台狂点」不会把并发堆到几十路。实测 20 次切台后 `sessions = 8`、`detail.total` 只剩最新 8 个且都 `running>0`；
  软顶场景下 3 活跃 + 1 闲置，开第 5 个时淘汰的是闲置那个；被淘汰会话的 6 路在途请求在一个头超时窗口内收敛。
- **风险**：低 ｜ **批准**：✅ 已修

### 3.6 `/api/proxy` 把鉴权后的响应标成 `public`
- **位置**：`src/lib/proxy-handlers.ts` 三处 `Cache-Control` ｜ **关联**：与已修 `resolveCacheVisibility()` 同类（未覆盖到代理）
- **验证**：`/api/proxy` 本身要会话 cookie 或 `?t=` 口令才能过，却无条件 `public, max-age=3600`（图片 30 天）。
  口令部署实测：JSON → `private, max-age=3600` + `Vary: Cookie`；图片 → `public, max-age=2592000`；206 → `private`；
  免密部署 JSON → `public` 无 Vary。
- **影响**：部署在 CDN/反代后面时，A 用户的鉴权响应可能被共享缓存喂给 B 用户。
- **修复**：`proxyCachePolicy()` —— 媒体/图片保持 `public`（内容与用户无关），其余跟随 `resolveCacheVisibility()`，
  206 一律 `private`（选 private 而非 no-store：no-store 会让每次拖动都回源，正是本轮要修的场景）。
- **风险**：低。`.key` 分片是 `application/octet-stream`，口令部署下退化为 private —— 浏览器私有缓存与 TVBox 均不受影响。
- **批准**：✅ 已修（T6）

### 3.7 预取器的存在性检查污染 LRU
- **位置**：`src/lib/segment-cache.ts` `hasCachedSegment` ｜ **关联**：与已修「TTL 与 LRU 分离」同类
- **验证**：末尾 `utimes` 在预取器路径上被大量调用 → **没被观看过**的分片也被标成「最近使用」，
  淘汰时反而先踢掉真正很久没看的条目。加 `{ touch: false }` 后 mtime 前后一致，默认调用仍增大。
- **风险**：低 ｜ **批准**：✅ 已修（T6）

### 3.8 用量快照覆盖记账但未置 `scanning`
- **位置**：`src/lib/segment-cache.ts` `bucketStats` ｜ **关联**：与 3.4 同源
- **修复**：抽 `withScanAccounting()`，`rescanTotal` 与 `bucketStats` 共用同一套 scanning/pendingBytes 协议。
- **风险**：低 ｜ **批准**：✅ 已修（T6）

### 3.9 写入失败时删掉并发写者刚写的 `.meta` → 条目永不过期
- **位置**：`src/lib/segment-cache.ts` `putCachedSegment` ｜ **关联**：与已修「TTL 判定失真」同类
- **验证**：`metaFile` 是按 URL 派生的**共享文件名**；A 写完 meta 后 rename 失败，catch 里 `unlink(metaFile)`
  会删掉 B 刚写好的 meta → B 的正文变成「有正文、无 meta」，而 `getCachedSegment` 对无 meta 条目不判 TTL
  → 该条目退化成「永不过期」（实测 TTL=1ms 且过期 30ms 仍命中）。
- **修复**：`dropMetaIfOrphaned()` —— 先读回 meta 用「writtenAt + bytes」确认是本次那份，且只在**最终正文不存在**时才删。
  两个写入函数同改。
- **风险**：低。最坏留下一个 `writtenAt` 偏新的 meta（TTL 轻微延长），远好于永不过期。
- **批准**：✅ 已修（T3）

### 3.10 运行时缓存被打进构建产物 / Docker 镜像（部署准备阶段发现）
- **位置**：`next.config.ts` + `.dockerignore` ｜ **关联**：与此前「`.cache/segments` 被打进部署包」**完全同类**，只是量级从 2MB 变成 487MB
- **验证**：仓库 `.cache/segments` = 409MB；`DOCKER_BUILD=1 npm run build` 后 `.next/standalone/.cache` = **487MB / 1215 文件**；
  `Dockerfile` 是 `COPY . .` + `COPY --from=builder /app/.next/standalone ./` → 镜像凭空多约 400MB，且带着**构建机的陈旧分片**
  （`SERVER_CACHE_DIR` 默认就是 `process.cwd()/.cache/segments`）。`deploy-local.sh` 只拷 `server.js/package.json/.next/node_modules`，所以本机部署一直没暴露这个问题。
- **修复**：`.dockerignore` 排除 `.cache` + `outputFileTracingExcludes: { '*': ['./.cache/**'] }`。
  **实测 `.next/standalone` 从 557M 降到 70M**，`.cache` 彻底不进产物，且 `node_modules/public/server.js/.next` 一个都没被误排除（用 standalone 本体起服务验证 `/api/status` 与 `ac=class` 均 200）。
- **风险**：低 ｜ **批准**：✅ 已修

### 3.11 部署脚本参数解析顺序错误
- **位置**：`scripts/deploy-local.sh` ｜ **关联**：部署链路自身
- **验证**：`bash scripts/deploy-local.sh --no-build` → `错误：目标目录不存在：--no-build`（脚本先把 `$1` 当目录、后才解析 flag，与自己的帮助文本矛盾）。
- **修复**：先解析参数收集位置参数再取 `APP_DIR`；未知 `-` 开头参数报错退出 2；帮助块改 `2,/^$/p` 范围。
- **风险**：低 ｜ **批准**：✅ 已修

### 3.12 flaky 用例：把 TTL 设成 20ms 再立刻读
- **位置**：`src/lib/segment-cache.test.ts`
- **验证**：20ms TTL + 真实磁盘写入延迟，重复跑 3 次出现 1 次失败（基线「939 全绿」其实不成立）。
- **修复**：TTL 20ms → 200ms、`sleep` 60 → 350ms，语义不变。改后连跑多次稳定。
- **批准**：✅ 已修

---

## 4. 已否决 / 撤回 / 接受风险（避免重复排查）

| 项 | 判定 | 理由 |
|---|---|---|
| C5 `segment-warmer` 三个 Map 未挂 globalThis | **误报** | 同一编译层内模块 id 唯一，`/api/proxy` 建的会话 `/api/status` 看得见（实测 `sessions:1`） |
| C7 `source-rank` 的 `inflight` | **误报** | 两个引用路由内联同一模块 id；且 `quality-cache` 底层是已 globalThis 化的 `fetch-utils`，缓存本来就共享，只有 in-flight 合并受影响 |
| N1 `segment-cache` 淘汰定时器「分家」 | **误报（我否的）** | `getGlobals()` 用 `Symbol.for` 读同一个 `globalThis` 对象，两份模块实例共享同一状态；模块 id 不同 ≠ 状态对象不同 |
| C9 `bl-catalog` 模块级 cache | **无收益** | 两份各 27KB / 66 条，改它只增加 diff 面积 |
| P3-1 软死线 `settled` 同拍误标 | **QA 撤回** | `settled` 就在产出 `all` 的同一个 `.then` 里置位，旧代码不存在该竞态 |
| P2「30/30 确定性复现」 | **QA 撤回** | 断言写成「`Promise.all` 一返回就量磁盘」，而淘汰排在 `evictChain` 上还没跑（`immediate=1200 / 60ms 后=600`）；已把「断言不能写早」写进用例注释 |
| N7 并发写记账漂移 | **接受风险** | 每次淘汰都强制重扫自愈，改动风险大于收益 |
| P3-2 分片路径未链 `req.signal` | **接受风险（存量）** | 对比 `git show HEAD:` 同一函数确认非本轮回归；影响仅「断开后多占 15s 一条连接」，已有 `reader.cancel()` 兜底 |

---

## 5. 部署与手动验证

### 5.1 部署事实
| 项 | 值 |
|---|---|
| 生产实例 | PID 46783，监听 8080 |
| BUILD_ID | `YKk594YiW7i-nhF_PEcxu`（与仓库 `.next/BUILD_ID` 一致） |
| 提交 | `708dc97` + `5f4c320`，已推 `origin/main` |
| 备份 | `~/Applications/LibreTV.bak-<时间戳>` |
| 缓存 | 分片 3827 文件 / 2.44GB（上限 5GB）；图片 140 文件 / 5.8MB（上限 512MB）——**部署未清缓存** |
| 预热 | 新进程首轮 10/10 成功 |

### 5.2 逐条验证方法（建议按序）

```bash
BASE=http://127.0.0.1:8080

# ① 1.1 截断缓存：找一集未播过的分片，两次请求应 MISS → HIT 且字节一致
#    （最省事的做法：随便播一集新剧，DevTools 里看 /api/proxy 的 X-Cache 与 Content-Length）

# ② 1.2 整链超时：慢源拖动不再 8s 断流
#    播一个直链 mp4 或长剧集，拖到 80% 位置，观察是否黑屏/报错（旧版会在 8s 后 failed to pipe response）
#    可看日志：grep -c "failed to pipe response" ~/Applications/LibreTV/logs/libretv.err.log（部署后应不再增长）

# ③ 1.3 写流崩溃：磁盘写满/只读时进程不应退出（需构造，风险较高，建议跳过）

# ④ 2.1 切分类：Slow 3G 下连点 5 个不同分类，最终只显示最后一个分类的内容
#    DevTools Network 应看到每个分类各一次请求；不得出现「B 的标题 + A 的内容」

# ⑤ 2.2 部分结果：curl -sI "$BASE/api/tvbox/cms?t=movie&pg=1" | grep -i x-cache-partial
#    正常应无该头；只有慢源抖动那一次会带 1

# ⑥ 3.1/3.2 闸门：curl "$BASE/api/tvbox/cms?ac=class" | python3 -c "import json,sys;print(len(json.load(sys.stdin)['class']))"  # 92

# ⑦ 3.3 零拷贝：同一封面两次请求，md5 必须一致
curl -s "$BASE/api/proxy?url=<封面URL>" | md5

# ⑧ 3.5 会话上限：连点 20 次切台后
curl -s "$BASE/api/status" | python3 -c "import json,sys;print(json.load(sys.stdin)['serverWarm']['sessions'])"  # ≤ 8

# ⑨ 3.6 可见性：口令部署下非媒体响应应为 private
curl -sI "$BASE/api/proxy?url=<某个json地址>" | grep -i cache-control

# ⑩ 3.10 构建卫生
du -sh .next/standalone   # 应为 70M 量级，且 ls .next/standalone/.cache 不存在
```

### 5.3 回归红线（已在本轮实测通过，改动后每次都要复核）
1. `?wd=xxx&ac=detail`（带 `ac` 不带 `ids`）必须走**列表**分支 —— 实测 `list=31`、无 `vod_play_url`
2. `?ac=class` 纯分类 —— 实测 `class=92`、无 `list`
3. `?t=movie&pg=1` 分类内容 —— 实测 `list=60`、`pagecount=391`
4. `?ac=detail&ids=<聚合id>` 多线路 —— 实测 `play_from=360资源`、首集地址指向本站 `/api/tvbox/play`
5. 带 `Range` 的请求不读写缓存 —— 实测 `206` + 无 `X-Cache` + 不新增缓存文件

---

## 6. 改动文件清单

产品代码（14）：`public/discover.html`、`next.config.ts`、`.dockerignore`、`scripts/deploy-local.sh`、
`src/app/api/discover/list/route.ts`、`src/app/api/tvbox/cms/route.ts`、`src/app/api/tvbox/play/route.ts`、
`src/lib/aggregate.ts`、`src/lib/aggregate-cache.ts`、`src/lib/config.ts`、`src/lib/fetch-utils.ts`、
`src/lib/host-gate.ts`、`src/lib/m3u8-downloader.ts`、`src/lib/proxy-handlers.ts`、`src/lib/segment-cache.ts`、
`src/lib/segment-warmer.ts`、`src/lib/source-rank.ts`、`src/lib/warm-discover.ts`

测试（8 个新文件 + 6 个扩充）：`src/lib/qa-*.test.ts`（7 个对抗性用例）、
`src/app/api/discover/list/route.partial.test.ts`，以及 `segment-cache/aggregate/aggregate-cache/fetch-utils/host-gate/proxy-handlers` 的既有用例扩充。

文档：`docs/defect-audit-verify.md`（架构师复核证据）、本报告。
