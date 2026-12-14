# 缺陷复核报告（独立验证版）

> 复核人：高见远（架构师） · 对象：`LibreTV-fork` @ `e9a1912` · 方法：代码逐行推演 + 生产构建产物取证 + 可复现实验（vitest / node 脚本 / `next start` 实测）
> 源码未做任何修改；临时脚本已删除；工作树干净（`.next` 已重新构建）。

---

## 0. 总表

| 编号 | 位置 | 判定 | 严重度 | 一句话结论 |
|---|---|---|---|---|
| C1 | `proxy-handlers.ts:312-346` | **CONFIRMED** | **高** | 溢出标记被 clamp 吃掉：100MB 响应的前 32MB 被当完整文件写入缓存，二次请求 HIT 返回 1/3 文件（实测 33,554,432 字节），且 72h 内自愈不了 |
| C2 | `proxy-handlers.ts:165-171` | **CONFIRMED** | **高** | 通用透传仍是整链 8s：实测 `REQUEST_TIMEOUT=1500` 时 Range 请求在 1.511s 被切断、只发出 358,948/23MB；拖动进度条与 mp4 代理回退路径全中 |
| C3 | `segment-cache.ts:632-655` | **CONFIRMED** | **高** | 写流无 `'error'` 监听：EISDIR/ENOSPC/EACCES 直接变成 `uncaughtException`（实测进程退出码 7）；`end(cb)` 接不住 |
| C4 | `discover.html:396-464` | **CONFIRMED** | **高** | `state.loading` 早退 + 旧响应回填 → 新分类标题下显示旧内容；且 `selectCat` 同分类早退导致**无法自愈** |
| C5 | `segment-warmer.ts:81-85` | **FALSE-POSITIVE**（生产） | 低 | 生产构建里 `/api/proxy` 建的会话 `/api/status` 看得见（实测 `sessions:1`），模块 id 39324 全仓仅一份 |
| C6 | `host-gate.ts:14` | **CONFIRMED**（机制需修正） | 中 | 不是"每路由一份"，而是**路由层 46342 / instrumentation 层 9887 两份** → 同一 host 实际并发 3+3=6 |
| C7 | `source-rank.ts:120` | **FALSE-POSITIVE** | — | 两个引用路由内联同一模块 id 3290 → 同一实例；且引用方是 `/api/tvbox/cms` 不是 `/api/quality` |
| C8 | `aggregate-cache.ts:252-261` | **CONFIRMED** | 中 | 软死线部分结果继承预热 1800s TTL → 分类页可能 30 分钟残缺，且调用方无从区分 |
| C9 | `bl-catalog.ts:39` | **CONFIRMED 但无价值** | 极低 | 确实两份（id 10670 / 9887），每份 27KB、66 行，改不改都行 |
| C10 | `segment-cache.ts:580-597` | **CONFIRMED** | 低 | 失败路径删的是**共享** meta 文件名；实测"有正文无 meta"的条目 TTL=1ms 仍永久命中 |
| C11 | `m3u8-downloader.ts:105` | **CONFIRMED** | 低 | 20s 整链 + 3 次重试 = 慢源上必然失败；但只影响离线下载 |

**关键纠正**：C5/C7 的判定前提（"Next 按路由分入口打包，每个路由一份模块实例"）**在生产构建中不成立**。真实规律见 §2.0——这决定了 C5/C6/C7/C9 的优先级，也解释了此前那批修复为什么"看起来有效"。

---

## 1. 逐条展开

### C1 · 32MB 截断内容被当完整文件写缓存 —— CONFIRMED（高）

**位置**：`src/lib/proxy-handlers.ts:311-346`；`src/lib/segment-cache.ts:573`

**推演**（三点全部成立）：

1. `pull()` 里 `if (total + value.byteLength <= MAX_TEE_BYTES) { chunks.push(value); total += value.byteLength; }`
   —— 超出时**既不 push 也不记账**，`total` 被永久 clamp 在 ≤ 32MB。于是 `done` 分支的
   `if (total > 0 && total <= MAX_TEE_BYTES && responseMatchesKind(...))` 中第二个条件恒真。
   **溢出永远无法被识别**，`total` 只代表"攒进去的部分"，却被当成"全部"。
2. `putCachedSegment` 的单条上限 `SEGMENT_MAX_ENTRY_BYTES = 32*1024*1024`，判定是
   `data.byteLength > bucket.maxEntryBytes` —— **恰好 32MB 放行**，第二道闸门形同虚设。
3. 入口条件 `if (!req.headers.get('range') && cacheKind)`：带 Range 不进缓存。真实暴露面 =
   **无 Range 且 >32MB 且扩展名命中 `ts|m4s|m4v|m4a|mp4|aac|key`**。

**实测**（`src/lib/__tmp_audit.test.ts`，mock `fetchWithSafeRedirects` 返回 100MB 流，真实走 `handleProxyRequest`）：

```
[C1] 首次响应 X-Cache = MISS 客户端收到字节 = 104857600
[C1] 缓存文件 = [ 'fa679f...d438.bin' ] 大小 = [ 33554432 ] （32MB = 33554432）
[C1] 二次请求 X-Cache = HIT Content-Length = 33554432 实际字节 = 33554432 （上游原始 = 104857600）
```

**影响（量化）**
- 客户端首访收全 100MB（正常）；缓存落 32MB 并被标记为"完整"。
- 二次访问（换设备 / 刷新 / 拖回开头 / 预取器重试）→ HIT 返回 `Content-Length: 33554432` 的 200，
  播放器在 32MB 处（≈ 该片源码率下 2~6 分钟）**卡死/解码错误**，且 `X-Cache: HIT` 说明它拿的就是"完整文件"。
