#!/bin/bash
#
# LibreTV 启动脚本（模板）
#
# 用途：由 launchd（com.libretv.server）调用，也可手动执行。
# 部署时把它复制到**程序目录根下**（与 server.js 同级），并赋予可执行位：
#
#   cp deploy/start.sh ~/Applications/LibreTV/start.sh
#   chmod +x ~/Applications/LibreTV/start.sh
#
# 行为：
#   1. cd 到脚本所在目录（launchd 的 WorkingDirectory 之外也能正确工作）
#   2. 若同目录有 .env，则以「set -a」方式注入全部变量（代理、密码、缓存参数都在里面）
#   3. 单实例保护：端口已被监听时拒绝启动并退出 1（见下）
#   4. exec node server.js（exec 让 node 直接接管 PID，launchd 的 KeepAlive 才能
#      观察到真实的退出码与信号；用 `node server.js &` 会让 KeepAlive 只看到 shell）
#
# 端口：取环境变量 `PORT`，缺省 8080。注意 .env 里的 PORT 优先级更高——因为 .env
# 是在判断端口之前注入的，这与服务实际监听的端口保持一致（否则会去检查一个错的端口）。
#
# 为什么需要单实例保护：launchd 的 KeepAlive 会拉起进程，而「手动 ./start.sh」
# 「旧脚本的 nohup 兜底」也可能同时存在。两个 node 抢 8080 时，后启动的那个
# 绑定失败退出，KeepAlive 又拉起它，形成每 10 秒一次的崩溃循环，日志被刷满，
# 真正的错误反而看不见。宁可明确拒绝启动。

set -euo pipefail

cd "$(dirname "$0")"

if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi

PORT="${PORT:-8080}"

# ---- 单实例保护 ----
#
# 用 lsof 判断（macOS 自带，`ss` 不存在、`netstat` 输出格式不稳）。
# 两个细节：
#  1. `|| true`：lsof 在「没有匹配的监听者」时返回 1，`set -e` 会把它当成错误
#     直接退出——那恰好是端口空闲、应该继续启动的情况。必须吞掉退出码。
#  2. 复查一次：`launchctl kickstart -k` 是「先 SIGTERM 再拉起」，旧进程收到信号后
#     还要一点时间释放监听套接字。立刻判断会误伤正常重启。sleep 1 后仍被占用，
#     才是真的双实例。
port_busy() {
  local listeners
  # shellcheck disable=SC2155
  listeners="$(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN 2>/dev/null || true)"
  [ -n "$listeners" ]
}

if port_busy; then
  sleep 1
  if port_busy; then
    printf '[%s] 启动中止：端口 %s 已被占用（可能已有实例在运行）\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$PORT" >&2
    printf '[%s] 占用者：\n' "$(date '+%Y-%m-%d %H:%M:%S')" >&2
    lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >&2 2>/dev/null || true
    printf '[%s] 如需重启受 launchd 托管的实例，请用：launchctl kickstart -k "gui/%s/com.libretv.server"\n' \
      "$(date '+%Y-%m-%d %H:%M:%S')" "$(id -u)" >&2
    exit 1
  fi
fi

export NODE_ENV=production
export NEXT_TELEMETRY_DISABLED=1

# NODE_BIN 可覆盖（例如 /opt/homebrew/bin/node）；launchd 的 PATH 里已含 homebrew 目录
exec "${NODE_BIN:-node}" server.js
