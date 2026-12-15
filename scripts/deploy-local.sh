#!/usr/bin/env bash
#
# 本机部署：把当前仓库的构建产物更新到运行目录（默认 ~/Applications/LibreTV）
#
# 会替换：server.js / package.json / .next / node_modules / public 下的代码文件
# 会保留：.env（源与密码）、public/tvbox.json（本机 IP）、public/live-curated.m3u（直播列表）、
#         .cache（分片缓存）、logs、start.sh、tools 等一切本地文件
#
# 启动方式（单一路径，不会出现两个实例抢端口）：
#   launchd 标签已加载 → launchctl kickstart -k 重启
#   标签未加载        → launchctl bootstrap 加载 plist
#   上面都失败        → 回退 nohup（降级，会打印告警；日志同样写 logs/）
#   详见本文件第 6 步的注释。
#
# 用法：
#   bash scripts/deploy-local.sh              # 部署到 ~/Applications/LibreTV
#   bash scripts/deploy-local.sh /path/to/app # 自定义目录
#   bash scripts/deploy-local.sh --no-build   # 跳过构建，直接用现有 .next/standalone
#   bash scripts/deploy-local.sh /path/to/app --no-build
#   --no-build 可单独使用，也可放在目录参数之后（参数顺序无关）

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
    # 帮助范围用「第 2 行到第一个空行」，避免以后往头部加说明时行号漂移。
    # 末尾再 `sed '$d'` 去掉那个结束空行对应的孤零零一行 `#`（范围是闭区间，会把它带出来）。
    -h|--help) sed -n '2,/^$/p' "$0" | sed '$d'; exit 0 ;;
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
#
# **单一启动路径**：优先交给 launchd 托管，绝不让「launchd 一个 + nohup 一个」并存。
# 两者并存时必然抢 8080：后启动的那个绑定失败退出，KeepAlive 又把它拉起来，
# 形成每 10 秒一次的崩溃循环，日志被刷满、真正的错误反而看不见。
#
# 分支顺序：
#   ① 标签已加载 → `kickstart -k` 重启（重复 bootstrap 会报 already bootstrapped，且
#      不会加载新 plist 内容）；
#   ② 标签未加载 → `bootstrap` 加载 plist（第 3 步 bootout 之后这是常态路径）；
#   ③ 前两条都失败（launchd 用户域损坏，bootstrap 报 EIO）→ 才回退 nohup，并明确告警。
echo "[6/6] 启动服务 ..."
DOMAIN="gui/$(id -u)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LAUNCHD_MODE=""
if launchctl print "$DOMAIN/$LABEL" >/dev/null 2>&1; then
  # 标签仍在（第 3 步 bootout 失败或未生效）：只重启，不重复加载
  if launchctl kickstart -k "$DOMAIN/$LABEL" >/dev/null 2>&1; then
    LAUNCHD_MODE="kickstart"
  fi
elif [ -f "$PLIST" ] && launchctl bootstrap "$DOMAIN" "$PLIST" >/dev/null 2>&1; then
  LAUNCHD_MODE="bootstrap"
fi

if [ -n "$LAUNCHD_MODE" ]; then
  # 注意用 ${VAR} 花括号形式：后面紧跟全角括号时，部分 locale 下 bash 会把
  # 多字节字符当成变量名的一部分，`$LAUNCHD_MODE）` 会被解析成另一个未定义变量，
  # 在 `set -u` 下直接报 unbound variable（实测踩过）。
  echo "  launchd 已接管（${LAUNCHD_MODE}）"
else
  # —— 降级路径 ——
  # 与 launchd 的 StandardOutPath / StandardErrorPath 指向**同一对文件**，
  # 这样「launchd 托管」和「nohup 兜底」两种启动方式的日志口径一致，
  # 排查时不需要先猜服务是被谁拉起来的。原来这里是 `>/dev/null 2>&1`，
  # 结果兜底启动的进程完全没有日志——本次服务静默挂掉 3 次时就是无从查证。
  mkdir -p "$APP_DIR/logs"
  if [ ! -f "$PLIST" ]; then
    echo "  ⚠️ 未找到 launchd 配置：$PLIST" >&2
    echo "     如需自动重启，请按 README「故障与恢复」一节安装：" >&2
    echo "       cp deploy/start.sh \"$APP_DIR/start.sh\" && chmod +x \"$APP_DIR/start.sh\"" >&2
    echo "       sed \"s|__APP_DIR__|$APP_DIR|g\" deploy/com.libretv.server.plist > \"$PLIST\"" >&2
    echo "       launchctl bootstrap \"$DOMAIN\" \"$PLIST\"" >&2
  fi
  echo "  ⚠️ 降级：launchd 未能接管，改用 nohup 直接启动（日志追加到 $APP_DIR/logs/）" >&2
  echo "     这是**降级路径**：进程不会随登录自启，也不会在崩溃后被拉起，" >&2
  echo "     且可能随当前会话结束被系统回收。根本原因是 launchd 用户域异常" >&2
  echo "     （典型报错 Bootstrap failed: 5: Input/output error）。" >&2
  echo "     建议重启机器修复 launchd 域（重启后 plist 会自动加载，服务随之恢复托管）。" >&2
  ( cd "$APP_DIR" && nohup ./start.sh >>"$APP_DIR/logs/libretv.out.log" 2>>"$APP_DIR/logs/libretv.err.log" & )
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