- **不自愈**：条目 TTL 72h，LRU 只在容量压力下才淘汰 → 同一 URL 反复失败，直到 TTL 过期。
- 内存：溢出后 `chunks` 仍持有 32MB 直到整条流结束（100MB @ 250KB/s = 400s 常驻）；
  多路并发（多用户 mp4 / 大 m4s）叠加，512MB 容器有 OOM 风险（与 N2 同源）。

**暴露面判断**：浏览器/ExoPlayer/VLC 播 mp4 都带 Range，所以**常见路径不触发**；但以下会触发：
- 单文件 HLS（m3u8 里只有一个整集 `.ts/.mp4`，采集站常见），hls.js **不带 Range**；
- 4K/长切片源里 >32MB 的 `.m4s`；
- 电视端/TVBox 走 `/api/tvbox/play` → 分片经 `/api/proxy`（无 Range）；
- 任何 curl / 下载器直连 `/api/proxy`。
→ 属于"低频但一旦触发就是脏缓存"的**高严重度**问题。

**修复**（`streamAndCacheSegment`）
```ts
const declared = Number(response.headers.get('content-length') || '');
const teeAllowed = !(Number.isFinite(declared) && declared > MAX_TEE_BYTES); // 头阶段就放弃攒
let overflowed = false;
...
if (teeAllowed && !overflowed) {
  if (total + value.byteLength <= MAX_TEE_BYTES) { chunks.push(value); total += value.byteLength; }
  else { overflowed = true; chunks.length = 0; total = 0; }   // 立刻释放 32MB
}
...
if (done) {
  if (teeAllowed && !overflowed && total > 0 && responseMatchesKind(kind, response)) { /* putCachedSegment */ }
  else slot.finish();
}
```
边界：`content-length` 缺失/被 gzip 时不依赖它，靠 `overflowed`；`total === 0`（空响应）仍不写。
建议同时在 `putCachedSegment` 增加可选 `expectedBytes`（`data.byteLength !== expectedBytes` 直接放弃），
作为"调用方传了半截"的最后一道保险。
**验收**：上述测试保留为回归用例——100MB 响应**不得**产生任何 `.bin`；20MB 响应仍正常缓存并可 HIT。

---

### C2 · 通用透传仍是整链 8s 超时 —— CONFIRMED（高）

**位置**：`src/lib/proxy-handlers.ts:165-171`（`AbortSignal.timeout(TIMEOUT_MS)`，`TIMEOUT_MS` 默认 8000）

**机制实测**（`node` 复刻同写法，对"每 100ms 稳定吐 64KB 的健康慢源"发请求）：
```
[C2] 拿到响应头 @112ms status=200（响应头阶段成功）
[C2] 响应体中途被中断 @2006ms: TimeoutError（TIMEOUT_MS=2000）
```
计时器拿到响应头后**不清除**，到点掐断正在流动的 body —— 与已修复缺陷 #2 完全同型。

**路由级 A/B 实测**（`next start`，`REQUEST_TIMEOUT=1500`，目标 23MB 公开 mp4）：
```
--- A: 带 Range（通用透传路径） --- code=206 bytes=358948 time=1.511471
--- B: 不带 Range（分片缓存路径，30s 无进展看门狗） --- code=200 bytes=3551981 time=60.004（curl 自己超时，服务端仍在推流）
```
A 在 1.511s 精确停住，客户端收到一个**看起来正常结束的 206**（没有 content-length，浏览器只能当作网络错误）。

**谁会踩中**
1. **拖动进度条**：`if (!req.headers.get('range') && cacheKind)` → 任何 Range 请求都走这条路径。
   2MB 分片 @ 250KB/s 正好 8s，大于 2MB 的 Range 必然被切。
2. **mp4 直链走代理**：`player-shell.tsx:449` 直连遇 CORS/防盗链 → 改走 `/api/proxy`，
   而 `<video>` 对 mp4 **永远带 Range** → 每个请求都被 8s 截断 → 播放器反复报错/重试。
3. **非缓存扩展名**（flv/mkv/avi/无扩展名直链）与 **JSON**：全部走这条 8s 路径。
4. **m3u8 文本**（`await response.text()` 在同一个 signal 下）：慢源上的大清单会被截断 → 解析失败（N12）。

**放大效应（新）**：`streamAndCacheSegment` 的 follower 只等 leader 2.5s，等不到就 `return null`
→ **回落到这条 8s 路径**。于是同一分片：leader 走"无进展看门狗"（慢源 25s 也能下完），
follower 走 8s 整链（下到 1.6MB 被切）。两台设备同看一集时，后加入者体验显著更差。

**修复**
- 通用路径改为与分片路径同一口径：`fetchWithSafeRedirects(url, {signal: controller.signal}, {headerTimeoutMs: HEADER_TIMEOUT_MS})`，
  body 用"无进展看门狗"包一层（`fetch-utils.ts` 新增 `watchBodyProgress(body, {idleMs, controller})`，
  每收到一块就续期，连续 `REQUEST_IDLE_TIMEOUT_MS`（建议 30s，可配）无字节才 abort）。
- `TIMEOUT_MS` 语义收窄为"响应头超时"，不再作用于 body；直播走 `/api/live/stream` 的既有逻辑不动。
- 顺带统一残留的同类写法：`/api/tvbox/play:42`（15s 整链）、`segment-warmer.ts:249`（15s 整链，变体清单）。
**验收**：`REQUEST_TIMEOUT=1500` 时，对"慢但持续有字节"的源发 Range 请求必须完整返回（不被 1.5s 切断）；
对"连上后 0 字节"的源必须在 idle 超时后 abort 并返回 502。

---

### C3 · `putCachedSegmentFromStream` 写流没有 'error' 监听 —— CONFIRMED（高）

