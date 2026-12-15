# 最终状态报告

- 日期：2026-12-15 08:35
- 服务：PID 71912，监听 8080，`BUILD_ID = YKk594YiW7i-nhF_PEcxu`
- 提交：`708dc97`（缺陷修复）+ `5f4c320`（部署脚本）+ `cb86a9e`（报告），已推 `origin/main`
- 说明：用户此前提到「180」一条为误发，本报告不含该项。

---

## 1. 当前状态

| 项 | 值 |
|---|---|
| 服务 | 运行中（07:56 拉起，已稳定 37 分钟） |
| 版本 / BUILD_ID | 2.24.3 / `YKk594YiW7i-nhF_PEcxu`（与仓库 `.next/BUILD_ID` 一致） |
| 分片缓存 | 3827 文件 / 2.44 GB（上限 5 GB）——**37 分钟未增长** |
| 图片缓存 | 140 文件 / 5.8 MB（上限 512 MB） |
| 分类预热 | 2 轮，10/10 成功 |
| 测试 | 1013 例 / 72 文件全绿；`tsc --noEmit` 0 错误 |
| 构建 | 成功；standalone 70M（原 557M） |

三条回归红线在重启后的实例上复核通过：

- `?ac=class` → 92 项、无 `list`
- `?wd=繁花&ac=detail`（带 `ac` 不带 `ids`）→ `list=48`，走列表分支
- `?t=movie&pg=1` → `list=60`、`pagecount=391`、无 `partial` 字段

---

## 2. 已修复（16 项）

| 级别 | 项 | 一句话 |
|---|---|---|
| P0 | 超 32MB 响应写半截 | `total` 被 clamp 使溢出判定恒真 → 100MB 只缓存前 32MB；改 `overflowed` + `content-length` 预判 |
| P0 | 通用透传整链 8s 超时 | 拖动/直链 mp4 在 8s 被切断（生产日志 20 次 `failed to pipe response`）；改头超时 + 无进展看门狗 |
| P0 | 写流无 `error` 监听 | 磁盘满时 `uncaughtException` 整进程退出；补监听 + drain 同时等 error |
| P1 | 切分类显示旧内容 | `state.loading` 丢请求 → 旧数据渲染进新分类且污染 `seen`；改代次令牌 |
| P1 | 部分结果继承 1800s TTL | 残缺列表钉半小时；partial 不覆盖完整条目、TTL ≤ 20s、`X-Cache-Partial` |
| P2 | `host-gate` 跨编译层两份 | 同 host 实际 6 并发；挂 `globalThis` |
| P2 | host 闸门被绕过 | `source-rank` 探测与 `aggregateDetail` 没过闸门；补齐 |
| P2 | HIT 整块内存拷贝 | 32MB 条目峰值 64MB；改零拷贝视图 |
| P2 | 并发扫描覆盖记账 | 淘汰被跳过、桶停在超限；`scanChain` + `scanDepth` 互斥 |
| P2 | 预取会话无硬上限 | 连切 20 次 → 120 路并发；软顶 4 + 硬顶 8 |
| P2 | 代理响应标 `public` | 鉴权响应可能被 CDN 跨用户复用；按可见性收敛，206 一律 private |
| P2 | 预取污染 LRU | `hasCachedSegment({touch:false})` |
| P2 | 用量快照丢写入 | 复用扫描记账协议 |
| P2 | 写失败删他人 meta | 条目永不过期；`dropMetaIfOrphaned()` |
| P2 | 缓存打进构建产物 | standalone 含 487MB 陈旧分片 → Docker 镜像；557M → 70M |
| P2 | 部署脚本参数顺序 | `--no-build` 被当目录 |

---

## 3. 还需要处理

### A. 运维层（唯一真正的单点故障）

**A1 · launchd 域损坏 —— 必须重启 Mac 才能根治（最高优先）**

`launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.libretv.server.plist`
持续返回 `Bootstrap failed: 5: Input/output error`（最小 echo plist 同样失败），说明是用户域本身损坏，不是 plist 的问题。

后果：服务无法被系统托管，只能挂在会话的后台任务上，**任务被回收即死**（已发生 3 次：前两次在上一会话，第三次是本次部署后 02:15→07:56 之间）。表现是「网站突然打不开、无任何日志」。

处理：
1. 重启 Mac；
2. `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.libretv.server.plist`（plist 还在，无需重建）；
3. `launchctl print gui/$(id -u)/com.libretv.server` 确认 `state = running`。
在此之前，手动拉起：`cd ~/Applications/LibreTV && ./start.sh`。

**A2 · 部署脚本丢弃日志（1 行改动，建议立刻做）**

`scripts/deploy-local.sh` 用 `nohup ./start.sh >/dev/null 2>&1`，所以本次服务挂掉时**没有任何日志可查**（`logs/` 里的文件停在 12-14 19:19）。改为追加到 `logs/libretv.out.log` / `logs/libretv.err.log` 即可。

### B. 代码层（建议做，按性价比排序）

**B1 · 预热覆盖率不足 —— 体感收益最大**

现状：预热只覆盖 `latest` + 9 个一级分类的**第 1 页**。
所以这几类请求永远 MISS、每次付 1.6~2.7s：点二级分类、选「最近更新 24h/7d/30d」时间档、翻第 2 页。
修法：把「二级分类前 N 个 + 常用时间档（h=24）」纳入预热目标，预热 TTL 与间隔对齐；同时按分类小并发限流，避免请求量从 10 目标涨到几十目标把上游打满。
代价：预热请求量上升（需实测上游是否限流）；收益：发现页绝大多数点击变 `HIT`。

**B2 · 回访补页仍是串行（实测 8005ms）**

`moreBtn` 翻页时逐页等待，翻一次要 8 秒。修法：并行预取下一页 / 提高单页并发，或前端提前 1 屏触发。收益明确、改动局部。

**B3 · 切分类的体验细节**

- 无骨架屏（等待期只有一行「加载中…」）
- 切换时清空旧内容（应保留旧内容 + 顶部细进度条，避免白屏）
- 切换后不 `scrollTo(0)`（停在半页位置）
三项都是纯前端改动，成本低、感知明显。

**B4（可选）** HIT 路径流式化（32MB 条目 TTFB 受 `readFile` 影响）；媒体响应的 Next 默认 `Vary` 头（可能降低 CDN 命中率，未确认有实际损失）。

---

## 4. 明确不修（已评估，理由充分）

| 项 | 理由 |
|---|---|
| 并发写记账漂移（`previousSize` 双读） | `totalBytes` 可能高估 → 提前淘汰，缓存轻微抖动但**不会超限**；每次淘汰强制重扫自愈。改动风险 > 收益 |
| 分片路径未链 `req.signal` | **存量**（`git show HEAD:` 对比确认非本轮引入）；影响仅「断开后多占 15s 一条连接」，有 `reader.cancel()` 兜底 |
| 软死线 partial 窄竞态 | deadline 与 `all` 同拍 settle 时可能误标 → 该次 20s TTL，自愈 |
| `bl-catalog` 模块级 cache | 两份各 27KB，无用户可见收益 |
| `segment-warmer` 三个 Map / `source-rank` 的 `inflight` 未挂 globalThis | **误报**：同一编译层内模块 id 唯一，实测跨路由可见 |

---

## 5. 建议顺序

1. **重启 Mac + 恢复 launchd**（消除单点故障，之后才谈「稳定运行」）
2. **A2 日志重定向**（1 行，为后续排障留证据）
3. **B1 预热覆盖**（体感最大）
4. **B2 翻页并行**（8s → 1~2s）
5. **B3 切分类体验**（纯前端，低成本）

前两项是「让服务可靠」，后三项是「让体验更好」——两者不冲突，但顺序上先把可靠性做实。
