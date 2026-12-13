#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""重新生成「耽美」精选目录 public/bl-catalog.json

采集站的分类里没有「耽美」，所以用一份人工维护的耽美标题清单去全部点播源逐个搜索，
只保留片名与清单严格匹配的条目（避免「镇魂街」「判官」这类误伤），
带上更新时间写入静态 JSON，发现页的「耽美」分类直接读它（加载快、可按时间筛选）。

用法：python3 tools/refresh-bl.py
（采集站目录变化不大，1-2 个月跑一次即可）
"""

import json, subprocess, urllib.parse, concurrent.futures as cf, time, re
UA='Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/122.0.0.0 Safari/537.36'
SOURCES=[
 ('env_0','非凡','https://api.ffzyapi.com/api.php/provide/vod'),
 ('env_1','金鹰','https://jyzyapi.com/api.php/provide/vod'),
 ('env_2','光速','https://api.guangsuapi.com/api.php/provide/vod'),
 ('env_3','360','https://360zy.com/api.php/provide/vod'),
 ('env_4','红牛','https://www.hongniuzy2.com/api.php/provide/vod'),
 ('env_5','魔都','https://caiji.moduapi.cc/api.php/provide/vod'),
 ('env_6','量子','https://lzzyapi.com/api.php/provide/vod'),
]
# 只保留辨识度高的耽美标题（避免「判官/千秋/上瘾/撒野」这类泛词误伤）
TITLES=[
 '陈情令','山河令','天官赐福','魔道祖师','天宝伏妖录','穿书自救指南','山河剑心','残次品',
 '人渣反派自救系统','二哈和他的白猫师尊','死亡万花筒','全球高考','我喜欢你的信息素',
 '一年生','黑帮少爷爱上我','语义错误','美丽的他','消失的初恋','到了30岁还是处男',
 '只因我们天生一对','爱情理论','与爱同居','深蓝之吻','以你的心诠释我的爱','亡者之谜','分诊处',
 '绝对BL','我成为了BL剧的主演','镇魂','上瘾','某某','撒野','破云','默读','判官','千秋','杀破狼','将进酒',
]
def get(u, timeout=10):
    p=subprocess.run(['curl','-s','--max-time',str(timeout),'--compressed','-A',UA,u],
        capture_output=True,text=True,env={'PATH':'/usr/bin:/bin:/usr/sbin:/sbin'})
    return p.stdout
def norm(s):
    return re.sub(r'[\s·:：\-—_.,，。!！?？()（）\[\]【】]','', s or '').lower()
def match(nm, title):
    n, t = norm(nm), norm(title)
    if not n or not t: return False
    if n == t: return True
    # 长标题允许前缀匹配（陈情令之生魂 / 天官赐福第二季）；短标题必须完全一致
    if len(t) >= 4 and n.startswith(t): return True
    return False
def job(args):
    key, name, api, title = args
    txt=get(api+'?ac=videolist&wd='+urllib.parse.quote(title))
    try:
        d=json.loads(txt); lst=d.get('list') or []
    except Exception:
        return []
    out=[]
    for x in lst:
        nm=x.get('vod_name') or ''
        if not match(nm, title): continue
        out.append({
            'vodId': str(x.get('vod_id') or ''), 'name': nm,
            'pic': x.get('vod_pic') or '', 'remarks': x.get('vod_remarks') or '',
            'year': x.get('vod_year') or '', 'score': x.get('vod_score') or '',
            'time': x.get('vod_time') or '', 'type': x.get('type_name') or '',
            'srcKey': key, 'srcName': name, 'srcUrl': api, 'match': title,
        })
    return out
t0=time.time()
tasks=[(k,n,a,t) for t in TITLES for (k,n,a) in SOURCES]
items={}
with cf.ThreadPoolExecutor(max_workers=12) as ex:
    for res in ex.map(job, tasks):
        for it in res:
            k=norm(it['name'])
            if k and k not in items: items[k]=it
lst=sorted(items.values(), key=lambda x: (x['time'] or ''), reverse=True)
print('耗时 %.1fs 去重 %d 部' % (time.time()-t0, len(lst)))
for it in lst[:25]:
    print('  ', it['name'], '|', it['time'], '|', it['type'], '|', it['srcName'])
out='/Users/jeffrey_zhang/Applications/LibreTV/public/bl-catalog.json'
json.dump(lst, open(out,'w'), ensure_ascii=False, indent=1)
print('written', out, len(lst))
print('\n提示：榜单目录已更新，建议备份到私有仓库：')
print('  bash ~/Documents/libretv-source-data/sync.sh')