**位置**：`src/lib/segment-cache.ts:632-655`

```ts
const ws = createWriteStream(tmpFile);      // ← 没有 ws.on('error', ...)
...
if (!ws.write(value)) { await new Promise<void>((r) => ws.once('drain', () => r())); }
await new Promise<void>((resolve, reject) => { ws.end((err) => (err ? reject(err) : resolve())); });
```

**实测**（复刻同写法，目标路径为目录 → EISDIR，等价 EACCES/ENOSPC 类写失败）：
```
[C3] uncaughtException 逃逸到进程级: EISDIR illegal operation on a directory
exit=7
```
`ws.end(cb)` **接不住** open 阶段与 write 阶段的 `'error'`（cb 只覆盖 finish 路径）。
补一个监听即消失：
```
[C3b] 有 error 监听 → 被捕获: EISDIR ；进程存活
[C3b] ws2 error: ENOSPC simulated ；进程存活
```

**影响**
- Node 里可写流 `emit('error')` 无人监听 = `uncaughtException`。本项目 `docker-compose.yml` 是
  `restart: unless-stopped`，所以是"**整进程退出 + 数秒后重启**"：正在播的所有用户连接断开、
  预取会话与内存缓存全丢、`instrumentation` 的预热定时器重建。
- 命中概率被并发放大：预取器默认 6 路（`SERVER_PREFETCH_CONCURRENCY`，注释里提到 24 路场景）×
  多会话，每次 `createWriteStream` 都是一个未受保护的文件句柄。
- 触发条件真实存在：磁盘满（`SERVER_CACHE_MAX_BYTES` 4GB 但磁盘更小）、`/app/.cache` 卷权限
  （Dockerfile 已专门为 EACCES 写过注释）、卷被卸载/删除。

**修复**
```ts
const ws = createWriteStream(tmpFile);
let wsErr: Error | null = null;
ws.on('error', (e) => { wsErr = e; });                     // 必须有监听，否则进程级崩溃
...
if (!ws.write(value)) {
  await new Promise<void>((resolve) => { ws.once('drain', resolve); ws.once('error', resolve); });
}
if (wsErr) throw wsErr;
await new Promise<void>((res, rej) => { ws.end((e) => (e ? rej(e) : res())); });
if (wsErr) throw wsErr;
```
边界：`drain` 等待必须同时监听 `error`，否则流被销毁后永远不 resolve（悬挂）。
catch 里已有 `ws.destroy()` + `unlink(tmp)`，保持。
**验收**：单测 mock `createWriteStream` 返回一个会 `emit('error')` 的 Writable →
`putCachedSegmentFromStream` 必须正常 resolve（不抛、不产生未捕获异常）、且不留 `.tmp/.bin/.meta`。

---

### C4 · `load()` 的 `if (state.loading) return` 导致切分类显示错内容 —— CONFIRMED（高）

**位置**：`public/discover.html:333-345`（`selectCat`/`reset`）、`396-464`（`load`）

时序（逐行推演，全部成立）：
1. 用户在分类 A 的请求在途（`state.loading = true`）；
2. 点分类 B → `selectCat`：`state.cat = 'B'` → `reset()` 清空 `grid`、`state.items`、`state.seen`、`state.done` → `load()`；
3. `load()` 第一行 `if (state.loading) return Promise.resolve();` —— **B 的请求根本没发**；
4. A 的响应回来 → `renderAppend(fresh)` 把 **A 的条目**追加进已清空的 grid，状态栏写"共 N 部"，
   `state.done` 按 A 的 `pageCount` 计算，`saveState()` 把 `cat:'B', page:1` 落盘；
5. 用户看到：**B 的标题 + A 的内容**，且 `state.seen` 被 A 的条目污染；
6. **无法自愈**：`selectCat` 开头 `if (state.cat === id) return;` —— 再点一次 B 直接返回；
   只能滚到底触发 `moreBtn`（`state.page += 1` → 拉 B 的第 2 页）或刷新页面。

**影响**：分类切换是发现页最高频交互，错内容会持续到用户主动翻页/刷新；`state.seen` 污染会让
后续 B 的真实条目被误去重（同名片直接消失）。属于"用户一眼可见"的体验缺陷。

**修复设计（请求代次 generation token）**
```js
function reset(){
  state.gen = (state.gen || 0) + 1;   // ① 作废所有在途请求
  state.loading = false;              // ② 在途请求不再拥有 UI
  state.page = 1; state.done = false; state.items = []; state.seen = {};
  grid.innerHTML = ''; ...
}
function load(forceRefresh){
  var gen = state.gen;                // ③ 捕获本次代次
  if (state.loading) return Promise.resolve();
  state.loading = true;
  ...
  return api(...)
    .then(function(data){
      if (gen !== state.gen) return -1;        // ④ 过期响应：不碰 DOM、不碰 state.seen
      ...renderAppend / setStatus / state.done...
      return fresh.length;
    })
    .catch(function(e){
      if (gen !== state.gen) return -1;        // ⑤ 过期请求的错误也不许写 UI
      ...
    })
    .then(function(r){
      if (gen === state.gen) { state.loading = false; saveState(); }   // ⑥ 只由"当前代"释放 loading
      return r;
    });
}
```
边界条件：
- 快速连点 A→B→C：三个请求并行，只有 C 的 `gen` 等于当前值，A/B 的响应被静默丢弃；
- 旧请求的收尾**不得**清 `state.loading`（否则与 C 的 `loading` 抢写，出现重复请求）；
- `saveState()` 只在当前代执行（否则会把 B 的 `cat` 配上 A 的 `page`）；
- 兜底：把 `selectCat` 的早退改成 `if (state.cat === id && !state.done && state.items.length) return;`，
  即使将来又出现"卡住"也能靠再点一次自愈；
