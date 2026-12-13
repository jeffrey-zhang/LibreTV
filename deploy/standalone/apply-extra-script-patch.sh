#!/bin/bash
# 让每个页面都加载本机增强脚本 /ltv-extra.js（观看历史集数核对与更新提示、播放页观看历史按钮、首页片源推荐）。
# 做法：在根布局的客户端 chunk 末尾追加一小段加载代码，并把 chunk 换个文件名（绕过浏览器长缓存），
# 同步更新 .next 里的引用，最后重启服务。幂等：已注入过就跳过。升级 LibreTV 后需要重新执行一次。
set -euo pipefail
cd "$(dirname "$0")/.."

MARK="ltv-extra.js"
LOADER=';(function(){try{if(!document.querySelector("script[data-ltvx]")){var s=document.createElement("script");s.async=true;s.setAttribute("data-ltvx","1");s.src="/ltv-extra.js";document.head.appendChild(s);}}catch(e){}})();'

[ -f public/ltv-extra.js ] || { echo "缺少 public/ltv-extra.js"; exit 1; }

shopt -s nullglob
files=(.next/static/chunks/app/layout-*.js)
[ "${#files[@]}" -gt 0 ] || { echo "没找到 .next/static/chunks/app/layout-*.js"; exit 1; }

python3 - "$MARK" "$LOADER" <<'PY'
import glob, os, re, sys
mark, loader = sys.argv[1], sys.argv[2]
files = sorted(glob.glob('.next/static/chunks/app/layout-*.js'))
targets = []
for p in files:
    try:
        t = open(p, encoding='utf-8').read()
    except OSError:
        continue
    if mark in t:
        print('已经注入过：' + p)
        sys.exit(0)
    targets.append(p)
if not targets:
    print('!! 没找到可注入的 layout chunk')
    sys.exit(1)
p = targets[0]
t = open(p, encoding='utf-8').read()
if not t.rstrip().endswith(']);'):
    print('!! layout chunk 结尾格式与预期不符，未修改：' + p)
    sys.exit(1)
os.makedirs('tools/ui-backup', exist_ok=True)
bak = os.path.join('tools/ui-backup', os.path.basename(p) + '.orig')
if not os.path.exists(bak):
    open(bak, 'w', encoding='utf-8').write(t)
with open(p, 'a', encoding='utf-8') as fh:
    fh.write('\n' + loader + '\n')
old = os.path.basename(p)
new = re.sub(r'\.js$', '-ltvx.js', old)
new_path = os.path.join(os.path.dirname(p), new)
os.rename(p, new_path)
old_b, new_b = old.encode(), new.encode()
changed = 0
for dirpath, _, filenames in os.walk('.next'):
    for fn in filenames:
        fp = os.path.join(dirpath, fn)
        try:
            data = open(fp, 'rb').read()
        except OSError:
            continue
        if old_b in data:
            open(fp, 'wb').write(data.replace(old_b, new_b))
            changed += 1
print('已注入：' + old + ' -> ' + new + '（更新引用 ' + str(changed) + ' 个文件）')
PY

launchctl kickstart -k "gui/$(id -u)/com.libretv.server" 2>/dev/null || true
for _ in $(seq 1 30); do
  sleep 0.5
  curl -s -o /dev/null --max-time 1 --noproxy '*' http://127.0.0.1:8080/api/status && break
done
echo "完成，服务已重启。"
