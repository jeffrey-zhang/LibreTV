#!/bin/bash
# 恢复 LibreTV 的密码登录（从 tools/auth-backup 还原被修改的编译产物）
set -euo pipefail
cd "$(dirname "$0")/.."

shopt -s nullglob
baks=(tools/auth-backup/*)
[ ${#baks[@]} -gt 0 ] || { echo "没有备份可恢复（升级后本来就是原版）"; exit 0; }

for bak in "${baks[@]}"; do
  orig="$(basename "$bak" | tr '_' '/')"
  cp "$bak" "$orig"
  echo "已恢复: $orig"
done

launchctl kickstart -k gui/$(id -u)/com.libretv.server 2>/dev/null || true
echo "完成，已恢复密码登录（密码见 .env 的 PASSWORD）。"