- 时间档切换（`state.time`）与"重试"按钮同样走 `reset()+load()`，自动获得保护。

**验收**：DevTools 节流 Slow 3G，连续切 5 个分类 → 最终只显示第 5 个分类的内容，控制台无重复请求；
`state.seen` 只含第 5 个分类的键。

---

### C5 · `segment-warmer` 三个 Map 未挂 globalThis —— FALSE-POSITIVE（生产）

**先说结论**：`sessions/segmentIndex/warming` 确实是模块级（`segment-warmer.ts:81-85`），
但在**生产构建**里它们天然是同一份，`/api/status` 看得到 `/api/proxy` 建的会话。

**证据 1（运行时，`next start` 真实构建）**
```
GET /api/proxy?url=<public .m3u8>            → 200
GET /api/status → serverWarm = {"enabled":true,"concurrency":1,"sessions":1,
  "detail":[{"total":64,"playhead":0,"cursor":2,"done":0,"running":1}]}
```
sessions=1，且 `cursor` 在推进 —— 跨路由可见，**不是"恒为 0"**。

**证据 2（构建产物）**
- `.next/server/webpack-runtime.js` **全仓只有一份**；每个 `route.js` 都是
  `var b=require("../../../webpack-runtime.js"); b.C(a); b.X(0,[...,9324,...],()=>b(b.s=...))`
  —— 所有路由把模块**注册进同一个 registry**（`c.m[g]=d[g]`），实例缓存也在这份 runtime 的闭包里。
- `segment-warmer` 的模块 id 39324 只出现在 `chunks/9324.js`，而 `9324` 被
  `proxy`、`proxy/[url]`、`status`、`live/stream`、`live/stream/[url]`、`tvbox/play` **共同加载**。
  → 同一 id、同一 registry、同一实例。

**那为什么之前"预热成功但首访仍 MISS"是真的？** 见 §2.0：Next 有**两个编译层**
（app/route 层 与 instrumentation 层），跨层模块 id 不同 → 真有两份。`segment-warmer` 只被
route 层引用，所以它不受影响；受影响的是被 `instrumentation.ts` 间接拉进去的那些模块。

**残余风险（保留建议，但降级为 P2）**：`next dev`（每个入口独立编译）与多进程部署
（PM2 cluster / 多副本）下仍是两份。挂 globalThis 成本极低（3 个 Map → 1 个 `Symbol.for` 状态对象），
建议随 C6 一起改，保持"所有跨请求可变状态都挂 globalThis"的单一约定。
**验收**：dev 下 `/api/status` 也能看到 `sessions > 0`；`grep -c "new Map" segment-warmer.ts` 归零。

---

### C6 · `hostGates` 模块级 Map —— CONFIRMED（机制修正：2×，不是 3×N）

**位置**：`src/lib/host-gate.ts:14`

**证据（模块 id 取证）**：
```
app/api/quality/route.js      host-gate# 46342
app/api/search/route.js       host-gate# 46342
app/api/live/probe/route.js   host-gate# 46342
chunks/5476.js                host-gate# 46342      ← 路由层（discover/list、status、detail/rank、tvbox/cms 共用）
chunks/9887.js                host-gate# 9887       ← instrumentation 层（warm-discover → aggregate → host-gate）
```
→ 路由层一份（id 46342，**所有路由共用**）、instrumentation 层一份（被 scope hoisting 合并进 9887）。
放大倍数 = **2**：`withHostLimit` 的语义是"同一 host 最多 3 个在途"，实际可到 **6 个**。

**影响（量化）**：预热轮（`warmDiscoverCache`，每 30 分钟、并发 2 个分类、每分类 1 页 × 每站 3 个叶子）
在 instrumentation 层占 3 个名额，同一时刻用户请求在 route 层再占 3 个 → 同一弱采集站瞬时 6 并发。
对"限流型"源站，被 429/封 IP 的概率按并发线性上升；`README` 里"避免把弱源打挂"的设计意图被削掉一半。

**修复**：`hostGates` 挂 `globalThis`（`Symbol.for('libretv.host-gate.v1')`），其余逻辑不动。
边界：`waiters` 队列必须与 `active` 在同一个对象里（否则 `release` 唤醒会跨实例，出现名额泄漏）；
`hostGates.delete(host)` 的清理条件（`active === 0 && waiters 为空`）保持不变。
**验收**：单测并发 12 个同 host 请求，统计 `fn` 内的最大并发 = 3（跨两个模拟"层"时也是 3）。

---

### C7 · `source-rank` 的 `inflight` —— FALSE-POSITIVE

三点都不成立：
1. **引用方不是 `/api/quality`**：`rankSources` 只被 `/api/detail/rank:129` 与 `/api/tvbox/cms:139` 调用；
   `/api/quality` 用的是 `probeQuality`，且它的去重表 `inflight` 是**函数内局部 Map**（`quality/route.ts:80`），
   本来就是"单请求内去重"，不是模块级。
2. **两个路由是同一实例**：文本解析两份 `route.js` 内联的模块 id 都是 **3290** → 共享 registry → 同一份 `inflight`。
3. **缓存确实共享**：`quality-cache` 走 `fetch-utils.getCache`（已 globalThis 化），key 为
   `quality:<源地址>|<detail>|<影片id>`，两条路由口径一致 → 跨路由的重复探测在**缓存层**已经挡住；
   只剩"同一 key 在同一 1~3s 窗口内并发"这一窄缝。

**结论**：不需要改。若为了统一约定顺手挂 globalThis，收益≈0，不要计入修复收益。

---

### C8 · 软死线的部分结果按长 TTL 落盘 —— CONFIRMED（中）

