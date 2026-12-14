#!/usr/bin/env bash
#
# 本机部署：把当前仓库的构建产物更新到运行目录（默认 ~/Applications/LibreTV）
#
# 会替换：server.js / package.json / .next / node_modules / public 下的代码文件
# 会保留：.env（源与密码）、public/tvbox.json（本机 IP）、public/live-curated.m3u（直播列表）、
#         .cache（分片缓存）、logs、start.sh、tools 等一切本地文件
#
# 用法：
#   bash scripts/deploy-local.sh              # 部署到 ~/Applications/LibreTV
#   bash scripts/deploy-local.sh /path/to/app # 自定义目录
#   bash scripts/deploy-local.sh --no-build   # 跳过构建，直接用现有 .next/standalone
#   bash scripts/deploy-local.sh /path/to/app --no-build
#   --no-build 可单独使用，也可放在目录参数之后（参数顺序无关）
#

set -euo pipefail

# —— 参数解析：必须**先**把选项与位置参数分开，再取目录 ——
# 原来的写法是 `APP_DIR="${1:-...}"` 在前、`for arg in "$@"` 在后，
# 于是 `deploy-local.sh --no-build` 会把 `--no-build` 当成目录 → 「目标目录不存在」。
# 现在：选项任意顺序；未知的 `-` 开头参数直接报错（否则下次又会被当成目录静默忽略）。
BUILD=1
POSITIONAL=()
for arg in "$@"; do
  case "$arg" in
    --no-build) BUILD=0 ;;
    # 帮助范围用「第 2 行到第一个空行」，避免以后往头部加说明时行号漂移
    -h|--help) sed -n '2,/^$/p' "$0"; exit 0 ;;
    -*) echo "未知参数：$arg" >&2; exit 2 ;;
    *) POSITIONAL+=("$arg") ;;
  esac
done
# 空数组下 `${POSITIONAL[0]:-默认值}` 在 `set -u` 里是安全的（不要写成 `${POSITIONAL[0]}`）
APP_DIR="${POSITIONAL[0]:-$HOME/Applications/LibreTV}"
REPO_DIR="$(cd "$(dirname "$0")/.." && pwd)"
LABEL="${LIBRETV_LABEL:-com.libretv.server}"
PORT="${LIBRETV_PORT:-8080}"

if [ ! -d "$APP_DIR" ]; then
  echo "错误：目标目录不存在：$APP_DIR" >&2
  exit 1
fi

# 1) 构建（如需要）
if [ "$BUILD" -eq 1 ] || [ ! -d "$REPO_DIR/.next/standalone" ]; then
  echo "[1/6] 构建中（可能需要几分钟）..."
  ( cd "$REPO_DIR" && env -u NODE_OPTIONS DOCKER_BUILD=1 npm run build )
else
  echo "[1/6] 跳过构建，使用现有 .next/standalone"
fi

if [ ! -f "$REPO_DIR/.next/standalone/server.js" ]; then
  echo "错误：未找到构建产物 .next/standalone/server.js" >&2
  exit 1
fi

# 2) 备份
STAMP="$(date +%Y%m%d%H%M%S)"
BK="$APP_DIR.bak-$STAMP"
echo "[2/6] 备份当前部署到 $BK ..."
mkdir -p "$BK"
for item in server.js package.json .next node_modules public .env start.sh; do
  if [ -e "$APP_DIR/$item" ]; then
    cp -a "$APP_DIR/$item" "$BK/" 2>/dev/null || true
  fi
done

# 3) 停服务
echo "[3/6] 停止服务 ..."
launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
PID="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $2}' || true)"
if [ -n "$PID" ]; then
  kill "$PID" 2>/dev/null || true
  sleep 1
  # 再确认一次
  PID2="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null | awk 'NR==2{print $2}' || true)"
  [ -n "$PID2" ] && kill -9 "$PID2" 2>/dev/null || true
fi

# 4) 替换产物（只覆盖代码，不删本地文件）
echo "[4/6] 替换构建产物 ..."
for item in server.js package.json .next node_modules; do
  [ -e "$REPO_DIR/.next/standalone/$item" ] || continue
  rm -rf "$APP_DIR/$item"
  cp -a "$REPO_DIR/.next/standalone/$item" "$APP_DIR/$item"
  echo "  ✓ $item"
done
mkdir -p "$APP_DIR/.next/static"
cp -a "$REPO_DIR/.next/static/." "$APP_DIR/.next/static/"
echo "  ✓ .next/static"

# 5) 更新 public，但跳过本地配置
echo "[5/6] 更新 public（保留本地配置）..."
mkdir -p "$APP_DIR/public"
for f in "$REPO_DIR"/public/*; do
  [ -e "$f" ] || continue
  name="$(basename "$f")"
  case "$name" in
    tvbox.json|live-curated.m3u)
      echo "  ⤼ 保留本地：$name"
      continue
      ;;
  esac
  cp -a "$f" "$APP_DIR/public/$name"
done

# 6) 启动并验证
echo "[6/6] 启动服务 ..."
if launchctl bootstrap "gui/$(id -u)" "$HOME/Library/LaunchAgents/$LABEL.plist" 2>/dev/null; then
  echo "  launchd 已加载"
else
  echo "  launchd 启动失败，改用直接启动（本机 launchd 域异常时的兜底）"
  ( cd "$APP_DIR" && nohup ./start.sh >/dev/null 2>&1 & )
fi

sleep 3
if curl -s --max-time 5 "http://127.0.0.1:$PORT/api/status" -o /tmp/libretv-deploy-status.json; then
  ver="$(python3 -c "import json;print(json.load(open('/tmp/libretv-deploy-status.json')).get('version','?'))" 2>/dev/null || echo '?')"
  echo "  ✅ 服务已启动，version=$ver"
  curl -s --max-time 5 "http://127.0.0.1:$PORT/api/tvbox/cms?ac=class" \
    | python3 -c "import json,sys;d=json.load(sys.stdin);print('  TVBox 分类数:',len(d.get('class') or []))" 2>/dev/null || true
else
  echo "  ⚠️ 服务未响应，请检查日志：$APP_DIR/logs/libretv.err.log" >&2
  exit 1
fi

echo ""
echo "完成。备份在：$BK"
echo "回退：停服务后 cp -a \"$BK\"/. \"$APP_DIR\"/（不要用 --delete）"
