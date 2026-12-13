#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""刷新 LibreTV 的「精选直播」频道列表。

流程：拉取若干公开 M3U 订阅 -> 用站点自带的 /api/live/probe 逐频道探活
（分片级、带 Referer、验 #EXTM3U 前缀、采样吞吐）-> 再用真实播放路径复核 -> 只保留真的能播的频道 ->
去重、分组，写入 public/live-curated.m3u。

用法：
    python3 tools/refresh-live.py            # 增量刷新（探活结果缓存 7 天）
    python3 tools/refresh-live.py --full     # 忽略缓存，全部重新探活
    python3 tools/refresh-live.py --dry-run  # 只统计不写文件

站点需在运行中（默认 http://127.0.0.1:8080），密码从 ../.env 读取。
"""
import argparse, collections, http.cookiejar, json, os, re, sys, time
import urllib.parse, urllib.request

APP_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
BASE = os.environ.get('LIBRETV_BASE', 'http://127.0.0.1:8080')
CACHE_FILE = os.path.join(APP_DIR, 'tools', 'probe-cache.json')
OUT_FILE = os.path.join(APP_DIR, 'public', 'live-curated.m3u')
CACHE_OK_TTL = 7 * 86400
CACHE_FAIL_TTL = 1 * 86400
BATCH = 50

# 候选订阅：均为公开 M3U，命中率已在本机实测
LISTS = [
    {'name': 'vbskycn', 'url': 'https://raw.githubusercontent.com/vbskycn/iptv/master/tv/iptv4.m3u'},
    {'name': 'wwb521',  'url': 'https://raw.githubusercontent.com/wwb521/live/main/tv.m3u'},
    {'name': 'aptv',    'url': 'https://raw.githubusercontent.com/Kimentanm/aptv/master/m3u/iptv.m3u'},
    {'name': 'iptvorg', 'url': 'https://raw.githubusercontent.com/iptv-org/iptv/master/streams/cn.m3u',
     'name_filter': r'CCTV|卫视|上海|北京|湖南|浙江|江苏|东方|广东|深圳'},
    {'name': 'suxuang', 'url': 'https://raw.githubusercontent.com/suxuang/myIPTV/main/ipv4.m3u',
     'groups': {'港澳台频道', '卫视频道'}},
    # 下面几个列表只取央视和卫视频道：这两个分组最容易整批失效，需要更多备用线路
    {'name': 'jinlaoshu', 'url': 'https://raw.githubusercontent.com/jinlaoshu/TV/main/live.txt',
     'name_filter': r'CCTV|卫视'},
    {'name': 'jk2024988', 'url': 'https://raw.githubusercontent.com/jk2024988/TV2024/main/116.m3u',
     'name_filter': r'CCTV|卫视'},
    {'name': 'asdjkl6', 'url': 'https://raw.githubusercontent.com/asdjkl6/asdjkl6.github.io/tv/m3u/66.m3u',
     'name_filter': r'CCTV|卫视'},
    {'name': 'xibao999', 'url': 'https://raw.githubusercontent.com/xibao999/x/master/live.txt',
     'name_filter': r'CCTV|卫视'},
    {'name': 'murong507', 'url': 'https://raw.githubusercontent.com/murong507/PizazzGY/main/live.txt',
     'name_filter': r'CCTV|卫视'},
]

def read_password():
    env = os.path.join(APP_DIR, '.env')
    try:
        with open(env, encoding='utf-8') as f:
            for line in f:
                line = line.strip()
                if line.startswith('PASSWORD='):
                    return line.split('=', 1)[1].strip().strip("'\"")
    except OSError:
        pass
    return os.environ.get('PASSWORD', '')

class Client:
    def __init__(self, base, password):
        self.base = base.rstrip('/')
        self.cj = http.cookiejar.CookieJar()
        self.op = urllib.request.build_opener(
            urllib.request.ProxyHandler({}), urllib.request.HTTPCookieProcessor(self.cj))
        self.password = password

    def req(self, path, data=None, timeout=240):
        body, headers = None, {}
        if data is not None:
            body = json.dumps(data).encode()
            headers['Content-Type'] = 'application/json'
        r = urllib.request.Request(self.base + path, data=body, headers=headers)
        with self.op.open(r, timeout=timeout) as resp:
            return resp.status, resp.read()

    def login(self):
        self.req('/api/auth', {'password': self.password})

    def playlist(self, url):
        _, b = self.req('/api/live/playlist?url=' + urllib.parse.quote(url, safe=''), timeout=120)
        return json.loads(b).get('channels') or []

    def probe(self, urls):
        _, b = self.req('/api/live/probe', {'urls': urls})
        d = json.loads(b)
        return d.get('results') if isinstance(d, dict) else d

    def stream_ok(self, url):
        """用真实播放路径（直播流代理）取一小段数据，确认这条线路现在能播"""
        try:
            req = urllib.request.Request(
                self.base + '/api/live/stream?url=' + urllib.parse.quote(url, safe=''))
            with self.op.open(req, timeout=15) as resp:
                head = resp.read(512)
                return resp.status == 200 and len(head) > 0
        except Exception:
            return False

# ---------- 频道名归一化 / 分组 ----------
_QUALITY_RE = re.compile(
    r'[\(\[（【]\s*(?:\d{3,4}[pi]|4k|8k|hd|fhd|uhd|sd|not 24/7|geo-blocked|geo blocked)\s*[\)\]）】]',
    re.I)
_EXTRA_RE = re.compile(r'\s*(?:高清|超清|蓝光|标清|4k|8k|hd|fhd|uhd)\s*$', re.I)
_JUNK_RE = re.compile(r'支持作者|^CCTV\s*$|^CCTV\d{5,}$|^[\s,，、]+$|^.{0,1}$')

def norm_name(name):
    s = _QUALITY_RE.sub('', name or '')
    s = re.sub(r'\s+', ' ', s).strip()
    s = _EXTRA_RE.sub('', s).strip()
    s = s.replace('＋', '+')
    # 去掉表情、星号、空格等装饰符号（不同列表里同一个频道常带 ❤️ ⭐ *** 之类的标记）
    s = re.sub(r'[^\w\u4e00-\u9fff+]', '', s)
    s = re.sub(r'(?i)^cctv', 'CCTV', s)
    # CCTV-3综艺、CCTV3、CCTV3综艺 是同一个频道，合并成一个键；
    # CCTV第一剧场、CCTV风云剧场这类是独立频道，保持原样
    m = re.match(r'^CCTV(\d{1,2})\+$', s)
    if m:
        return 'CCTV%s+' % m.group(1)
    m = re.match(r'^CCTV(\d{1,2})(?:plus)?(?:综合|综艺|财经|电影|电视剧|戏曲|体育|赛事|纪录|纪录片|新闻|中文国际|美洲|欧洲|社会与法|国防军事|少儿|英语|法语|西语|阿语)?$', s)
    if m:
        return 'CCTV' + m.group(1)
    if '春晚' in s:
        m = re.search(r'((?:19|20)\d{2})', s)
        if m:
            return '春晚' + m.group(1)
    return s

def clean_display(name, key):
    s = _QUALITY_RE.sub('', name or '')
    # 显示名去掉表情、星号、井号等装饰符号
    s = re.sub(r'[^\w\u4e00-\u9fff+\s()\[\]·-]', '', s)
    s = re.sub(r'\s+', ' ', s).strip(' ,，、|-*#')
    if key.startswith('春晚'):
        return key
    if re.match(r'(?i)^CCTV\d*\+?$', key):
        return key.upper()
    m = re.match(r'(?i)^CCTV[\s-]*(\d+)\s+(.+)$', key)
    if m:
        return 'CCTV%s %s' % (m.group(1), m.group(2))
    return s or key

def group_of(ch):
    name = ch['name']
    src_group = ch.get('group') or ''
    n = norm_name(name)
    if re.search(r'(?i)^CCTV|^CGTN|央视', n) or 'CGTN' in name.upper():
        return '央视频道'
    if '卫视' in name:
        return '卫视频道'
    if '电影' not in name and ('港澳台' in src_group or re.search(r'翡翠|明珠|TVB|台视|中视|华视|民视|香港|澳门|台湾', name)):
        return '港澳台'
    if '春晚' in name or '春晚' in src_group:
        return '春晚'
    if re.search(r'少儿|动漫|动画|七龙珠|柯南|哆啦A梦|喜羊羊|灌篮|猫和老鼠|EBS', name):
        return '儿童频道'
    if '电影' in name or '影院' in name or '剧场' in name or src_group == '电影频道':
        return '电影频道'
    if src_group == '纪录频道' or '纪录' in name:
        return '纪录频道'
    if '地方频道' in src_group or re.search(r'新闻|公共|综合|生活|影视|都市|一套|汉语|频道|4K$', name):
        return '地方频道'
    return '其他频道'

LEVEL_RANK = {'segment': 3, 'manifest': 2, 'head': 1, None: 0}

def load_cache(full):
    if full or not os.path.exists(CACHE_FILE):
        return {}
    try:
        with open(CACHE_FILE, encoding='utf-8') as f:
            return json.load(f)
    except Exception:
        return {}

def cache_fresh(entry, ok):
    ttl = CACHE_OK_TTL if ok else CACHE_FAIL_TTL
    return time.time() - float(entry.get('ts') or 0) < ttl

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--full', action='store_true', help='忽略缓存全部重新探活')
    ap.add_argument('--dry-run', action='store_true', help='只统计不写文件')
    args = ap.parse_args()

    password = read_password()
    if not password:
        sys.exit('未找到 PASSWORD（读 ../.env 或环境变量）')
    c = Client(BASE, password)
    c.login()

    cache = load_cache(args.full)
    channels = []
    for spec in LISTS:
        try:
            chs = c.playlist(spec['url'])
        except Exception as e:
            print("[跳过] %s: 拉取失败 %s" % (spec['name'], e))
            continue
        picked = []
        for ch in chs:
            if spec.get('groups') and (ch.get('group') or '') not in spec['groups']:
                continue
            if spec.get('name_filter') and not re.search(spec['name_filter'], ch.get('name') or ''):
                continue
            ch = dict(ch)
            ch['list'] = spec['name']
            picked.append(ch)
        print("[订阅] %s: 候选 %d/%d" % (spec['name'], len(picked), len(chs)))
        channels.extend(picked)

    by_url = {}
    for ch in channels:
        by_url.setdefault(ch['url'], ch)
    print("去重后待检查频道: %d" % len(by_url))

    todo = [u for u in by_url if not (u in cache and cache_fresh(cache[u], cache[u].get('ok')))]
    print("命中缓存: %d，需要探活: %d" % (len(by_url) - len(todo), len(todo)))
    for i in range(0, len(todo), BATCH):
        batch = todo[i:i + BATCH]
        try:
            results = c.probe(batch) or []
        except Exception as e:
            print("  [探活失败] 批次 %d: %s" % (i // BATCH + 1, e))
            continue
        got = {r.get('url'): r for r in results}
        for u in batch:
            r = got.get(u) or {}
            cache[u] = {'ok': bool(r.get('ok')), 'level': r.get('level'),
                        'kbps': r.get('kbps') or 0, 'ts': time.time()}
        ok_n = sum(1 for u in cache if cache[u].get('ok'))
        print("  批次 %d/%d: 累计可播 %d" % (i // BATCH + 1, (len(todo) + BATCH - 1) // BATCH, ok_n))
        time.sleep(0.2)

    if not args.dry_run:
        os.makedirs(os.path.dirname(CACHE_FILE), exist_ok=True)
        with open(CACHE_FILE, 'w', encoding='utf-8') as f:
            json.dump(cache, f)

    # 可播频道按归一化名称去重，取质量最好的一条
    best = {}
    for u, ch in by_url.items():
        e = cache.get(u) or {}
        if not e.get('ok'):
            continue
        key = norm_name(ch['name']) or ch['name']
        score = (LEVEL_RANK.get(e.get('level'), 0), e.get('kbps') or 0, -len(ch['name']))
        best.setdefault(key, []).append((score, ch, e))
    for key in best:
        best[key].sort(key=lambda x: x[0], reverse=True)
        del best[key][3:]

    # 探活通过的线路，再用真实播放路径（直播流代理）复核一次：
    # 偶尔有线路「分片能取到、但走代理播放失败」，这种情况换下一条候选
    rows = []
    for key, cands in best.items():
        chosen = None
        for score, ch, e in cands:
            if _JUNK_RE.search(ch['name'] or ''):
                continue
            # 只保留 CCTV1-17 这些真实存在的频道编号，丢掉「CCTV」「CCTV56」之类的脏数据
            m = re.match(r'^CCTV(\d+)$', key)
            if key == 'CCTV' or (m and not 1 <= int(m.group(1)) <= 17):
                continue
            if c.stream_ok(ch['url']):
                chosen = (score, ch, e)
                break
        if chosen is None:
            continue
        score, ch, e = chosen
        rows.append({
            'name': clean_display(ch['name'], key),
            'key': key,
            'url': ch['url'],
            'logo': ch.get('logo') or '',
            'tvgId': ch.get('tvgId') or key,
            'group': group_of(ch),
            'kbps': e.get('kbps') or 0,
        })

    order = ['央视频道', '卫视频道', '港澳台', '地方频道', '电影频道', '纪录频道', '春晚', '儿童频道', '其他频道']

    def sort_key(r):
        g = r['group']
        gi = order.index(g) if g in order else 99
        if g == '央视频道':
            m = re.match(r'(?i)^CCTV(\d+)(\+?)$', r['key'])
            if m:
                return (gi, int(m.group(1)), 1 if m.group(2) else 0)
            return (gi, 999, 0)
        if g == '春晚':
            m = re.search(r'(19|20)\d{2}', r['name'])
            return (gi, int(m.group(0)) if m else 0, 0)
        return (gi, 0, r['key'])

    rows.sort(key=sort_key)

    stats = collections.Counter(r['group'] for r in rows)
    print("\n=== 精选结果 ===")
    for g in order:
        if stats.get(g):
            print("  %s: %d" % (g, stats[g]))
    print("  合计: %d 个可播频道" % len(rows))

    if args.dry_run:
        return

    lines = ['#EXTM3U', '#PLAYLIST:LibreTV 精选直播',
             '# 由 tools/refresh-live.py 于 %s 自动生成' % time.strftime('%Y-%m-%d %H:%M'),
             '# 共 %d 个频道，均已通过分片级探活和播放复核' % len(rows)]
    for r in rows:
        attrs = ['tvg-id="%s"' % r['tvgId'], 'tvg-name="%s"' % r['key']]
        if r['logo']:
            attrs.append('tvg-logo="%s"' % r['logo'])
        attrs.append('group-title="%s"' % r['group'])
        lines.append('#EXTINF:-1 ' + ' '.join(attrs) + ',' + r['name'])
        lines.append(r['url'])
    with open(OUT_FILE, 'w', encoding='utf-8') as f:
        f.write('\n'.join(lines) + '\n')
    print("\n已写入 %s" % OUT_FILE)
    try:
        c.req('/api/live/playlist?force=1&url=' + urllib.parse.quote(
            'http://127.0.0.1:8080/' + os.path.basename(OUT_FILE), safe=''), timeout=120)
        print('站点播放列表缓存已刷新')
    except Exception as e:
        print('刷新站点缓存失败（可在网页里点刷新）: %s' % e)

if __name__ == '__main__':
    main()
    print('\n提示：直播列表已更新，建议备份到私有仓库：')
    print('  bash ~/Documents/libretv-source-data/sync.sh')