**位置**：`src/lib/aggregate.ts:451-465`（软死线）、`src/lib/aggregate-cache.ts:252-261`（`writeCache`）

推演：
1. `Promise.race([all, deadline])` 到点返回，`collectedItems >= MIN_EARLY_ITEMS(12)` 时**不再等**
   （`aggregate.ts:462`），直接进入合并 → 返回**部分结果**，返回值里没有任何"部分"标记；
2. `aggregateListCached` 照常 `writeCache(key, value, ttlMs, ...)`；
3. `writeCache` 的 `effectiveTtl = Math.max(ttlMs, remaining)`（`:258-259`）—— 若该 key 上一条是预热写入的
   1800s，本次即使只请求 90s，也会**沿用 1800s**；预热自己写入时 `ttlSeconds=1800`（`warm-discover.ts:460`）；
4. 结果：一次"慢源抖动"产出的残缺列表，被钉在缓存里最长 **30 分钟**（`MAX_CACHE_TTL_SECONDS=3600`）。

**影响**：分类页/首屏在 30 分钟内只显示 7 个源里先到的 2~3 个源的条目（合并后条目数可能只有正常的 1/3），
且 `X-Cache: HIT` 让人误以为"缓存正常"。TVBox 端同样命中这份残缺缓存。

**附带问题（新，N5）**：软死线只是"不等"，**没有取消**未完成的 pipeline（无 AbortController）。
返回后这些请求继续跑（最长 `timeoutMs=9000`），结果写进一个没人读的 `collected` 数组 → 纯浪费上游带宽，
且与用户的下一次请求抢同一个 host 名额。

**修复设计（不破坏类型与 TVBox 协议）**
1. `aggregate.ts`：`aggregateList` 返回值加**可选**字段
   ```ts
   Promise<{ items: AggregatedItem[]; page: number; pageCount: number; partial?: boolean }>
   ```
   仅在"软死线命中且未 `await all`"时置 `partial: true`（`:462` 的 else 分支）。
   可选字段对现有调用方零影响（TVBox/discover 只解构 items/page/pageCount）。
2. `aggregate-cache.ts`：
   - `AggregateListResult` 加 `partial?: boolean`；`cloneResult` 复制该字段；
   - `writeCache(key, value, ttlMs, now)` 内部：
     ```ts
     const PARTIAL_TTL_CAP_MS = 20_000;
     if (value.partial) {
       store.set(key, { value: cloneResult(value), expiresAt: now + Math.min(ttlMs, PARTIAL_TTL_CAP_MS), storedAt: now });
       return;                                  // 注意：partial 分支不参与 Math.max(prev, ...)
     }
     ```
   - 返回体 `cache` 元信息加 `partial: boolean`（仅内部/响应头用，不进 TVBox JSON）。
3. 观测：`/api/discover/list` 与 `/api/tvbox/cms` 增加 `X-Cache-Partial: 1`（不动 `code/list` 协议字段）。
4. 预热路径：`warm-discover.ts:464` 的成功判定改为
   `if (result.items.length > 0 && !result.partial) lastSuccess++ else lastFailed++` 并把
   `'partial'` 记进 `lastErrors`（下一轮会重刷，因为 partial 只活 20s）。
5. 可选（P2）：给软死线加 AbortController，到点 `abort()` 未完成的 pipeline（`fetchUpstream` 已支持 signal 透传）。

**验收**：单测 mock 3 个源（1 个 10s 慢源、2 个 50ms 快源），`AGGREGATE_SOFT_DEADLINE_MS=200` →
返回 `partial: true`；随后读缓存命中但 `expiresAt - storedAt <= 20s`；预热轮把该页计为失败。

---

### C9 · `bl-catalog` 模块级 `let cache` —— CONFIRMED 但无修复价值

**位置**：`src/lib/bl-catalog.ts:39`。**体量实测**：`public/bl-catalog.json` = 27,042 字节 / 66 条。
**实例数**：路由层 id 10670、instrumentation 层 id 9887 → 两份，各 27KB + 66 个小对象，5 分钟重读一次文件。
**结论**：内存与 I/O 代价可忽略（<0.1ms / 27KB）。只在"统一约定"的意义上值得顺手挂 globalThis，
**不要为它单独排任务**。

---

### C10 · `putCachedSegment` 失败时删掉别人刚写的 meta —— CONFIRMED（低概率，影响"永不过期"）

**位置**：`src/lib/segment-cache.ts:593-597`（`putCachedSegment`）、`663-667`（`putCachedSegmentFromStream`）

```ts
await writeFile(metaFile, ...);  metaWritten = true;
await rename(tmpFile, finalFile);          // ← 这里失败（ENOSPC/EACCES/EXDEV）
...
} catch {
  if (tmpCreated) await unlink(tmpFile).catch(() => {});
  if (metaWritten) await unlink(metaFile).catch(() => {});   // ← metaFile 是"共享文件名"，不是"本次的"
}
```
两个并发写同一 URL：A 写 meta 后 rename 失败 → A 的 catch 删掉**B 刚写的 meta**（B 的正文已 rename 成功）
→ B 的条目变成"有正文、无 meta"。

**影响实测**（同一测试文件）：`[C10] TTL=1ms 且已过期 30ms，无 meta 的条目是否仍命中 = true`
→ `getCachedSegment` 对无 meta 条目**不做 TTL 判定**（`:263` 注释"兼容旧缓存"），条目退化为"永不过期"，
只能等 LRU 淘汰。概率极低（需要 rename 失败），后果是长期占位 + 内容陈旧。
`putCachedSegmentFromStream` 的注释说"只清理本次写出的 meta"，但 `metaFile` 是共享路径，
**注释与实现不符**，同样的问题存在。

