#!/bin/bash
# 关闭 LibreTV 的登录验证（本机自用，打开即看，不用输密码）
# 原理：把编译产物里的「会话 Cookie 校验」改成恒真，API 守卫和 /api/status 都直接放行。
# 升级 LibreTV 后需要重新执行一次；想恢复密码登录执行 tools/enable-auth.sh
set -euo pipefail
cd "$(dirname "$0")/.."

OLD='if(!a)return!1;for(let b of a.split(";"))'
NEW='if(!0)return!0;for(let b of a.split(";"))'

mkdir -p tools/auth-backup
files=(
  .next/server/chunks/378.js
  .next/server/app/api/status/route.js
  .next/server/app/api/auth/route.js
  .next/server/app/api/publish/route.js
)

for f in "${files[@]}"; do
  [ -f "$f" ] || { echo "跳过（不存在）: $f"; continue; }
  bak="tools/auth-backup/$(echo "$f" | tr '/' '_')"
  [ -f "$bak" ] || cp "$f" "$bak"
  python3 - "$f" "$OLD" "$NEW" <<'PY'
import sys
path, old, new = sys.argv[1], sys.argv[2], sys.argv[3]
t = open(path, encoding='utf-8').read()
if new in t:
    print('已经是免登录状态:', path)
    sys.exit(0)
if old not in t:
    print('!! 未找到校验标记，版本可能已变，未修改:', path)
    sys.exit(1)
open(path, 'w', encoding='utf-8').write(t.replace(old, new, 1))
print('已改为免登录:', path)
PY
done

launchctl kickstart -k gui/$(id -u)/com.libretv.server 2>/dev/null || true
for _ in $(seq 1 30); do sleep 0.5; curl -s -o /dev/null --max-time 1 http://127.0.0.1:8080/api/status && break; done
echo
echo "完成，服务已重启。浏览器刷新即可，不再需要密码。"
