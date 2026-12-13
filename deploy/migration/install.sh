#!/bin/bash
# LibreTV 迁移安装脚本
# 作用：把已经配置好的 LibreTV 安装到这台 Mac，设为登录自启，并做自检。
# 用法：bash install.sh
# 可选环境变量（一般不需要设置）：
#   LTV_APP_DIR        安装目录，必须以 /LibreTV 结尾（默认 ~/Applications/LibreTV）
#   LTV_LAUNCHER_DIR   启动器 LibreTV.app 的存放位置（默认 /Applications）
#   LTV_NODE           指定 node 可执行文件路径
#   LTV_SKIP_LAUNCH=1  只安装文件，不注册、不启动服务（测试用）

set -euo pipefail

SRC="$(cd "$(dirname "$0")" && pwd)"
APP_DIR="${LTV_APP_DIR:-$HOME/Applications/LibreTV}"
LAUNCHER_DIR="${LTV_LAUNCHER_DIR:-/Applications}"
LABEL="com.libretv.server"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
BASE="http://127.0.0.1:8080"

say() { printf '%s\n' "$*"; }
die() { printf '\n错误：%s\n' "$*" >&2; exit 1; }
http_code() { curl -s -o /dev/null -w '%{http_code}' --max-time 8 --noproxy '*' "$1" 2>/dev/null || true; }

# ---------- 0) 检查安装包 ----------
[ -f "$SRC/app/server.js" ] || die "找不到 app 目录，请在解压后的 LibreTV-migration 目录里运行本脚本"
case "$APP_DIR" in
  */LibreTV) ;;
  *) die "安装目录必须以 /LibreTV 结尾：$APP_DIR" ;;
esac

# ---------- 1) Node.js ----------
NODE_BIN="${LTV_NODE:-}"
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
  if [ -z "$NODE_BIN" ]; then
    for p in /opt/homebrew/bin/node /usr/local/bin/node; do
      if [ -x "$p" ]; then NODE_BIN="$p"; break; fi
    done
  fi
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  die "没有找到 Node.js（需要 18 以上）。请先安装：brew install node"
fi
NODE_MAJOR="$("$NODE_BIN" -e 'process.stdout.write(process.versions.node.split(".")[0])' 2>/dev/null || echo 0)"
if ! [ "$NODE_MAJOR" -ge 18 ] 2>/dev/null; then
  die "Node.js 版本过低（需要 18 以上），当前：$("$NODE_BIN" -v 2>/dev/null)"