**最小修复**（两处同改）
```ts
} catch {
  if (tmpCreated) await unlink(tmpFile).catch(() => {});
  if (metaWritten) {
    // 只有"最终正文不存在"或"正文大小恰好是本次写的字节数"时，meta 才可能是本次写的
    try {
      const info = await stat(finalFile);
      if (info.size === writtenBytes) await unlink(metaFile).catch(() => {});
    } catch { await unlink(metaFile).catch(() => {}); }
  }
}
```
（`putCachedSegment` 用 `data.byteLength`，流式版用 `written`。）
**验收**：单测构造"A 成功、B 的 rename 失败"（把 `finalFile` 换成目录触发 EISDIR）→ A 的 meta 必须存活。

---

### C11 · `m3u8-downloader` 20s 整链超时 —— CONFIRMED（低）

**位置**：`src/lib/m3u8-downloader.ts:19`（`SEGMENT_TIMEOUT_MS = 20_000`）、`:105`
```ts
const res = await fetch(url, { signal: AbortSignal.any([AbortSignal.timeout(SEGMENT_TIMEOUT_MS), signal]) });
return res.arrayBuffer();          // ← 计时器覆盖整个 body
```
**影响**：单分片 >20s 才下完即失败，`MAX_SEGMENT_RETRIES=3` 每次重头开始 → 5MB 分片在 200KB/s 源上
（25s）**必然失败**，最坏耗 4×20s+6s 退避 ≈ 86s 后报"下载失败"。只影响离线下载（在线播放走服务端，
已由 #2 的看门狗修好），且用户可换源。
**修复（低优先）**：与 C2 共用 `watchBodyProgress`——header 15s + body 无进展 20s；
或退一步把 `SEGMENT_TIMEOUT_MS` 提到 60s 并保留重试。
**验收**：mock 一个 25s 吐完 5MB 的源，下载任务必须成功。

---

## 2. 我新发现的问题

### 2.0 先纠正一个全局前提（影响 C5/C6/C7/C9 的定级）

"Next 按路由分入口打包 → 每个路由一份模块实例"在生产构建里**不成立**。真实规律：

- **同一编译层内**：所有路由共用 `.next/server/webpack-runtime.js` 的**同一份模块 registry**
  （`b.C(a)` 把各路由的模块合并进 `c.m`，实例缓存在 runtime 闭包里），模块 id 相同 → **只有一个实例**。
  所以"每个路由一份"的担心是多余的（C5/C7 由此被否）。
- **跨编译层**（`app` 层 vs `instrumentation` 层）：同一源文件被赋予**不同的模块 id** → **真的是两份**。
  实测受影响：`segment-cache`(61958 / 29385)、`fetch-utils`(2192 / 9887)、`aggregate.ts`(24687 / 9887)、
  `bl-catalog`(10670 / 9887)、`host-gate`(46342 / 9887)、`aggregate-cache`(94192 / 9887)、`warm-discover`(9887)。
- 已 globalThis 化的模块（aggregate-cache / segment-cache 的记账 / fetch-utils / source-store / live-cache / warm-discover）
  **恰好治好了这一类问题**——这解释了此前"预热成功但首访仍 MISS"（预热跑在 instrumentation 层、
  发现页读 app 层）与"2.35GB 超 2GB"（淘汰定时器在 instrumentation 层、写入记账在 app 层）为什么真实存在、
  又为什么修完就好了。**结论：globalThis 约定是对的，只是理由要改成"跨编译层/跨进程"，不是"跨路由"。**
- 仍未 globalThis 且真的被跨层引用的：`host-gate`（C6，有实际影响）、`bl-catalog`（C9，无影响）、
  `segment-cache` 的**非记账部分**（`timerStarted/evictChain/lastEvictMs` 各一份 → 见 N1）。

### N1 · `segment-cache` 跨层两份实例：淘汰定时器与写入记账分家（中）

`instrumentation.ts:28` 的 `startEvictTimer()` 拿到的是 **29385** 那一份（含它自己的
`buckets/evictChain/lastEvictMs/timerStarted`），而所有路由写入/记账用的是 **61958**。
后果：
- 两套 `lastEvictMs` 防抖 → 淘汰实际执行频率翻倍（每次都是 `readdir + stat 全目录`，1 万条目 ≈ 1 万次 syscall）；
- 两套 `totalBytes`：`/api/status`（路由层）报的数字与定时器（instrumentation 层）判定用的数字可能长期不一致，
  排查"为什么超限没淘汰"时会得到互相矛盾的证据；
- 幸运的是 `evictIfNeeded` 在 `totalBytes < 0` 或超限时会**强制重扫磁盘**，所以 4GB 上限仍然守得住（不会重演 2.35GB）。
**修复**：把 `SegmentCacheGlobals` 的获取逻辑保持不变（已 globalThis），**只需让 instrumentation 与路由走同一份**
——因为 `getGlobals()` 已经是 `Symbol.for`，理论上应共享……实测 id 不同说明这两份代码各自执行了
`getGlobals()`，而它读的是 `globalThis[Symbol.for('libretv.segment-cache.v1')]` → **其实已经是共享的**。
→ 所以真正需要修的是"同一模块被编译两份"本身：在 `next.config.ts` 里把 `segment-cache` 等加入
`experimental.serverComponentsExternalPackages`/`webpack` externals，或更简单：**在 `instrumentation.ts` 里不要
直接 `import('./lib/segment-cache')`，改为通过一个只暴露 `startEvictTimer` 的薄模块**，让它与其他路由
落在同一 chunk 组。若不想动构建配置，**接受现状**并给 `/api/status` 增加一个"instrumentation 侧快照"字段
以便对齐观测。**优先级 P2**（不影响正确性，只影响可观测性与无谓 I/O）。

