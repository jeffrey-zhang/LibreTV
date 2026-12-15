# 部署与运维

本文件收拢「跑起来之后」的事：本机 launchd 托管、单实例保护、故障处置表、缓存相关的可见行为、
本地数据与上游同步的关系、维护脚本。部署方式（Docker / standalone / 源码）见 [README 的快速开始](../README.md#快速开始)。

- [本机托管（launchd）](#本机托管launchd)
- [故障与恢复](#故障与恢复)
- [首次安装 / 换台机器重装](#首次安装--换台机器重装)
- [缓存相关的可见行为](#缓存相关的可见行为)
- [本地数据与上游同步的关系](#本地数据与上游同步的关系)
- [合并时的冲突热点](#合并时的冲突热点)
- [维护脚本](#维护脚本)

---

## 本机托管（launchd）

本机部署由 macOS `launchd` 用户代理托管（`com.libretv.server`，`RunAtLoad` + `KeepAlive`），
日志写到程序目录的 `logs/libretv.out.log` 与 `logs/libretv.err.log`。

- `deploy/start.sh` 是启动脚本模板：读同目录 `.env` → 单实例保护（`PORT` 缺省 8080，端口被占用则打印带时间戳的日志并 `exit 1`）→ `exec node server.js`；
- `deploy/com.libretv.server.plist` 里的 `__APP_DIR__` 必须替换成实际程序目录再放到 `~/Library/LaunchAgents/`（用下面的 `sed` 即可）；
- 用 `scripts/deploy-local.sh` 部署时它会自动处理「停服务 → 换产物 → 重启」：标签已加载就走 `kickstart`，未加载就 `bootstrap`，两者都失败才回退 `nohup`（并告警），并**自动保留本地 `.env` 与 `public/tvbox.json`**。

> 单实例保护的意义：`start.sh` 会拒绝在端口已被占用时再起一个进程，避免 launchd 托管的那份与手动
> `./start.sh` 拉起的那份抢端口。

---

## 故障与恢复

服务没反应 / 反复重启时，下面这套表是踩过的坑的处置手册：

| 症状 | 判定命令 | 处置 |
| --- | --- | --- |
| 服务起不来，`launchctl` 报 `Bootstrap failed: 5: Input/output error` / `launchctl print` 报 `EIO` | `launchctl print "gui/$(id -u)/com.libretv.server"` | **launchd 用户域已损坏**（不是 plist 的问题，最小 plist 也复现）→ **重启机器**；重启后 plist 会自动加载，服务随之恢复托管 |
| `state = running` 但页面打不开 | `launchctl print "gui/$(id -u)/com.libretv.server" \| grep -E 'state\|pid\|last exit'`，再看 `tail -50 ~/Applications/LibreTV/logs/libretv.err.log` | 看 err 日志尾部；多数是上游/代理/端口问题 |
| `last exit code` 非 0 且反复重启 | `launchctl print "gui/$(id -u)/com.libretv.server" \| grep 'last exit code'`，再看 `tail -50 ~/Applications/LibreTV/logs/libretv.err.log` | 反复重启说明进程起来就退出，多半是**配置或端口**问题（`.env` 写错、端口被别的程序占了）；err 日志里会写明原因（例如单实例保护会打印「启动中止：端口 8080 已被占用」） |
| 想手动重启 | `launchctl kickstart -k "gui/$(id -u)/com.libretv.server"` | `-k` 会先杀掉旧进程再拉起；**不要**再用 `./start.sh` 手动拉一个，会和 launchd 那个抢端口（`start.sh` 已内置单实例保护，会拒绝启动并退出 1） |
| 确认是否发生过重启 | `curl -s localhost:8080/api/status \| python3 -m json.tool \| grep -E 'startedAt\|uptimeSeconds'` | `uptimeSeconds` 很小而你没重启过 → 说明它被自动拉起过（启动时刻在进程起来的那一刻就记下，不受首次访问时间影响）；两个字段仅在授权时返回 |
| 部署脚本说「降级：launchd 未能接管」 | 见 `scripts/deploy-local.sh` 的输出 | 说明 `bootstrap` 也失败了（域损坏）→ 服务已用 `nohup` 拉起，**不会**随登录自启、**不会**被自动拉起、可能随会话结束被回收；日志仍写同一对文件。根本处置仍是重启机器 |

---

## 首次安装 / 换台机器重装

模板都在仓库 `deploy/` 下：

```bash
cp deploy/start.sh ~/Applications/LibreTV/start.sh && chmod +x ~/Applications/LibreTV/start.sh
sed "s|__APP_DIR__|$HOME/Applications/LibreTV|g" deploy/com.libretv.server.plist \
  > ~/Library/LaunchAgents/com.libretv.server.plist
launchctl bootstrap "gui/$(id -u)" ~/Library/LaunchAgents/com.libretv.server.plist
```

- `deploy/start.sh` 是启动脚本模板：读同目录 `.env` → 单实例保护（`PORT` 缺省 8080，端口被占用则打印带时间戳的日志并 `exit 1`）→ `exec node server.js`；
- `deploy/com.libretv.server.plist` 里的 `__APP_DIR__` 必须替换成实际程序目录再放到 `~/Library/LaunchAgents/`（用上面的 `sed` 即可）；
- 用 `scripts/deploy-local.sh` 部署时它会自动处理「停服务 → 换产物 → 重启」：标签已加载就走 `kickstart`，未加载就 `bootstrap`，两者都失败才回退 `nohup`（并告警）。

---

## 缓存相关的可见行为

- 播放页开始播放后，服务端会按 6 路并发预取后续分片，磁盘占用会随观看增长（**分片桶**默认上限 4GB / TTL 72h；**图片桶**默认 512MB / TTL 24h，各自 LRU 淘汰，互不挤占）。
- `curl -I "http://<host>:8080/api/proxy?url=<分片地址>"` 看 `X-Cache` 判断分片是否命中，`X-Image-Cache` 判断封面图是否命中；`/api/status` 的 `serverCache.bytes` / `files`（及 `serverCache.images.*`）看用量，`serverWarm` 看预取会话，`startedAt` / `uptimeSeconds` 看进程是否刚被重启过（**启动时刻在进程起来的那一刻就记下**，不是首次查询时刻——所以「放了半天没人访问、一查就是 0 秒」不会发生）。
- 想清空服务端缓存：删掉缓存目录内容即可（分片 `.cache/segments`、图片 `.cache/images`，或按 `SERVER_CACHE_DIR` / `SERVER_IMAGE_CACHE_DIR` 找）。客户端缓存仍在「设置 → 源管理 → 缓存」里单独清空。
- 一次请求要不要进缓存：媒体分片与封面图按扩展名判定；**带 `Range` 的请求（拖动）不入缓存**，直接回源。
- 聚合列表（`/api/discover/list`、`/api/tvbox/cms`）在软死线到点时返回**部分结果**：响应头带 `X-Cache-Partial: 1`，TTL ≤ 20 秒、不覆盖已有的完整缓存；预热把它计为失败（`/api/status` 的 `discoverWarm.lastFailed`）。看到这个头说明「这次没等最慢的源」，刷新一次通常会补齐。
- 缓存超限时的表现：写入完成后会**等淘汰落地**才继续，不会出现「已经超限但还没开始删」的窗口；`/api/status` 报的用量与淘汰判定同源。

---

## 本地数据与上游同步的关系

自动同步只操作 git 仓库，**不会覆盖本机配置与数据**。二者完全分离：

| 数据 | 位置 | 会被同步影响吗 |
| --- | --- | --- |
| 点播源 / 密码 / 缓存参数（`.env`） | 本机部署目录，已在 `.gitignore` | ❌ 不影响 |
| 精选直播列表（`live-curated.m3u`） | 本机部署目录，已在 `.gitignore` | ❌ 不影响 |
| 分片缓存 / 图片缓存（`.cache/segments`、`.cache/images`） | 本机部署目录，已在 `.gitignore` | ❌ 不影响 |
| 源配置（`data/sources.json`） | 本机部署目录，已在 `.gitignore` | ❌ 不影响 |
| TVBox 配置（`public/tvbox.json`） | 仓库里是**模板**（示例 IP），本机是实际 IP | ⚠️ 同步不会改它（上游没有此文件）；但**重新部署时**要保留本地版本 |
| 发现页 / 榜单目录 / 增强脚本 | 仓库（本分支新增，上游没有） | ❌ 不会冲突 |

> 上游只会在**双方都改过**的同一文件上产生冲突。本分支新增的 `discover.html`、`tvbox.json`、`bl-catalog.json`、
> `ltv-extra.js` 上游都没有，因此永不冲突；真正可能冲突的只有我们定制过的上游文件，热点清单见下节。

### 合并时的冲突热点

都是小改动，逐条确认即可：

- `src/components/header.tsx` 的两处「点播」入口；
- `src/app/layout.tsx` 的 `/ltv-extra.js` 脚本标签；
- `src/lib/auth.ts` 的 `isAuthDisabled` 与两处判断；
- `src/app/globals.css` 末尾的宽屏适配样式；
- `src/app/watch/page.tsx` 的 `playerUrl` / `mediaUrlForPlayer`；
- `public/ltv-extra.js` 开头的 `BASELINE_MAP`（记录上一次的点播源顺序，用于迁移浏览器旧数据，调整源顺序时要同步改）。

合并后建议重新构建，并回归：发现页、首页片源推荐、观看历史、TVBox 聚合接口
（`?ac=class`、`?wd=`、`?ac=detail&ids=`）、`/api/status` 的缓存字段。

**同步后重新部署**（保留本地配置，不会用模板覆盖你的 `.env` 和 `tvbox.json`）：

```bash
bash scripts/deploy-local.sh          # 构建 + 部署 + 重启，自动保留本地配置
bash scripts/deploy-local.sh --no-build   # 用现有构建产物
```

---

## 维护脚本

两个脚本都需要本站正在运行（默认 `http://127.0.0.1:8080`），密码从 `.env` 读取：

```bash
python3 tools/refresh-live.py   # 重新探活并生成 public/live-curated.m3u
python3 tools/refresh-bl.py     # 重新生成 public/bl-catalog.json
```

| 脚本 | 用途 |
| --- | --- |
| `scripts/deploy-local.sh` | 构建 + 部署 + 重启（launchd `kickstart` / `bootstrap` / 回退 `nohup`），保留本地配置 |
| `scripts/sync-upstream.sh` | 同步上游（`--dry-run` 先看有多少新提交，`--push` 合并后自动推） |
| `scripts/release.mjs` | 版本号计算 + CHANGELOG 生成，见 [docs/releasing.md](./releasing.md) |
| `tools/refresh-live.py` | 直播源批量探活，生成 `public/live-curated.m3u`（列表不随仓库分发） |
| `tools/refresh-bl.py` | 榜单 / 分类目录刷新，生成 `public/bl-catalog.json` |
