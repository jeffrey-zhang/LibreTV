#!/bin/bash
# 宽屏自适应补丁：把 tools/ui-wide.css 注入到页面引用的 CSS 末尾，并换一个新文件名
# （绕过浏览器长缓存），同步更新 .next 里所有引用，最后重启服务。幂等，可重复执行。
# 全新安装或升级 LibreTV 后：页面引用的是官方原版 CSS，脚本会以它为基础生成 libretv-wide.css。
set -euo pipefail
cd "$(dirname "$0")/.."

SRC="tools/ui-wide.css"
MARK="/* ==== LibreTV wide-screen patch ==== */"
[ -f "$SRC" ] || { echo "缺少 $SRC"; exit 1; }

# 1) 当前被引用的补丁样式文件（libretv-wide*.css）
CUR="$(grep -rhoE 'libretv-wide[0-9]*\.css' .next/server 2>/dev/null | sort -u | head -1 || true)"
if [ -z "$CUR" ]; then
  # 全新安装 / 升级后：以页面当前引用的 CSS 为基础
  BASE_NAME="$(grep -rhoE '/_next/static/css/[0-9a-f]+\.css' .next/server 2>/dev/null | sort -u | head -1 | xargs basename 2>/dev/null || true)"
  [ -n "$BASE_NAME" ] || { echo "没找到页面引用的 CSS 文件（.next 不完整？）"; exit 1; }
  cp ".next/static/css/$BASE_NAME" .next/static/css/libretv-wide.css
  python3 - "$BASE_NAME" <<'PY'
import os, sys
old = sys.argv[1].encode()
new = b'libretv-wide.css'
for dirpath, _, filenames in os.walk('.next'):
    for fn in filenames:
        p = os.path.join(dirpath, fn)
        try:
            data = open(p, 'rb').read()
        except OSError:
            continue
        if old in data:
            open(p, 'wb').write(data.replace(old, new))
PY
  CUR="libretv-wide.css"
  echo "以 $BASE_NAME 为基础生成 $CUR"
fi
FILE=".next/static/css/$CUR"
[ -f "$FILE" ] || { echo "文件不存在：$FILE"; exit 1; }

# 2) 去掉上一次注入的补丁块（从 MARK 到文件末尾），再追加新的
python3 - "$FILE" "$MARK" "$SRC" <<'PY'
import sys
path, mark, src = sys.argv[1], sys.argv[2], sys.argv[3]
with open(path, 'r', encoding='utf-8') as fh:
    text = fh.read()
idx = text.find(mark)
if idx != -1:
    text = text[:idx].rstrip() + '\n'
with open(src, 'r', encoding='utf-8') as fh:
    patch = fh.read()
with open(path, 'w', encoding='utf-8') as fh:
    fh.write(text + '\n' + mark + '\n' + patch + '\n')
PY

# 3) 换新文件名：libretv-wide.css -> libretv-wide2.css -> libretv-wide3.css ...
NUM="$(echo "$CUR" | sed -E 's/libretv-wide([0-9]*)\.css/\1/')"
if [ -z "$NUM" ]; then NEXT_NUM=2; else NEXT_NUM=$((NUM + 1)); fi
NEW="libretv-wide$NEXT_NUM.css"
mv "$FILE" ".next/static/css/$NEW"

# 4) 更新 .next 里对旧文件名的所有引用
python3 - "$CUR" "$NEW" <<'PY'
import os, sys
old, new = sys.argv[1].encode(), sys.argv[2].encode()
changed = 0
for dirpath, _, filenames in os.walk('.next'):
    for fn in filenames:
        p = os.path.join(dirpath, fn)
        try:
            data = open(p, 'rb').read()
        except OSError:
            continue
        if old in data:
            open(p, 'wb').write(data.replace(old, new))
            changed += 1
print('已更新引用：' + str(changed) + ' 个文件')
PY

launchctl kickstart -k "gui/$(id -u)/com.libretv.server" 2>/dev/null || true
for _ in $(seq 1 30); do
  sleep 0.5
  curl -s -o /dev/null --max-time 1 --noproxy '*' http://127.0.0.1:8080/api/status && break
done
echo "完成：$CUR -> ${NEW}，服务已重启。刷新浏览器即可看到效果。"