### N2 · HIT 路径把整片读进内存再复制一份（高，与 OOM 同源）

`getCachedSegment` → `readFile(file)`（最多 32MB）→ `cachedResponse` 里 `new NextResponse(new Uint8Array(data))`
—— `new Uint8Array(buffer)` 对 Node Buffer 是**内容拷贝**，所以单次 HIT 峰值 ≈ **2× 条目大小**。
6 路并发 HIT 32MB 分片 ≈ **384MB**，512MB 容器直接 OOM（`docker-compose.yml` 未设 `mem_limit`，会打爆宿主）。
写入路径已经改成流式（`putCachedSegmentFromStream`），**读取路径没跟上**，这是同一类问题的另一半。
**修复**：`cachedResponse` 用 `Readable.from(createReadStream(file))` 流式响应 + `Content-Length: stat.size`
（避免 Buffer 化），或至少 `new NextResponse(data)`（直接传 Buffer，省掉那次拷贝）。
**验收**：HIT 一个 32MB 条目时 `process.memoryUsage().rss` 增量 < 40MB（当前 ≈ 64MB+）。

### N3 · 溢出后 `chunks` 仍持有 32MB 直到流结束（中）

`streamAndCacheSegment` 溢出后既不 push 也不清空 → 一个 100MB 的响应会让 32MB 常驻 400s（250KB/s 源）。
配合 C1 的修复（溢出即 `chunks.length = 0`）一并解决；另可用 `content-length` 在头阶段就放弃攒（见 C1 修复代码）。

### N4 · `/api/proxy` 把**鉴权后**的响应标成 `public, max-age=3600`（中，安全/缓存一致性）

`proxy-handlers.ts:222-225`（通用透传）、`400-411`（流式）、`425-431`（HIT）三处都无条件
`public, max-age=3600`（图片 30 天）。而 `/api/proxy` 本身要 cookie 或 `?t=` 口令才能过（`guardRequest`/`hasProxyToken`），
`http-cache.ts` 也已经为列表接口写好了 `resolveCacheVisibility()`（口令部署 → `private` + `Vary: Cookie`）。
→ 不一致：部署在 CDN/反代后面时，**A 用户的鉴权响应可能被共享缓存喂给 B 用户**
（尤其是带 token 的 m3u8、按会话签名的 JSON）；206 分片响应也会被 `public` 缓存。
**修复**：非媒体类型（`!contentType.startsWith('video/') && !contentType.startsWith('image/')`）改用
`resolveCacheVisibility()`；媒体/图片保持 `public`（内容不因用户而异）；206 一律 `private` 或 `no-store`。

### N5 · 软死线不取消 pipeline（中） —— 已并入 C8 修复第 5 点。

### N6 · "全局按 host 限并发"被 `source-rank` 与 `aggregateDetail` 绕过（中）

`host-gate` 的注释写明目的是"多用户 × 单请求并发不叠加冲击同一弱源"，但：
- `source-rank.ts:155` 的探测直接 `fetchUpstream(episodeUrl, ...)`，**没过 `withHostLimit`**（`/api/quality` 过了）；
- `aggregate.ts:512` 的 `aggregateDetail` 也直接 `fetchUpstream`，**没过闸门**（列表路径过了）。
→ 详情/择优这条链路（每次开影片都会走）对同一 host 的并发完全不受控：
`PROBE_CONCURRENCY=3` 只是"单请求内"的限制，多用户叠加即线性放大，正好命中注释里想避免的场景。
**修复**：这两处各包一层 `withHostLimit(source.url, () => fetchUpstream(...))`（C6 修好后才是真正全局）。

### N7 · `putCachedSegment` 并发记账漂移（低）

`previousSize` 在写之前 `stat` 一次，两个并发写同一 URL 都会读到 0 → `accountWrite` 各加一份
→ `totalBytes` 高估（最多一个条目大小）→ 提前触发淘汰（缓存抖动，不会超限）。
**修复**：`accountWrite` 前用 `stat(finalFile)` 的**实际增量**，或对同一 key 的写入串行化（`inflightWrites` 已有机制可复用）。

### N8 · `bucketStats` 覆写 `totalBytes` 但未置 `scanning`（低）

`segment-cache.ts:765`：`getGlobals().buckets[kind].totalBytes = bytes;`
`rescanTotal` 用 `scanning/pendingBytes` 解决了"扫描窗口内的并发写入"，`bucketStats` 却直接覆盖 →
`/api/status` 扫描期间完成的写入被丢弃 → 短暂低估（最多扫一次目录的时间窗）。
**修复**：`bucketStats` 复用 `rescanTotal` 的记账协议（置 `scanning`、扫完补 `pendingBytes`）。

### N9 · 预取器的存在性检查会刷新 LRU 时间（低）

`hasCachedSegment` 末尾 `utimes`（`:309-311`）在预取器路径上被大量调用 → **没被观看过的分片**也被标记为"最近使用"，
LRU 淘汰时优先踢掉真正"很久没看"的条目。影响有限（窗口只有 100 片），但让 LRU 语义失真。
**修复**：给 `hasCachedSegment` 加 `{ touch: false }` 选项，预取器传 `false`。

### N10 · `MAX_SESSIONS` 可能淘汰"暂停中"的会话（低）

`stopSession` 选 `lastActive` 最旧者，而 `lastActive` 只在 `noteSegmentPlayed`（播放器请求分片）时更新；
用户暂停 3 分钟后开了新会话（≥4 个）→ 暂停中的会话被淘汰，恢复播放后预取窗口没了。
**修复**：淘汰时跳过 `running > 0` 或 `Date.now() - lastActive < 60s` 的会话。

### N11 · 通用透传刻意丢弃 `Content-Length`，代价是 mp4 无法拖动（低，UX）

