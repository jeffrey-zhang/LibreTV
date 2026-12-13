#!/usr/bin/env bash
#
# 一键同步上游 LibreSpark/LibreTV
#
# 用法：
#   bash scripts/sync-upstream.sh             # 拉取并合并上游，提示后续步骤
#   bash scripts/sync-upstream.sh --push      # 合并成功后自动推送到 origin
#   bash scripts/sync-upstream.sh --dry-run   # 只查看上游有多少新提交，不做改动
#   bash scripts/sync-upstream.sh --help
#
# 说明：
#   - 本仓库的 main 是「upstream/main + 一个增强提交」的纯 ahead 结构，
#     因此 GitHub 网页上的 “Sync fork” 按钮也可以直接使用；
#     本脚本额外提供冲突提示、合并前检查与构建回归提醒。
#   - 合并前要求工作区干净；合并冲突时不会自动提交，交由人工处理。

set -euo pipefail

UPSTREAM_REMOTE="${UPSTREAM_REMOTE:-upstream}"
UPSTREAM_URL="${UPSTREAM_URL:-https://github.com/LibreSpark/LibreTV.git}"
UPSTREAM_BRANCH="${UPSTREAM_BRANCH:-main}"

PUSH=0
DRY_RUN=0

for arg in "$@"; do
  case "$arg" in
    --push) PUSH=1 ;;
    --dry-run) DRY_RUN=1 ;;
    -h|--help) sed -n '2,18p' "$0"; exit 0 ;;
    *) echo "未知参数: $arg（可用 --push / --dry-run / --help）" >&2; exit 1 ;;
  esac
done

# 1) 必须在 git 仓库根目录
if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "错误：当前目录不是 git 仓库" >&2
  exit 1
fi

LOCAL_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ "$LOCAL_BRANCH" = "HEAD" ]; then
  echo "错误：当前处于 detached HEAD 状态，请先切回分支（如 git checkout main）" >&2
  exit 1
fi

# 2) 工作区必须干净
if [ -n "$(git status --porcelain)" ]; then
  echo "错误：工作区有未提交的改动，请先 commit 或 stash 后再同步。" >&2
  echo "" >&2
  git status --short | head -20 >&2
  exit 1
fi

# 3) 确保 upstream remote 存在
if ! git remote get-url "$UPSTREAM_REMOTE" >/dev/null 2>&1; then
  echo "未找到 '$UPSTREAM_REMOTE' remote，自动添加：$UPSTREAM_URL"
  git remote add "$UPSTREAM_REMOTE" "$UPSTREAM_URL"
fi

# 4) 拉取上游
echo "拉取上游 $UPSTREAM_REMOTE/$UPSTREAM_BRANCH ..."
git fetch "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"

BEHIND="$(git rev-list --count "HEAD..$UPSTREAM_REMOTE/$UPSTREAM_BRANCH")"
AHEAD="$(git rev-list --count "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH..HEAD")"

echo ""
echo "分支：$LOCAL_BRANCH"
echo "  领先上游：$AHEAD 个提交"
echo "  落后上游：$BEHIND 个提交"

if [ "$BEHIND" -eq 0 ]; then
  echo ""
  echo "已是最新，无需同步。"
  exit 0
fi

echo ""
echo "上游新提交："
git log --oneline --no-decorate "HEAD..$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" | head -30
TOTAL_NEW="$BEHIND"
SHOWN="$(git log --oneline --no-decorate "HEAD..$UPSTREAM_REMOTE/$UPSTREAM_BRANCH" | head -30 | wc -l | tr -d ' ')"
if [ "$TOTAL_NEW" -gt "$SHOWN" ]; then
  echo "  ...（共 $TOTAL_NEW 个，仅显示前 $SHOWN 个）"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo ""
  echo "（dry-run：未做任何改动。去掉 --dry-run 即可执行合并）"
  exit 0
fi

# 5) 合并
echo ""
echo "合并 $UPSTREAM_REMOTE/$UPSTREAM_BRANCH → $LOCAL_BRANCH ..."
if ! git merge --no-edit "$UPSTREAM_REMOTE/$UPSTREAM_BRANCH"; then
  echo "" >&2
  echo "⚠️  合并出现冲突，需要手动解决：" >&2
  echo "   1) git status                        # 查看冲突文件" >&2
  echo "   2) 编辑文件解决冲突标记 <<<<<<< ======= >>>>>>>" >&2
  echo "   3) git add <冲突文件>" >&2
  echo "   4) git commit                        # 完成合并" >&2
  echo "" >&2
  echo "   常见冲突热点（本仓库定制过的地方）：" >&2
  echo "     src/components/header.tsx          # 「点播/发现」入口" >&2
  echo "     src/app/layout.tsx                 # /ltv-extra.js 脚本标签" >&2
  echo "     src/lib/auth.ts                    # DISABLE_AUTH 免密判断" >&2
  echo "     src/app/globals.css                # 宽屏适配样式" >&2
  echo "     src/app/watch/page.tsx             # playerUrl / 点播走代理" >&2
  echo "     src/lib/m3u8.ts / proxy-handlers.ts # 代理与缓存接入" >&2
  echo "     public/ltv-extra.js                # BASELINE_MAP 源顺序映射" >&2
  echo "" >&2
  echo "   放弃本次合并：git merge --abort" >&2
  exit 1
fi

echo ""
echo "✅ 合并完成。建议按顺序执行："
echo "   1) npm ci && npm run build"
echo "      （或 Docker：docker compose up -d --build）"
echo "   2) 回归检查：发现页 / 首页片源推荐 / 观看历史 /"
echo "      TVBox 接口（?ac=class、?wd=、?ac=detail&ids=）/ /api/status 缓存字段"
if [ "$PUSH" -eq 1 ]; then
  echo "   3) 推送到 origin ..."
  git push origin "$LOCAL_BRANCH"
  echo "      已推送。"
else
  echo "   3) git push origin $LOCAL_BRANCH"
  echo "      （或下次带 --push 参数自动推送）"
fi