fi
# 解析符号链接得到真实路径（防火墙放行时要用）
resolve_node() {
  local bin="$1" link dir
  if [ ! -L "$bin" ]; then printf '%s\n' "$bin"; return 0; fi
  link="$(readlink "$bin")"
  case "$link" in
    /*) dir="$(dirname "$link")" ;;
    *) dir="$(dirname "$bin")/$(dirname "$link")" ;;
  esac
  if ! dir="$(cd -P "$dir" 2>/dev/null && pwd)"; then printf '%s\n' "$bin"; return 0; fi
  printf '%s\n' "$dir/$(basename "$link")"
}
NODE_REAL="$(resolve_node "$NODE_BIN")"
say "Node.js：$("$NODE_BIN" -v)　路径：$NODE_REAL"

# ---------- 2) 停掉旧服务 ----------
SKIP_LAUNCH="${LTV_SKIP_LAUNCH:-0}"
if [ "$SKIP_LAUNCH" != "1" ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
fi

# ---------- 3) 复制程序 ----------
mkdir -p "$(dirname "$APP_DIR")"
if [ -d "$APP_DIR" ]; then
  OLD="$APP_DIR.bak.$(date +%Y%m%d%H%M%S)"
  say "发现旧目录，先备份为：$OLD"
  mv "$APP_DIR" "$OLD"
fi
mkdir -p "$APP_DIR/logs"
( cd "$SRC/app" && tar -cf - . ) | ( cd "$APP_DIR" && tar -xf - )
mkdir -p "$APP_DIR/logs"
/usr/bin/xattr -cr "$APP_DIR" 2>/dev/null || true
say "程序已复制到：$APP_DIR"

# ---------- 4) 启动脚本（使用本机的 node 路径） ----------
cat > "$APP_DIR/start.sh" <<EOF
#!/bin/bash
# LibreTV 启动脚本：读取同目录 .env 后启动服务（launchd 调用的就是它）
set -euo pipefail
cd "\$(dirname "\$0")"
if [ -f .env ]; then
  set -a
  # shellcheck disable=SC1091
  . ./.env
  set +a
fi
export NODE_ENV=production
export NEXT_TELEMETRY_DISABLED=1
exec "$NODE_REAL" server.js
EOF
chmod 700 "$APP_DIR/start.sh"

# ---------- 5) 这台 Mac 的局域网地址 ----------
LAN_IP=""
IFACE="$(route -n get 8.8.8.8 2>/dev/null | awk '/interface:/{print $2}' || true)"
for i in "$IFACE" en0 en1 en2; do
  [ -n "$i" ] || continue
  ip="$(ipconfig getifaddr "$i" 2>/dev/null || true)"
  case "$ip" in
    192.168.*|10.*|172.16.*|172.17.*|172.18.*|172.19.*|172.2?.*|172.30.*|172.31.*)
      LAN_IP="$ip"; break ;;
  esac
done
HOST_NAME="$(scutil --get LocalHostName 2>/dev/null || true | tr ' ' '-')"
if [ -n "$LAN_IP" ]; then
  say "本机局域网 IP：${LAN_IP}　主机名：$HOST_NAME"
else
  say "没有识别到局域网 IP，主机名：$HOST_NAME"
fi

# ---------- 6) TVBox 配置改成这台 Mac 的地址 ----------
# 模板（public/tvbox.json）里的示例地址是 192.168.1.100（聚合接口 + 精选直播各一处）
# 与 your-mac.local（主机名那条），这里替换成本机实际地址。
TVBOX="$APP_DIR/public/tvbox.json"
if [ -f "$TVBOX" ]; then
  if [ -n "$LAN_IP" ]; then
    /usr/bin/sed -i '' -e 's#http://192\.168\.1\.100:8080#http://'"$LAN_IP"':8080#g' "$TVBOX"
  elif [ -n "$HOST_NAME" ]; then
    /usr/bin/sed -i '' -e 's#http://192\.168\.1\.100:8080#http://'"$HOST_NAME"'.local:8080#g' "$TVBOX"
  fi
  if [ -n "$HOST_NAME" ]; then
    /usr/bin/sed -i '' -e 's#http://your-mac\.local:8080#http://'"$HOST_NAME"'.local:8080#g' "$TVBOX"
  elif [ -n "$LAN_IP" ]; then
    # 取不到主机名时退回 IP，避免模板占位符 your-mac.local 留在配置里
    /usr/bin/sed -i '' -e 's#http://your-mac\.local:8080#http://'"$LAN_IP"':8080#g' "$TVBOX"
  fi
fi

# ---------- 7) 开机自启配置（launchd 用户代理） ----------
cat > "$APP_DIR/$LABEL.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/bash</string>
    <string>$APP_DIR/start.sh</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$APP_DIR</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ProcessType</key>
  <string>Interactive</string>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>StandardOutPath</key>
  <string>$APP_DIR/logs/libretv.out.log</string>
  <key>StandardErrorPath</key>
  <string>$APP_DIR/logs/libretv.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
</dict>
</plist>
EOF

# ---------- 8) 启动器 LibreTV.app ----------
if ! mkdir -p "$LAUNCHER_DIR" 2>/dev/null || [ ! -w "$LAUNCHER_DIR" ]; then
  LAUNCHER_DIR="$HOME/Applications"
  mkdir -p "$LAUNCHER_DIR"
fi
if [ -d "$LAUNCHER_DIR/LibreTV.app" ]; then
  rm -rf "$LAUNCHER_DIR/LibreTV.app"
fi
cp -R "$SRC/launcher/LibreTV.app" "$LAUNCHER_DIR/LibreTV.app"
/usr/bin/xattr -cr "$LAUNCHER_DIR/LibreTV.app" 2>/dev/null || true
/usr/bin/codesign --force --deep --sign - "$LAUNCHER_DIR/LibreTV.app" >/dev/null 2>&1 || true
say "启动器已安装：$LAUNCHER_DIR/LibreTV.app"

# ---------- 9) 注册并启动服务 ----------
if [ "$SKIP_LAUNCH" != "1" ]; then
  mkdir -p "$HOME/Library/LaunchAgents"
  cp "$APP_DIR/$LABEL.plist" "$PLIST"
  launchctl bootstrap "gui/$(id -u)" "$PLIST"
  for _ in $(seq 1 40); do
    sleep 0.5
    if [ "$(http_code "$BASE/api/status")" = "200" ]; then break; fi
  done
fi

# ---------- 10) 自检 ----------
FAIL=0
STATUS="$(curl -s --max-time 8 --noproxy '*' "$BASE/api/status" 2>/dev/null || true)"
if [ -z "$STATUS" ]; then
  say ""
  say "自检失败：服务没有响应。日志末尾："
  tail -20 "$APP_DIR/logs/libretv.err.log" 2>/dev/null || true
  exit 1
fi

NO_PW=0
case "$STATUS" in *'"verified":true'*) NO_PW=1 ;; esac
VOD_N="$(printf '%s' "$STATUS" | grep -o '"key":"env_[0-9]*"' | sort -u | wc -l | tr -d ' ')"
LIVE_N="$(printf '%s' "$STATUS" | grep -o '"key":"envlive_[0-9]*"' | sort -u | wc -l | tr -d ' ')"

say ""
say "================ 安装结果 ================"
say "安装目录：$APP_DIR"
if [ "$NO_PW" = "1" ]; then
  say "免密码访问：正常"
else
  say "免密码访问：异常，仍然需要密码。请在 $APP_DIR/.env 中加入 DISABLE_AUTH=1 后重启服务"
  FAIL=1
fi
# 期望的点播源数量以安装包里的 .env 为准（预置的数量会随版本变化，不写死）
WANT_VOD="$(grep '^DEFAULT_SOURCES=' "$APP_DIR/.env" 2>/dev/null | grep -o '"name"' | wc -l | tr -d ' ')"
if [ -n "$WANT_VOD" ] && [ "$WANT_VOD" != "0" ]; then
  say "点播源数量：${VOD_N}（应为 ${WANT_VOD}）　直播源数量：${LIVE_N}（应为 1）"
  if [ "$VOD_N" != "$WANT_VOD" ] || [ "$LIVE_N" != "1" ]; then FAIL=1; fi
else
  say "点播源数量：${VOD_N}　直播源数量：${LIVE_N}（应为 1）"
  if [ "$LIVE_N" != "1" ]; then FAIL=1; fi
fi
for p in / /discover.html /live /live-curated.m3u /tvbox.json /bl-catalog.json; do
  code="$(http_code "$BASE$p")"
  if [ "$code" = "200" ]; then
    say "  $p -> 正常"
  else
    say "  $p -> 异常（HTTP ${code}）"
    FAIL=1
  fi
done

if [ "$SKIP_LAUNCH" != "1" ] && [ -n "$LAN_IP" ]; then
  code="$(http_code "http://$LAN_IP:8080/api/status")"
  if [ "$code" != "200" ]; then
    # 偶发「只应答本机、不应答局域网地址」，重启一次服务即可恢复
    launchctl kickstart -k "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
    for _ in $(seq 1 20); do
      sleep 0.5
      if [ "$(http_code "$BASE/api/status")" = "200" ]; then break; fi
    done
    code="$(http_code "http://$LAN_IP:8080/api/status")"
  fi
  if [ "$code" = "200" ]; then
    say "局域网地址访问（http://$LAN_IP:8080）：正常"
  else
    say "局域网地址访问（http://$LAN_IP:8080）：失败（HTTP ${code}），多半是防火墙未放行，见下方说明"
    FAIL=1
  fi
fi

# ---------- 11) 防火墙 ----------
say ""
say "---------------- 防火墙 ----------------"
FW=/usr/libexec/ApplicationFirewall/socketfilterfw
fw_allowed() {
  $FW --listapps 2>/dev/null | grep -A1 -F "$NODE_REAL" | grep -q 'Allow incoming'
}
if [ ! -x "$FW" ]; then
  say "无法读取防火墙状态，请手动确认是否允许 node 接收传入连接"
elif $FW --getglobalstate 2>/dev/null | grep -q 'enabled'; then
  if fw_allowed; then
    say "防火墙已开启，并且已经允许 node 接收传入连接：正常"
  elif sudo -n true 2>/dev/null; then
    $FW --add "$NODE_REAL" >/dev/null 2>&1 || true
    $FW --unblockapp "$NODE_REAL" >/dev/null 2>&1 || true
    if fw_allowed; then
      say "已经在防火墙中放行 node：正常"
    else
      say "防火墙放行没有成功，请手动执行下面两条命令"
      FAIL=1
    fi
  else
    say "防火墙已开启。放行 node 需要管理员密码，请这台电脑的主人在终端里执行下面两条命令："
    FAIL=1
  fi
  if ! fw_allowed; then
    say "  sudo $FW --add $NODE_REAL"
    say "  sudo $FW --unblockapp $NODE_REAL"
    say "也可以在「系统设置」的「网络」里的防火墙选项中，添加上面这个 node 程序，并设为「允许传入连接」。"
  fi
else
  say "防火墙未开启，局域网设备可以直接访问"
fi

# ---------- 12) 睡眠设置提示 ----------
say ""
say "---------------- 睡眠设置（长期运行用）----------------"
pmset -g 2>/dev/null | grep -E '^ *(sleep|disksleep|displaysleep) ' || true
say "sleep 一行为 0 表示不会自动睡眠；否则请在「系统设置」的「能源」里关闭自动睡眠，显示器可以照常休眠。"

say ""
say "---------------- 访问地址 ----------------"
say "本机：$BASE"
if [ -n "$LAN_IP" ]; then
  say "局域网：http://$LAN_IP:8080"
fi
say "电视端 TVBox 配置地址：http://${LAN_IP:-$HOST_NAME.local}:8080/tvbox.json"
if [ "$FAIL" = "0" ]; then
  say ""
  say "结论：所有检查项都已通过。"
else
  say ""
  say "结论：有未通过的检查项，请把以上输出原样发给部署的人。"
fi
