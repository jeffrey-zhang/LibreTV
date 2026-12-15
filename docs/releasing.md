# 发布与版本

本分支**每次 push 到 `main` 自动发布一个版本**：算版本号 → 写 `CHANGELOG.md` → 打 tag →
构建 standalone 预构建包 → 建 GitHub Release → 派发多架构镜像构建。
全部由 [`.github/workflows/release.yml`](../.github/workflows/release.yml) + [`scripts/release.mjs`](../scripts/release.mjs) 完成。

---

## 1. 为什么是独立版本线

本仓库是 [LibreSpark/LibreTV](https://github.com/LibreSpark/LibreTV) 的 enhancement 分支（fork），
上游用 `2.x` 编号，本分支**从 `1.0.0` 起独立递增**，两套编号互不影响：

- 上游 tag（`v2.x`）会随「同步上游」不断出现在本仓库的 tag 列表里，如果沿用上游编号，
  「哪个是本分支发的版本」会变得难以分辨；
- 本分支的变更节奏、破坏性变更时机与上游无关，硬跟着上游编号会出现「升了 major 但内容只是几个修复」的错位。

因此：**tag 形如 `v1.2.3`，只表示本分支的第几个版本**，与上游版本号没有换算关系。
上游代码的同步记录在 `CHANGELOG.md` 里以「同步上游」类条目体现（同步提交是 `Merge ...` 提交，不产生版本 bump）。

---

## 2. 版本规则

版本号遵循[语义化版本](https://semver.org/lang/zh-CN/) `MAJOR.MINOR.PATCH`，
**单一来源是 `package.json` 的 `version`**（`/api/status` 的 `version` 字段读的就是它，Docker 镜像 tag 与之一致）。

`scripts/release.mjs` 从上一个 tag 到 HEAD 的提交（conventional commits）计算 bump：

| 提交里的信号 | bump | 例 |
| --- | --- | --- |
| footer 有 `BREAKING CHANGE:`（或 `BREAKING-CHANGE:`），或类型后带 `!` | **major** | `feat!:`、`fix(api)!:`、`feat: xxx` + 正文 `BREAKING CHANGE: ...` |
| 有 `feat` 类型 | **minor** | `feat:`、`feat(discover):` |
| 其余（`fix` / `perf` / `docs` / `chore` / `refactor` / `test` / `ci` / `style` / `build`） | **patch** | `fix(cache):`、`docs:`、`chore:` |

参与计算的提交范围是 `上一个 tag..HEAD`，且**只走第一父提交链**（`git log --first-parent`），其中：

- **忽略** `chore(release): ...`（发布流程自己产生的提交，否则会自我触发）；
- **忽略** `Merge ...` 开头的合并提交（含每天自动同步上游的合并）；
- 不符合 conventional commits 的提交不会丢，归到 CHANGELOG 的「其他」分组，并按 patch 处理。

### 为什么要 `--first-parent`

每天 `sync-upstream.yml` 用 GitHub `merge-upstream` API 把上游合进来，上游的新提交正是「不在上一个 tag 里、
但被合并进 HEAD」的形态。不加 `--first-parent` 的话 `git log prevTag..HEAD` 会把上游那一整串提交全算进来：

- 上游只要有一个 `feat!:`，本分支就从 `1.x` 跳到 `2.0.0`——独立版本线的意义就没了；
- 每次同步上游都会把上游的提交标题塞进本分支的 CHANGELOG。

加了之后只沿主干第一父提交链走，被合并进来的侧分支（上游）自动排除。

**代价（已知的取舍）**：`--first-parent` + 「忽略 `Merge ...`」意味着**一次合并进来的提交会被整体忽略**。
本仓库目前是直接 push 到 `main` 的线性历史（`scripts/sync-upstream.sh` 是 fast-forward 或 merge，主干提交本身
仍是 `feat:`/`fix:` 这类规范提交），所以不受影响。**将来若改成「PR + `--no-ff` 合并」**，PR 内多条提交会被
折叠成一个 merge 提交并被过滤掉 → 整次 PR 记 0 条提交（`release=false`）。届时需要改规则：
保留 `--first-parent`，但**不再过滤 merge 提交**，改为从 merge 提交的正文/标题里取版本信号。

> 上一个版本号取自 `CHANGELOG.md` 最上面那段 `## [x.y.z]`，**不用 `git describe`**——
> 本仓库是 fork，本地与远端都存在上游的 `v2.x` tag，用 `git describe` 或 `v*` 通配会拿到上游版本号。

---

## 3. 触发与跳过

**自动**：`push` 到 `main`（含合并 PR、网页 Sync fork、`scripts/sync-upstream.sh --push`）。

**手动**：

```bash
gh workflow run release.yml --ref main
# 或 Actions 页面 → release → Run workflow
```

**跳过某次发布**（两种写法，命中其一即整条 workflow 不跑）：

1. head commit 的标题以 `chore(release):` 开头（发布流程自己产生的提交就是这个前缀，天然不会自我触发）；
2. commit message 任意位置写 `[skip release]`，例如：

```bash
git commit -m "docs: 修正错别字 [skip release]"
```

> ⚠️ 这个标记是**按字面量在整条 commit message（含正文）里做子串匹配**的：如果某次提交的说明文字
> 里提到了这个标记本身（例如写文档时把规则原样抄进正文），也会被判定成跳过。要提及它请改用
> 中文描述（如「跳过标记」），不要写出字面量。

**不发布的其他情况**：上一个 tag 之后没有任何有效提交（只有 `chore(release):` / `Merge ...`）→
脚本输出 `release=false`，workflow 只写一条运行摘要，不构建、不提交、不打 tag。

> 测试不过不发布：`npm run typecheck` 与 `npm test` 在算版本号之前跑，任何一个失败整条 workflow 失败。

---

## 4. 一次发布具体做了什么

| 步骤 | 说明 |
| --- | --- |
| `npm ci` → `typecheck` → `test` | 先跑检查，避免把坏代码发成版本 |
| `node scripts/release.mjs` | 算版本号、生成 CHANGELOG 段落、产出 release notes，并把 `release` / `bump` / `version` / `tag` 写进 `$GITHUB_OUTPUT` |
| `DOCKER_BUILD=1 npm run build` | 只在 `release=true` 时跑（`next.config.ts` 仅在此环境变量下启用 `output: 'standalone'`） |
| 组装可移植包目录 | `.next/standalone` 补 `public` 与 `.next/static`，剔 `sharp` / `@img`，删 `.env*`，断言无 `.node` |
| 冒烟测试 | 起 `node server.js` 打 `/api/status`，起不来就不发布（后台进程必须重定向 stdout，否则该 step 会挂住） |
| 打包 | `dist/libretv-<version>-standalone.tar.gz` + `dist/SHA256SUMS` |
| 提交与打 tag | `bump=true` 时提交 `package.json` / `package-lock.json` / `CHANGELOG.md`，提交信息 `chore(release): v<version>`；然后打附注 tag `v<version>` 并推送 |
| 建 Release | 标题 `v<version>`，正文 = 该版本的 CHANGELOG 段落 + 获取方式；上传 tarball 与 `SHA256SUMS`。已存在的 Release 只补资产、不覆盖正文 |
| 派发镜像 | `gh workflow run docker-publish.yml --ref v<version>`，失败只告警不阻塞 |

**提交与打 tag 放在构建之后**：产物不合格就不留任何版本痕迹（远端既没有版本提交也没有 tag）。
**并发**：`concurrency.group: release`（`cancel-in-progress: false`），两次 push 串行，不会抢着打 tag。

---

## 5. 首次发布（bootstrap）

`v<package.json 的 version>` 这个 tag **还不存在**时进入 bootstrap：

- **不 bump 版本**，直接用 `package.json` 的当前版本（`1.0.0`）发布；
- `CHANGELOG.md` 里已有该版本段落时**原样使用**（`1.0.0` 的段落是人工撰写的基线，不覆盖）；
- 因此 `bump=false`：不产生 `chore(release):` 提交，只打 tag + 建 Release。

这也是**重发**能工作的原因：把 tag 删掉重跑 workflow，就会回到 bootstrap 分支，用同一个版本号重新构建发布。

---

## 6. 产物在哪

| 产物 | 位置 |
| --- | --- |
| 预构建包 | Release 附件 `libretv-<version>-standalone.tar.gz`（与 CPU 架构无关：x86_64 / arm64 / armv7） |
| 校验和 | Release 附件 `SHA256SUMS` |
| 多架构镜像 | `ghcr.io/jeffrey-zhang/libretv:<version>` / `:<major>.<minor>` / `:latest`（由 `docker-publish.yml` 在本 tag 上构建） |
| 变更记录 | [`CHANGELOG.md`](../CHANGELOG.md) |
| workflow 中间产物 | Actions run 的 artifact `standalone-v<version>`（保留 7 天） |

下载与校验：

```bash
gh release download v1.0.0 --pattern 'libretv-*' --pattern 'SHA256SUMS'
sha256sum -c SHA256SUMS
tar -xzf libretv-1.0.0-standalone.tar.gz -C libretv
cd libretv && PASSWORD=your-password PORT=8080 node server.js
```

> **GHCR 包可见性**：首次发布后，请到仓库右侧 **Packages** 把 `libretv` 的可见性改成 **Public**
> （一次性设置）。GHCR 上新建的 package 默认可能是私有的，此时匿名 `docker pull` 会 403。
>
> 镜像刚发布时可能还要 5–10 分钟才可拉取（`docker-publish` 是多架构构建，比 release 慢）。

---

## 7. 回滚 / 重发

**重发同一个版本**（Release 没建出来、资产传漏了、包构建有问题是错的）：

```bash
gh release delete v1.1.0 --yes      # 若 Release 已存在
git push origin :refs/tags/v1.1.0   # 删远端 tag
git tag -d v1.1.0                   # 删本地 tag（有的话）
gh workflow run release.yml --ref main
```

删掉 tag 后 workflow 会走 [bootstrap](#5-首次发布bootstrap) 分支：版本号取 `package.json`（已是 `1.1.0`），
不 bump，重新构建 + 打 tag + 建 Release。

**回滚一个版本**（不想发这个版本）：

```bash
git revert <chore(release): v1.1.0 的提交>
git push origin main
gh release delete v1.1.0 --yes
git push origin :refs/tags/v1.1.0
```

revert 会同时把 `package.json` 的版本与 `CHANGELOG.md` 的段落退回去，下一个版本号从 `1.0.0` 继续算
（`1.1.0` 这个号不复用，除非后续又满足 minor 条件）。

**手动补一个 Release**（不想重跑构建时）：

```bash
gh release create v1.1.0 --title v1.1.0 --notes-file <(git show v1.1.0:CHANGELOG.md | sed -n '/^## \[1.1.0\]/,/^## \[1.0.0\]/p')
```

> 不要在本地手改 `package.json` 的 `version` 并推上去：版本号由脚本维护，手改会让「上一个版本」的
> 判定（`CHANGELOG.md` 顶部版本 + tag）与实际不一致。真要改，改 `CHANGELOG.md` 顶部段落的版本号一起改。

---

## 8. 本地预演

`--dry-run` 只打印将要 bump 到的版本与生成的 CHANGELOG 段落，**不写任何文件、不碰 git**：

```bash
node scripts/release.mjs --dry-run
```

输出里会列出：`package.json` 版本、CHANGELOG 最新版本、上一个 tag 是否存在、区间内的有效提交及分组、
bump 类型与新版本号，以及 `[output]` 开头的机器可读字段（与 CI 里写进 `$GITHUB_OUTPUT` 的一致）。

脚本产出的机器可读字段（`$GITHUB_OUTPUT`）：

| 字段 | 含义 |
| --- | --- |
| `release` | `true` / `false`，本次是否要发布 |
| `bump` | `true` / `false`，版本号是否变化（决定要不要提交 `package.json` / `CHANGELOG.md`） |
| `version` | 本次版本号（不带 `v`） |
| `tag` | 本次 tag，形如 `v1.0.1` |
| `prev_tag` | 上一个 tag（bootstrap 时为空） |
| `notes_file` | release notes 文件路径（未传 `--notes-file` 时为空） |

---

## 9. 相关文件

| 文件 | 作用 |
| --- | --- |
| [`scripts/release.mjs`](../scripts/release.mjs) | 版本号计算 + CHANGELOG 生成 + release notes 产出（零依赖、Node 18+） |
| [`.github/workflows/release.yml`](../.github/workflows/release.yml) | 发布主流程（push `main` / 手动） |
| [`.github/workflows/docker-publish.yml`](../.github/workflows/docker-publish.yml) | 多架构镜像（由 release 派发，也可人工打 tag 触发） |
| [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) | push / PR 的 typecheck + lint + test |
| [`.github/workflows/sync-upstream.yml`](../.github/workflows/sync-upstream.yml) | 每天自动同步上游 |
| [`CHANGELOG.md`](../CHANGELOG.md) | 变更记录（新段落在顶部，旧段落在下面） |
