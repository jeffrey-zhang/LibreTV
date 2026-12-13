#!/bin/bash
# 在首页顶栏「直播」前面加一个「点播」链接，跳转到聚合发现页 /discover.html
# 原理：在编译后的客户端 chunk 里给 header 的 nav 插入一个普通 <a> 标签（Next Link 会拦截
# 客户端路由，静态文件必须用原生 a），然后改文件名并同步更新所有引用，绕过浏览器长缓存。
# 升级 LibreTV 后需要重新执行一次。
set -euo pipefail
cd "$(dirname "$0")/.."

A_OLD='className:"hidden sm:flex items-center gap-1 ml-auto",children:[(0,s.jsx)(en,{href:"/live"'
A_NEW='className:"hidden sm:flex items-center gap-1 ml-auto",children:[(0,s.jsx)("a",{href:"/discover.html",className:"px-2.5 py-1.5 rounded-md text-sm transition-colors text-muted hover:text-content",children:"点播"}),(0,s.jsx)(en,{href:"/live"'
B_OLD='children:[(0,s.jsx)(ea,{href:"/live",active:"/live"===a,icon:"bolt"'
B_NEW='children:[(0,s.jsx)("a",{href:"/discover.html",className:"flex items-center gap-2 rounded-lg px-3 py-2.5 text-sm text-muted hover:bg-hover hover:text-content transition-colors",children:"点播"}),(0,s.jsx)(ea,{href:"/live",active:"/live"===a,icon:"bolt"'

python3 - "$A_OLD" "$A_NEW" "$B_OLD" "$B_NEW" <<'PY'
import os, sys, glob, re, hashlib
a_old, a_new, b_old, b_new = sys.argv[1:5]
targets = []
for p in glob.glob('.next/static/chunks/*.js'):
    try:
        t = open(p, encoding='utf-8').read()
    except Exception:
        continue
    if 'href:"/discover.html"' in t:
        print('已经打过补丁:', p)
        sys.exit(0)
    if a_old in t and b_old in t:
        targets.append(p)

if not targets:
    print('!! 没找到 header 导航代码（版本可能已变），请手动处理')
    sys.exit(1)

for p in targets:
    t = open(p, encoding='utf-8').read()
    t = t.replace(a_old, a_new, 1).replace(b_old, b_new, 1)
    # 换新文件名（原文件名带内容 hash，改名可绕过浏览器缓存）
    old_name = os.path.basename(p)
    new_name = re.sub(r'\.js$', '.nav1.js', old_name)
    new_path = os.path.join(os.path.dirname(p), new_name)
    open(new_path, 'w', encoding='utf-8').write(t)
    # 更新所有引用
    old_b = old_name.encode()
    new_b = new_name.encode()
    changed = 0
    for dirpath, _, filenames in os.walk('.next'):
        for fn in filenames:
            fp = os.path.join(dirpath, fn)
            try:
                data = open(fp, 'rb').read()
            except Exception:
                continue
            if old_b in data:
                open(fp, 'wb').write(data.replace(old_b, new_b))
                changed += 1
    os.remove(p)
    print('已打补丁:', p, '->', new_name, '| 更新引用', changed, '个文件')
PY

launchctl kickstart -k gui/$(id -u)/com.libretv.server 2>/dev/null || true
for _ in $(seq 1 30); do sleep 0.5; curl -s -o /dev/null --max-time 1 http://127.0.0.1:8080/api/status && break; done
echo "完成，已重启服务。浏览器强制刷新（Cmd+Shift+R）后首页顶栏应出现「点播」。"