`proxy-handlers.ts:215-219` 只透传 `content-type/accept-ranges/content-range/etag/last-modified`，
注释理由是"fetch 会自动解压"。但对 `video/*`（不会被压缩）丢掉 `content-length` 会让浏览器
无法建立"时长 ↔ 字节"映射 → 代理回退的 mp4 常常"能播但不能拖"。206 有 `content-range` 尚可，
200 全量响应则完全没长度信息。
**修复**：媒体类型且 `content-encoding` 为空时透传 `content-length`。

---

## 3. 修复任务列表（按依赖排序）

| # | 任务 | 文件 | 依赖 | 优先级 | 验收 |
|---|---|---|---|---|---|
| **T1** | **分片攒缓存不再写半截内容**（C1 + N3）：`overflowed` 标记 + `content-length` 预判 + 溢出即释放；`putCachedSegment` 加 `expectedBytes` 保险 | `src/lib/proxy-handlers.ts`、`src/lib/segment-cache.ts`、`src/lib/proxy-handlers.test.ts`(新) | — | **P0** | 100MB 无 Range 响应不产生 `.bin`；20MB 正常缓存且二次 HIT 字节数一致 |
| **T2** | **通用透传改"头超时 + 响应体无进展看门狗"**（C2 + N12 + C11 + tvbox/play、warmer 变体清单的同类残留）：`fetch-utils.ts` 新增 `watchBodyProgress()`，四处调用点统一 | `src/lib/fetch-utils.ts`、`src/lib/proxy-handlers.ts`、`src/lib/segment-warmer.ts`、`src/app/api/tvbox/play/route.ts`、`src/lib/m3u8-downloader.ts`、对应测试 | T1（同文件避免冲突，可并行开发） | **P0** | `REQUEST_TIMEOUT=1500` 下慢而持续的 Range 请求完整返回；0 字节悬挂在 idle 超时后 502 |
| **T3** | **写流错误处理**（C3 + C10）：`'error'` 监听、drain 同时监听 error、meta 删除加"正文归属"判定（两处同改） | `src/lib/segment-cache.ts`、`src/lib/segment-cache.test.ts` | — | **P0** | mock 写流 emit('error') 不产生 uncaughtException、不留残留文件；并发写 A 成功 / B 失败时 A 的 meta 存活 |
| **T4** | **发现页切分类错内容**（C4）：generation token + `reset()` 作废在途请求 + 只由当前代释放 `loading`/`saveState` | `public/discover.html` | — | **P1** | Slow 3G 连切 5 个分类只显示最后一个；无重复请求；`seen` 不被污染 |
| **T5** | **部分结果降级 TTL + 预热不计成功**（C8 + N5）：`partial?` 字段贯通 aggregate → cache → 两个路由响应头；软死线 abort（可选） | `src/lib/aggregate.ts`、`src/lib/aggregate-cache.ts`、`src/lib/warm-discover.ts`、`src/app/api/discover/list/route.ts`、`src/app/api/tvbox/cms/route.ts`、测试 | — | **P1** | 慢源场景返回 `partial:true`；该条目 TTL ≤ 20s；`X-Cache-Partial: 1`；预热把 partial 计失败 |
| **T6** | **状态与策略正确性收口**（C6 + C9 + N6 + N7 + N8 + N9 + N4）：`host-gate` 挂 globalThis、rank/detail 走闸门、记账复用 rescan 协议、`hasCachedSegment({touch:false})`、代理缓存可见性跟随 `resolveCacheVisibility()` | `src/lib/host-gate.ts`、`src/lib/source-rank.ts`、`src/lib/aggregate.ts`、`src/lib/segment-cache.ts`、`src/lib/proxy-handlers.ts`、`src/lib/bl-catalog.ts`、测试 | T1/T2（同文件） | **P2** | 同 host 并发峰值 ≤ 3（跨层也 ≤ 3）；口令部署下 `/api/proxy` 非媒体响应为 `private`；状态页与淘汰判定数字一致 |
| **T7** | **HIT 路径流式化**（N2 + N11）：`cachedResponse` 用 `createReadStream` + `Content-Length`；媒体透传 `content-length` | `src/lib/proxy-handlers.ts`、`src/lib/segment-cache.ts`、测试 | T1 | **P2** | 32MB HIT 的 RSS 增量 < 40MB；代理回退的 mp4 可拖动 |

**回归基线（每轮都要跑）**：`npx vitest run`（现有 40+ 测试文件）+ 三条手工链路：
① m3u8 播放命中 `X-Cache: HIT`；② 拖动进度条不黑屏；③ 磁盘写满/只读时不崩进程。

---

## 4. 复现环境说明

- 生产构建：`npm run build`（Next 15.5.26）→ `npx next start -p 8099`，隔离
  `SERVER_CACHE_DIR/SERVER_IMAGE_CACHE_DIR/DATA_DIR` 到 `/tmp`，`DISABLE_AUTH=1`。
- C1/C10：vitest + `vi.mock('@/lib/fetch-utils')` 注入可控流（脚本已删除，建议按 T1/T3 落成正式用例）。
- C2：`REQUEST_TIMEOUT=1500` 复现整链切断；`node` 脚本复现 undici 语义。
- C3：`node` 脚本复现 `createWriteStream` → `uncaughtException`。
- C5/C6/C7：`.next/server` 产物取证（`webpack-runtime.js` 唯一性 + 各 chunk 的模块 id）+ `next start` 实测跨路由可见性。
- `next dev` 在本机被 sandbox 的 safe-delete 拦截（`next dev` 会清 `.next`），故 dev 形态未实测；
  这也是我在报告里把 dev 相关结论标注为"推断"的原因。
