/*!
 * ltv-extra.js —— LibreTV 本机增强脚本（public/ 下的静态文件，由 layout 客户端 chunk 注入加载）
 *
 *   1) 观看历史：定期向点播源核对最新集数，同步到历史记录，并在历史列表里标出「更新至 N 集」
 *      以及每条记录的最后检查时间（成功核对时间与失败重试时间取较大值）
 *   2) 播放页顶栏：右上角增加「观看历史」按钮（自绘的观看历史面板）
 *   3) 首页：「片源推荐」区块，可切换不同点播源的推荐，可切回原来的豆瓣 / 热榜
 *
 * 说明：只用浏览器原生能力 + 本站已有接口（/api/status、/api/detail、/api/proxy），
 *       观看历史读写的是应用自己的 IndexedDB（libretv.history），只改 totalEpisodes 一个字段。
 */
(function () {
  'use strict';
  if (window.__ltvxLoaded) return;
  window.__ltvxLoaded = true;

  var DB_NAME = 'libretv';
  var STORE = 'history';
  var LS_BASE = 'ltvx-history-baseline';  // {记录id: 发现更新时的总集数}
  var LS_CHECK = 'ltvx-history-checked';  // {记录id: 上次核对时间}
  var LS_TOTAL = 'ltvx-history-total';    // {记录id: 核对到的最新总集数}（用于刷新已经打开的历史面板）
  var LS_FAIL = 'ltvx-history-failed';    // {记录id: 上次核对失败时间}（失败也要退避，别每次刷新都重打）
  var LS_HOME_SOURCE = 'ltvx-home-source'; // 首页片源推荐选中的片源（'agg' 或源的 key）
  var LS_HOME_MODE = 'ltvx-home-mode';     // 'source' 片源推荐 | 'douban' 原豆瓣/热榜
  var LS_CLS = 'ltvx-classes';            // {源key: {t, list}} 各源分类表缓存
  var CHECK_INTERVAL = 3 * 60 * 60 * 1000; // 后台定时核对：每条记录最多 3 小时一次
  // 手动打开观看历史面板时：最多 30 秒内不重复核对同一条记录。
  // 这里原来是 15 分钟，用户「刚核对完就赶上源站更新」时会一直看到旧集数（例如仙逆 172→173），
  // 所以打开面板这种明确要看最新数据的行为只用短窗口去重（避免连点造成重复请求），
  // 后台定时核对仍然是 3 小时一次，不会因此增加请求量。
  var OPEN_CHECK_INTERVAL = 30 * 1000;
  var CHECK_CONCURRENCY = 3;              // 单轮核对的最大并发数（串行等 16 条要十几秒）
  var MAX_CHECK = 20;                     // 单轮最多核对条数
  var MAX_AGE = 45 * 24 * 3600 * 1000;    // 只核对 45 天内看过的
  var HOME_ROW_TTL = 10 * 60 * 1000;      // 首页各栏目结果缓存时间

  // ---------------- 通用工具 ----------------
  function lsGet(key, fallback) {
    try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch (e) { return fallback; }
  }
  function lsSet(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) { /* 忽略 */ } }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function proxy(url) { return '/api/proxy?url=' + encodeURIComponent(url); }
  function getJson(path) {
    return fetch(path, { credentials: 'same-origin' }).then(function (r) { return r.ok ? r.json() : null; });
  }
  function fmtTime(ts) {
    var diff = Date.now() - ts;
    if (diff < 60 * 1000) return '刚刚';
    if (diff < 3600 * 1000) return Math.floor(diff / 60000) + ' 分钟前';
    if (diff < 24 * 3600 * 1000) return Math.floor(diff / 3600000) + ' 小时前';
    if (diff < 7 * 24 * 3600 * 1000) return Math.floor(diff / 86400000) + ' 天前';
    var d = new Date(ts), p = function (n) { return (n < 10 ? '0' : '') + n; };
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
  }
  // 一条记录「最后一次检查」时间：成功核对（LS_CHECK）与失败重试（LS_FAIL）取较大值，
  // 没有核对记录时返回 0（面板显示「尚未核对」）。
  function lastCheckTime(id) {
    var checked = lsGet(LS_CHECK, {});
    var failed = lsGet(LS_FAIL, {});
    return Math.max(checked[id] || 0, failed[id] || 0);
  }
  // 历史条目里的「最后检查」文案：相对时间，从未核对过显示「尚未核对」
  function checkLabel(id) {
    var ts = lastCheckTime(id);
    return ts > 0 ? '最后检查：' + fmtTime(ts) : '最后检查：尚未核对';
  }
  function watchHref(e) {
    var q = new URLSearchParams();
    q.set('source', e.sourceKey);
    q.set('id', e.vodId);
    q.set('index', String(e.episodeIndex || 0));
    q.set('title', e.title || '');
    if (e.sourceUrl) q.set('sourceUrl', e.sourceUrl);
    return '/watch?' + q.toString();
  }
  function watchHrefRaw(key, url, id, title) {
    var q = new URLSearchParams();
    q.set('source', key);
    q.set('id', id);
    q.set('title', title || '');
    if (url) q.set('sourceUrl', url);
    return '/watch?' + q.toString();
  }
  // 同一部剧在不同来源里的名字常有细微差别（空格、标点、年份后缀、版本标记、季数写法）。
  // mergeKey 把这些差别抹平，用来判断两张卡片是不是同一部剧。
  var CN_NUM = { '一': '1', '二': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9', '十': '10', '十一': '11', '十二': '12' };
  function mergeKey(name) {
    var s = String(name || '').toLowerCase().replace(/（/g, '(').replace(/）/g, ')');
    // 清晰度、版本标记：[HD]、(1080p)、HD中字、TC、TS、4K、超清、高清、蓝光
    s = s.replace(/[(\[][^)\]]*(?:1080p|720p|hd|中字|tc|ts|4k|超清|高清|蓝光)[^)\]]*[)\]]/g, '');
    // 季数写法统一：第二季 / 第2季 / 第２季 -> 第2季
    s = s.replace(/第\s*([一二三四五六七八九十]+)\s*季/g, function (m, n) { return '第' + (CN_NUM[n] || n) + '季'; });
    s = s.replace(/第\s*(\d+)\s*季/g, '第$1季');
    // 版本前缀 / 后缀：动态漫画·xxx、xxx动态漫画、xxx日语版 / 国语版 / 粤语版 / 吹替版
    s = s.replace(/^动态漫画[·:：\-]?/, '').replace(/(动态漫画|日语版|国语版|粤语版|日语吹替版|吹替版|配音版)$/, '');
    // 片名末尾的年份：傲慢与偏见2026 与 傲慢与偏见 是同一部
    s = s.replace(/(?:19|20)\d{2}年?$/, '');
    return s.replace(/[\s·:：\-—_.,，。!！?？()（）\[\]【】"“”'‘’]/g, '');
  }
  // 按合并键去重：同一部剧只保留一张卡片（优先保留速度更快的来源），
  // 并记下这部剧在几个来源里能找到（nsrc），卡片上会显示「N 个源」
  function dedupeByName(list) {
    var by = {}, out = [];
    list.forEach(function (it) {
      var k = mergeKey(it.name);
      if (!k) return;
      if (!by[k]) {
        by[k] = it;
        it.nsrcMap = {};
        out.push(it);
      }
      by[k].nsrcMap[(it.src && it.src.name) || ''] = 1;
    });
    out.forEach(function (it) {
      it.nsrc = Object.keys(it.nsrcMap).length;
      delete it.nsrcMap;
    });
    return out;
  }

  // ---------------- 样式 ----------------
  var CSS = [
    '.ltvx-upd{display:inline-flex;align-items:center;margin-left:6px;padding:0 6px;border-radius:9999px;font-size:11px;line-height:16px;font-weight:600;white-space:nowrap;',
    'color:rgb(var(--c-accent,0 184 230));background:rgb(var(--c-accent,0 184 230)/.14)}',
    '.ltvx-root{position:fixed;inset:0;z-index:100;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}',
    '.ltvx-mask{position:absolute;inset:0;background:rgba(0,0,0,.6)}',
    '.ltvx-panel{position:absolute;right:0;top:0;height:100%;width:100%;max-width:512px;display:flex;flex-direction:column;background:rgb(var(--c-surface-raised,20 28 41));border-left:1px solid rgb(var(--c-line,34 48 69));color:rgb(var(--c-content,230 242 255));box-shadow:-12px 0 40px rgba(0,0,0,.35)}',
    '.ltvx-head{flex:none;display:flex;align-items:center;justify-content:space-between;padding:10px 16px;border-bottom:1px solid rgb(var(--c-line,34 48 69))}',
    '.ltvx-head h2{margin:0;font-size:16px;font-weight:600;color:rgb(var(--c-content,230 242 255))}',
    '.ltvx-iconbtn{background:none;border:0;padding:6px;border-radius:6px;color:rgb(var(--c-muted,133 153 178));cursor:pointer;line-height:0}',
    '.ltvx-iconbtn:hover{background:rgb(var(--c-hover,29 42 61));color:rgb(var(--c-content,230 242 255))}',
    '.ltvx-iconbtn svg{width:20px;height:20px}',
    '.ltvx-sub{flex:none;padding:10px 16px;border-bottom:1px solid rgb(var(--c-line,34 48 69));display:flex;align-items:center;gap:8px}',
    '.ltvx-search{position:relative;flex:1}',
    '.ltvx-search svg{position:absolute;left:10px;top:50%;transform:translateY(-50%);width:16px;height:16px;color:rgb(var(--c-faint,122 140 166));pointer-events:none}',
    '.ltvx-search input{width:100%;height:36px;padding:0 32px;border-radius:8px;border:1px solid rgb(var(--c-line,34 48 69));background:rgb(var(--c-chip,22 32 46));color:rgb(var(--c-content,230 242 255));font-size:14px;outline:none;font-family:inherit;box-sizing:border-box}',
    '.ltvx-search input:focus{border-color:rgb(var(--c-accent,0 184 230))}',
    '.ltvx-search input::placeholder{color:rgb(var(--c-faint,122 140 166))}',
    '.ltvx-clear{flex:none;padding:6px 8px;border-radius:6px;background:none;border:0;color:rgb(var(--c-faint,122 140 166));font-size:12px;cursor:pointer;white-space:nowrap}',
    '.ltvx-clear:hover{color:rgb(var(--c-danger,239 68 68));background:rgb(var(--c-hover,29 42 61))}',
    '.ltvx-body{flex:1;min-height:0;overflow-y:auto;padding:16px 16px 24px}',
    '.ltvx-list{list-style:none;margin:0;padding:0}',
    '.ltvx-list>li{position:relative;margin-bottom:8px}',
    '.ltvx-item{display:block;padding:12px 40px 12px 12px;border-radius:8px;background:rgb(var(--c-card,13 20 31));text-decoration:none;color:inherit}',
    '.ltvx-item:hover{background:rgb(var(--c-hover,29 42 61))}',
    '.ltvx-item-in{display:flex;align-items:center;gap:12px}',
    '.ltvx-thumb-box{position:relative;width:40px;height:56px;border-radius:4px;overflow:hidden;background:rgb(var(--c-chip,22 32 46));flex:none}',
    '.ltvx-thumb{width:100%;height:100%;object-fit:cover;display:block}',
    '.ltvx-thumb-box .ltvx-thumb-empty{display:none;position:absolute;inset:0}',
    '.ltvx-thumb-box.failed .ltvx-thumb{display:none}',
    '.ltvx-thumb-box.failed .ltvx-thumb-empty{display:flex}',
    '.ltvx-thumb-empty{width:40px;height:56px;border-radius:4px;flex:none;display:flex;align-items:center;justify-content:center;background:rgb(var(--c-chip,22 32 46));color:rgb(var(--c-faint,122 140 166))}',
    '.ltvx-thumb-empty svg{width:16px;height:16px}',
    '.ltvx-item-main{min-width:0;flex:1}',
    '.ltvx-item-title{font-size:14px;font-weight:500;color:rgb(var(--c-content,230 242 255));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ltvx-item-meta{margin-top:2px;font-size:12px;color:rgb(var(--c-faint,122 140 166));display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
    '.ltvx-progress{margin-top:6px;height:4px;border-radius:9999px;overflow:hidden;background:rgb(var(--c-hover,29 42 61))}',
    '.ltvx-progress i{display:block;height:100%;background:rgb(var(--c-accent,0 184 230))}',
    '.ltvx-del{position:absolute;right:8px;top:8px;padding:8px;border-radius:9999px;background:none;border:0;color:rgb(var(--c-faint,122 140 166));opacity:0;cursor:pointer;line-height:0;transition:opacity .15s}',
    '.ltvx-list>li:hover .ltvx-del,.ltvx-del:focus{opacity:1}',
    '.ltvx-del:hover{color:rgb(var(--c-danger,239 68 68))}',
    '.ltvx-del svg{width:16px;height:16px}',
    '.ltvx-empty{padding:60px 0;text-align:center;color:rgb(var(--c-faint,122 140 166));font-size:13px}',
    '.ltvx-note{margin:0 0 8px;font-size:12px;color:rgb(var(--c-faint,122 140 166))}',
    '.ltvx-toast{position:absolute;left:50%;bottom:24px;transform:translateX(-50%);display:flex;align-items:center;gap:14px;padding:8px 14px;border-radius:8px;background:rgb(var(--c-content,230 242 255));color:rgb(var(--c-page,11 16 26));font-size:13px;box-shadow:0 8px 24px rgba(0,0,0,.35);white-space:nowrap}',
    '.ltvx-toast button{background:none;border:0;padding:0;color:inherit;font-weight:600;cursor:pointer;font-size:13px;font-family:inherit}',
    '#ltvx-hist-btn svg{width:16px;height:16px;margin-right:6px}',
    '@media (max-width:639px){#ltvx-hist-btn .ltvx-btn-text{display:none}}',
    '#ltvx-home{margin:4px 0 20px}',
    '.ltvx-bar{display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:12px}',
    '.ltvx-bar h2{margin:0;font-size:16px;font-weight:600;color:rgb(var(--c-content,230 242 255));margin-right:4px}',
    '.ltvx-chip{background:rgb(var(--c-chip,22 32 46));color:rgb(var(--c-muted,133 153 178));border:1px solid transparent;border-radius:9999px;padding:5px 13px;font-size:13px;cursor:pointer;transition:.15s}',
    '.ltvx-chip:hover{background:rgb(var(--c-hover,29 42 61));color:rgb(var(--c-content,230 242 255))}',
    '.ltvx-chip.on{background:rgb(var(--c-accent,0 184 230)/.14);border-color:rgb(var(--c-accent,0 184 230)/.55);color:rgb(var(--c-accent,0 184 230));font-weight:600}',
    '.ltvx-alt{margin-left:auto;background:none;border:0;color:rgb(var(--c-muted,133 153 178));font-size:13px;cursor:pointer;padding:6px 8px;border-radius:6px}',
    '.ltvx-alt:hover{color:rgb(var(--c-content,230 242 255));background:rgb(var(--c-hover,29 42 61))}',
    '.ltvx-rowblock{margin-bottom:18px}',
    '.ltvx-rowblock h3{margin:0 0 8px;font-size:14px;font-weight:600;color:rgb(var(--c-muted,133 153 178))}',
    '.ltvx-strip{display:flex;gap:12px;overflow-x:auto;padding-bottom:6px;scrollbar-width:thin}',
    '.ltvx-card{flex:none;width:132px;text-decoration:none;color:inherit;cursor:pointer}',
    '.ltvx-poster{position:relative;aspect-ratio:2/3;border-radius:8px;overflow:hidden;background:rgb(var(--c-chip,22 32 46))}',
    '.ltvx-poster img{width:100%;height:100%;object-fit:cover;display:block}',
    '.ltvx-remark{position:absolute;left:0;right:0;bottom:0;padding:14px 6px 4px;font-size:11px;color:#fff;background:linear-gradient(transparent,rgba(0,0,0,.82));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.ltvx-name{margin-top:6px;font-size:13px;line-height:1.3;height:34px;overflow:hidden;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical}',
    '.ltvx-status{color:rgb(var(--c-faint,122 140 166));font-size:13px;padding:8px 0}',
    '.ltvx-multi{position:absolute;top:6px;right:6px;background:rgba(0,0,0,.65);color:#dbeafe;font-size:11px;padding:1px 5px;border-radius:4px;white-space:nowrap}'
  ].join('\n');
  function injectStyle() {
    if (document.getElementById('ltvx-style')) return;
    var st = document.createElement('style');
    st.id = 'ltvx-style';
    st.textContent = CSS;
    document.head.appendChild(st);
  }

  // ---------------- 点播源列表 ----------------
  var sourcesPromise = null;
  function getSources() {
    if (!sourcesPromise) {
      sourcesPromise = getJson('/api/status').then(function (d) {
        return (d && Array.isArray(d.defaultSources) ? d.defaultSources : []).filter(function (s) { return s.key && s.url; });
      }).catch(function () { return []; });
    }
    return sourcesPromise;
  }

  // ================= 1) 观看历史：核对最新集数 =================
  var idbCache = null;
  function openDB() {
    if (idbCache) return Promise.resolve(idbCache);
    // 只在应用已经建库之后才打开，避免抢在应用前面创建一个空库
    return (indexedDB.databases ? indexedDB.databases() : Promise.resolve([{ name: DB_NAME }]))
      .then(function (list) {
        if (!list.some(function (d) { return d.name === DB_NAME; })) return null;
        return new Promise(function (res, rej) {
          var q = indexedDB.open(DB_NAME);
          q.onsuccess = function () { idbCache = q.result; res(idbCache); };
          q.onerror = function () { rej(q.error); };
          q.onblocked = function () { rej(new Error('blocked')); };
        });
      });
  }
  function readHistory(db) {
    return new Promise(function (res, rej) {
      var r = db.transaction(STORE, 'readonly').objectStore(STORE).getAll();
      r.onsuccess = function () { res(r.result || []); };
      r.onerror = function () { rej(r.error); };
    });
  }
  function writeTotal(db, id, total) {
    return new Promise(function (res) {
      var store = db.transaction(STORE, 'readwrite').objectStore(STORE);
      var g = store.get(id);
      g.onsuccess = function () {
        var e = g.result;
        // 重新读取最新记录再改，避免覆盖播放页刚写入的进度
        if (!e || e.totalEpisodes >= total) return res();
        e.totalEpisodes = total;
        store.put(e).onsuccess = function () { res(); };
      };
      g.onerror = function () { res(); };
    });
  }
  // 核对一条记录的最新总集数：成功拿到剧集数组时返回数组长度；
  // 失败（接口没响应 / 返回结构不对 / 抛异常）返回 null，调用方据此「不记 checked」，
  // 这样一次上游超时不会让这条记录在 15 分钟~3 小时内都不再重试。
  function fetchEpisodeTotal(entry, sources) {
    if (!entry.vodId) return Promise.resolve(null);
    var url = entry.sourceUrl;
    if (!url) {
      var hit = sources.filter(function (s) { return s.key === entry.sourceKey; })[0];
      url = hit && hit.url;
    }
    if (!url) return Promise.resolve(null);
    var src = JSON.stringify({ key: entry.sourceKey, name: entry.sourceKey, url: url });
    return getJson('/api/detail?source=' + encodeURIComponent(src) + '&id=' + encodeURIComponent(entry.vodId))
      .then(function (d) { return d && Array.isArray(d.episodes) ? d.episodes.length : null; })
      .catch(function () { return null; });
  }
  // 通知应用自带的「观看历史」面板（React）重新查一次：它订阅的是 Dexie 的 liveQuery，
  // 而我们这里用原生 IndexedDB 写 totalEpisodes，Dexie 感知不到这次写入。
  function notifyHistoryUpdated() {
    try { window.dispatchEvent(new Event('ltvx-history-updated')); } catch (e) { /* 忽略 */ }
  }
  // 在途刷新持有的是 Promise 而不是布尔值：已有刷新在跑时把同一个 Promise 交出去，
  // 调用方（例如 openDrawer 里「等核对完再重载列表」）就能真正等到最新数据，
  // 而不是立刻拿到旧快照。结束时无论成功失败都必须清空，否则后续刷新会被永久挡住。
  var refreshingPromise = null;
  function refreshHistory(minInterval) {
    if (refreshingPromise) return refreshingPromise;
    // minInterval 允许传 0（强制核对，忽略去重窗口），所以不能用 || 兜底
    var interval = minInterval == null ? CHECK_INTERVAL : minInterval;
    refreshingPromise = doRefreshHistory(interval).catch(function () { /* 静默 */ }).then(function () {
      refreshingPromise = null;
      // 自绘面板还开着（后台定时核对也可能走到这里）：用最新数据重渲染，别留旧快照
      if (drawer.root) loadDrawerItems();
      decorateSoon();
    });
    return refreshingPromise;
  }
  function doRefreshHistory(interval) {
    var db = null;
    var sources = [];
    return Promise.all([openDB(), getSources()]).then(function (r) {
      db = r[0];
      sources = r[1] || [];
      if (!db) return [];
      return readHistory(db);
    }).then(function (all) {
      if (!db) return;
      var now = Date.now();
      var checked = lsGet(LS_CHECK, {});
      var base = lsGet(LS_BASE, {});
      var totals = lsGet(LS_TOTAL, {});
      var failed = lsGet(LS_FAIL, {});
      // 已经追平的记录清掉基线；不存在的记录清掉缓存
      var alive = {};
      all.forEach(function (e) {
        alive[e.id] = 1;
        if (base[e.id] != null && e.episodeIndex + 1 >= e.totalEpisodes) delete base[e.id];
      });
      Object.keys(totals).forEach(function (id) { if (!alive[id]) delete totals[id]; });
      Object.keys(checked).forEach(function (id) { if (!alive[id]) delete checked[id]; });
      Object.keys(base).forEach(function (id) { if (!alive[id]) delete base[id]; });
      Object.keys(failed).forEach(function (id) { if (!alive[id]) delete failed[id]; });
      // 去重看「最近一次尝试」（成功记 checked，失败记 failed）：源站已删除 / 404 的记录
      // 不该每次 DOM 变动都被重打一次；interval=0（打开面板的首轮强制核对）时 last 恒满足 >= 0，仍会重试。
      var cand = all.filter(function (e) {
        var last = Math.max(checked[e.id] || 0, failed[e.id] || 0);
        return e.vodId && (now - e.timestamp) < MAX_AGE && (!last || now - last >= interval);
      }).sort(function (a, b) { return b.timestamp - a.timestamp; }).slice(0, MAX_CHECK);
      // 并发上限 CHECK_CONCURRENCY 的小池：每条都串行等的话 16 条记录可能要十几秒，
      // 打开面板时的等待时间太明显。checked / base / totals 统一在全部任务结束后写回一次。
      var cursor = 0;
      function next() {
        if (cursor >= cand.length) return Promise.resolve();
        var entry = cand[cursor];
        cursor++;
        return fetchEpisodeTotal(entry, sources).then(function (total) {
          // 只有核对成功才记 checked；失败只记 failed（本轮之后按 interval 退避，不会立刻重打）
          if (total == null) { failed[entry.id] = now; return; }
          delete failed[entry.id];
          checked[entry.id] = now;
          if (total > entry.totalEpisodes) {
            // 基线 = 发现更新时这条记录的总集数
            if (base[entry.id] == null || entry.totalEpisodes < base[entry.id]) base[entry.id] = entry.totalEpisodes;
            totals[entry.id] = total;
            return writeTotal(db, entry.id, total);
          }
        }).then(next, next);
      }
      var workers = [];
      for (var i = 0; i < Math.min(CHECK_CONCURRENCY, cand.length); i++) workers.push(next());
      return Promise.all(workers).then(function () {
        lsSet(LS_CHECK, checked); lsSet(LS_BASE, base); lsSet(LS_TOTAL, totals); lsSet(LS_FAIL, failed);
        // 只要本轮真的核对过记录就通知 React 面板重读：即使没有新集数，
        // checked / failed 时间也变了，面板上的「最后检查：xx」需要跟着刷新。
        // 不会形成循环：事件只让面板重读一次库，不直接触发刷新，且 tick 有 15s 节流、
        // 每条记录的核对又有 OPEN_CHECK_INTERVAL 去重窗口。
        if (cand.length) notifyHistoryUpdated();
      });
    });
  }
  // ---- 给应用自带的「观看历史」面板加「更新 N 集」标记 ----
  function decorateBadges() {
    if (!document.body) return;
    var base = lsGet(LS_BASE, {});
    var totals = lsGet(LS_TOTAL, {});
    if (!Object.keys(base).length && !Object.keys(totals).length) return;
    var links = document.querySelectorAll('a[href^="/watch?"]');
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      var li = a.closest('li');
      if (!li || li.querySelector('.ltvx-upd')) continue;
      var spans = a.querySelectorAll('span');
      var m = null;
      for (var j = 0; j < spans.length; j++) {
        var t = (spans[j].textContent || '').trim();
        var mm = t.match(/^第\s*(\d+)\/(\d+)\s*集$/);
        if (mm) { m = { span: spans[j], cur: +mm[1], total: +mm[2] }; break; }
      }
      if (!m) continue;
      var u = new URL(a.getAttribute('href'), location.origin);
      var key = u.searchParams.get('source') + '_' + u.searchParams.get('id');
      // 面板里的数字是它打开时读到的旧值：用刚核对到的最新集数把文字改成「第 X/最新 集」
      var latest = totals[key];
      if (latest && latest > m.total) {
        m.total = latest;
        m.span.textContent = '第 ' + m.cur + '/' + latest + ' 集';
      }
      var b = base[key];
      if (b == null || m.total <= b || m.cur >= m.total) continue;
      var tag = document.createElement('span');
      tag.className = 'ltvx-upd';
      tag.textContent = '更新至 ' + m.total + ' 集';
      m.span.parentNode.insertBefore(tag, m.span.nextSibling);
    }
  }

  // ---- 播放页顶栏左上角的「回到发现页」按钮（放在「回首页」旁边） ----
  function ensureDiscoverLink() {
    if (location.pathname !== '/watch') return;
    if (document.getElementById('ltvx-discover-link')) return;
    var home = document.querySelector('header > .max-w-7xl > a[aria-label="回首页"]');
    if (!home || !home.parentNode) return;
    var a = document.createElement('a');
    a.id = 'ltvx-discover-link';
    a.href = '/discover.html';
    a.title = '回到发现页';
    a.setAttribute('aria-label', '回到发现页');
    a.className = 'p-2 rounded-md text-muted hover:text-content hover:bg-hover transition-colors';
    a.innerHTML = '<svg class="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z"/></svg>';
    home.parentNode.insertBefore(a, home.nextSibling);
  }

  // ---- 播放页顶栏右上角的「观看历史」按钮 ----
  var prevOverflow = '';
  function ensureWatchButton() {
    if (location.pathname !== '/watch') return;
    if (document.getElementById('ltvx-hist-btn')) return;
    var bar = document.querySelector('header > .max-w-7xl');
    var group = bar && bar.querySelector('.ml-auto');
    if (!group) return;
    var b = document.createElement('button');
    b.id = 'ltvx-hist-btn';
    b.type = 'button';
    b.className = 'btn-ghost btn-sm';
    b.title = '观看历史';
    b.setAttribute('aria-label', '观看历史');
    b.innerHTML = '<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 8v4l3 3m6-3a9 9 0 11-18 0 9 9 0 0118 0z"/></svg><span class="ltvx-btn-text">观看历史</span>';
    b.addEventListener('click', openDrawer);
    group.insertBefore(b, group.firstChild);
  }

  // ============ 2) 观看历史面板（播放页按钮、发现页按钮共用；样式与首页自带的面板一致） ============
  var ICON_CLOSE = '<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M6 18L18 6M6 6l12 12"></path></svg>';
  var ICON_SEARCH = '<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m21 21-5.197-5.197m0 0A7.5 7.5 0 1 0 5.196 5.196a7.5 7.5 0 0 0 10.607 10.607Z"></path></svg>';
  var ICON_FILM = '<svg fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M7 4v16m10-16v16M7 8h10M7 12h10"></path></svg>';
  var drawer = { items: [], query: '', root: null, toast: null };
  var openForcedOnce = false; // 本次页面加载内是否已为「打开面板」强制核对过一次（见 openDrawer）

  function fmtClock(sec) {
    sec = Math.floor(sec || 0);
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60, p = function (n) { return (n < 10 ? '0' : '') + n; };
    return h > 0 ? h + ':' + p(m) + ':' + p(s) : m + ':' + p(s);
  }
  function rowHtml(e) {
    var thumb = e.pic
      ? '<div class="ltvx-thumb-box"><img class="ltvx-thumb" alt="" loading="lazy" referrerpolicy="no-referrer" src="' + esc(proxy(e.pic)) + '" onerror="this.parentNode.classList.add(\'failed\')"><div class="ltvx-thumb-empty">' + ICON_FILM + '</div></div>'
      : '<div class="ltvx-thumb-box failed"><div class="ltvx-thumb-empty">' + ICON_FILM + '</div></div>';
    var hasPercent = e.playbackPosition > 10 && e.duration > 0 && e.playbackPosition < e.duration * 0.95;
    var percent = hasPercent ? Math.round((e.playbackPosition / e.duration) * 100) : 0;
    var b = lsGet(LS_BASE, {})[e.id];
    // 有更新时显示「更新至 <最新总集数> 集」（而不是新增了几集）：用户要看的是现在一共多少集
    var upd = (e.totalEpisodes > 0 && b != null && e.totalEpisodes > b && e.episodeIndex + 1 < e.totalEpisodes)
      ? '<span class="ltvx-upd">更新至 ' + e.totalEpisodes + ' 集</span>' : '';
    // 顺序与首页自带的面板一致：集数 → 更新标记 → 进度时间 → 最后检查时间
    // （最后观看时间对用户没意义，已去掉；排序仍按 timestamp）
    var meta = '';
    if (e.totalEpisodes > 0) meta += '<span>第 ' + (e.episodeIndex + 1) + '/' + e.totalEpisodes + ' 集</span>' + upd;
    if (hasPercent) meta += '<span>· ' + fmtClock(e.playbackPosition) + '</span>';
    meta += '<span>' + (meta ? '· ' : '') + checkLabel(e.id) + '</span>';
    return '<li data-id="' + esc(e.id) + '">' +
      '<a class="ltvx-item" href="' + esc(watchHref(e)) + '"><div class="ltvx-item-in">' + thumb +
        '<div class="ltvx-item-main"><div class="ltvx-item-title">' + esc(e.title) + '</div>' +
        '<div class="ltvx-item-meta">' + meta + '</div>' +
        (hasPercent ? '<div class="ltvx-progress"><i style="width:' + percent + '%"></i></div>' : '') +
      '</div></div></a>' +
      '<button type="button" class="ltvx-del" data-id="' + esc(e.id) + '" aria-label="删除记录" title="删除记录">' + ICON_CLOSE + '</button></li>';
  }
  function renderDrawerList() {
    var root = drawer.root;
    if (!root) return;
    var body = root.querySelector('.ltvx-body');
    var kw = drawer.query.trim().toLowerCase();
    var items = kw ? drawer.items.filter(function (e) { return (e.title || '').toLowerCase().indexOf(kw) >= 0; }) : drawer.items;
    var sub = root.querySelector('.ltvx-sub');
    if (sub) sub.style.display = drawer.items.length ? '' : 'none';
    var clear = root.querySelector('.ltvx-clear');
    if (clear && !clear.dataset.armed) clear.textContent = '清空历史';
    if (!drawer.items.length) {
      body.innerHTML = '<div class="ltvx-empty">还没有观看记录</div>';
    } else if (!items.length) {
      body.innerHTML = '<div class="ltvx-empty">没有匹配「' + esc(drawer.query.trim()) + '」的观看记录</div>';
    } else {
      body.innerHTML = '<ul class="ltvx-list">' + items.map(rowHtml).join('') + '</ul>';
    }
  }
  function loadDrawerItems() {
    return openDB().then(function (db) { return db ? readHistory(db) : []; }).then(function (all) {
      all.sort(function (a, b) { return b.timestamp - a.timestamp; });
      drawer.items = all;
      renderDrawerList();
    }).catch(function () {
      if (drawer.root) drawer.root.querySelector('.ltvx-body').innerHTML = '<div class="ltvx-empty">读取观看历史失败</div>';
    });
  }
  function showToast(text, actionLabel, action) {
    var panel = drawer.root && drawer.root.querySelector('.ltvx-panel');
    if (!panel) return;
    if (drawer.toast) drawer.toast.parentNode.removeChild(drawer.toast);
    var t = document.createElement('div');
    t.className = 'ltvx-toast';
    t.innerHTML = esc(text) + (actionLabel ? ' <button type="button">' + esc(actionLabel) + '</button>' : '');
    if (actionLabel) t.querySelector('button').addEventListener('click', function () { action(); t.parentNode.removeChild(t); });
    panel.appendChild(t);
    drawer.toast = t;
    setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 5000);
  }
  function closeDrawer() {
    if (drawer.root && drawer.root.parentNode) drawer.root.parentNode.removeChild(drawer.root);
    drawer.root = null;
    drawer.toast = null;
    document.removeEventListener('keydown', onDrawerKey);
    document.body.style.overflow = prevOverflow;
  }
  function onDrawerKey(e) { if (e.key === 'Escape') closeDrawer(); }
  function openDrawer() {
    closeDrawer();
    injectStyle();
    var root = document.createElement('div');
    root.id = 'ltvx-drawer';
    root.className = 'ltvx-root';
    root.innerHTML =
      '<div class="ltvx-mask"></div>' +
      '<aside class="ltvx-panel" role="dialog" aria-modal="true" aria-label="观看历史">' +
        '<div class="ltvx-head"><h2>观看历史</h2><button type="button" class="ltvx-iconbtn" aria-label="关闭">' + ICON_CLOSE + '</button></div>' +
        '<div class="ltvx-sub"><div class="ltvx-search">' + ICON_SEARCH + '<input type="text" placeholder="搜索观看历史..." aria-label="搜索观看历史"></div>' +
          '<button type="button" class="ltvx-clear">清空历史</button></div>' +
        '<div class="ltvx-body"><div class="ltvx-empty">加载中…</div></div>' +
      '</aside>';
    document.body.appendChild(root);
    drawer.root = root;
    drawer.query = '';
    prevOverflow = document.body.style.overflow || '';
    document.body.style.overflow = 'hidden';
    root.querySelector('.ltvx-mask').addEventListener('click', closeDrawer);
    root.querySelector('.ltvx-iconbtn').addEventListener('click', closeDrawer);
    document.addEventListener('keydown', onDrawerKey);
    var input = root.querySelector('.ltvx-search input');
    input.addEventListener('input', function () { drawer.query = input.value; renderDrawerList(); });
    var clear = root.querySelector('.ltvx-clear');
    clear.addEventListener('click', function () {
      // 两步确认：第一次点击变成「确认清空」，4 秒内再点才真正清空
      if (!clear.dataset.armed) {
        clear.dataset.armed = '1';
        clear.textContent = '确认清空（' + drawer.items.length + ' 条）';
        setTimeout(function () { if (clear.isConnected) { delete clear.dataset.armed; clear.textContent = '清空历史'; } }, 4000);
        return;
      }
      openDB().then(function (db) {
        if (!db) return;
        var tx = db.transaction(['history', 'progress'], 'readwrite');
        tx.objectStore('history').clear();
        tx.objectStore('progress').clear();
        return new Promise(function (res) { tx.oncomplete = function () { res(); }; tx.onerror = function () { res(); }; });
      }).then(loadDrawerItems);
    });
    root.querySelector('.ltvx-body').addEventListener('click', function (e) {
      var btn = e.target.closest('.ltvx-del');
      if (!btn) return;
      e.preventDefault();
      var id = btn.getAttribute('data-id');
      var item = drawer.items.filter(function (x) { return x.id === id; })[0];
      if (!item) return;
      drawer.items = drawer.items.filter(function (x) { return x.id !== id; });
      renderDrawerList();
      openDB().then(function (db) {
        if (db) db.transaction(STORE, 'readwrite').objectStore(STORE).delete(id);
      });
      showToast('已删除该记录', '撤销', function () {
        openDB().then(function (db) {
          if (!db) return;
          db.transaction(STORE, 'readwrite').objectStore(STORE).put(item);
        }).then(loadDrawerItems);
      });
    });
    loadDrawerItems();
    // 打开面板时顺手核对一次最新集数（核对完自动刷新列表）。
    // 本次页面加载内第一次打开忽略 checked 去重窗口（interval=0）：用户点开历史就是想看最新集数，
    // 而「刚被后台核对过」的记录恰恰可能刚好错过源站更新；之后的重复打开与后台 tick
    // 仍然走 OPEN_CHECK_INTERVAL 的短窗口去重，不会因为连点反复打接口。
    var joinedInFlight = !!refreshingPromise; // 打开时已有一轮在途（例如 start() 的后台核对）
    var openInterval = openForcedOnce ? OPEN_CHECK_INTERVAL : 0;
    if (!joinedInFlight) openForcedOnce = true;
    refreshHistory(openInterval).then(function () {
      if (drawer.root) loadDrawerItems();
      if (joinedInFlight && !openForcedOnce) {
        // 刚才只是搭了别人的在途轮次，那一轮可能用的是 3 小时窗口、把这条记录跳过了：
        // 等它结束再补一次强制核对，保证「点开面板看到的就是最新集数」
        openForcedOnce = true;
        refreshHistory(0).then(function () { if (drawer.root) loadDrawerItems(); });
      }
    });
  }

  // ================= 3) 首页：片源推荐 =================
  var ROWS = [
    { id: 'latest', name: '最近更新', all: true },
    { id: 'us', name: '美剧', names: ['欧美剧'] },
    { id: 'cn', name: '国产剧', names: ['国产剧', '内地剧', '大陆剧', '华语剧'] },
    { id: 'jpkr', name: '日韩剧', names: ['韩国剧', '韩剧', '日本剧', '日剧'] },
    { id: 'mv', name: '电影', names: ['动作片', '科幻片', '喜剧片', '剧情片'] },
    { id: 'anime', name: '动漫', names: ['国产动漫', '日韩动漫', '日本动漫', '中国动漫', '动漫', '动画片'] }
  ];
  var AGG_ROWS = ['latest', 'us', 'cn', 'anime']; // 聚合模式只保留四栏，控制请求数量
  var rowCache = {}; // key: 模式|片源|栏目 -> {t, list}
  var homeObserver = null;

  function getClasses(src) {
    var all = lsGet(LS_CLS, {});
    var ck = src.url; // 用地址作键：编号会随排序变化，地址不会
    var c = all[ck];
    if (c && Date.now() - c.t < 24 * 3600 * 1000) return Promise.resolve(c.list);
    return getJson(proxy(src.url + '?ac=list')).then(function (d) {
      var list = (d && Array.isArray(d.class) ? d.class : []).map(function (x) { return { id: x.type_id, name: x.type_name }; });
      all[ck] = { t: Date.now(), list: list };
      lsSet(LS_CLS, all);
      return list;
    }).catch(function () { return c ? c.list : []; });
  }
  function listing(src, tid) {
    return getJson(proxy(src.url + '?ac=videolist' + (tid ? '&t=' + tid : '') + '&pg=1'))
      .then(function (d) { return (d && Array.isArray(d.list)) ? d.list : []; })
      .catch(function () { return []; });
  }
  function toCard(v, src) {
    return { id: String(v.vod_id || ''), name: v.vod_name || '', pic: v.vod_pic || '', remark: v.vod_remarks || '', src: src };
  }
  function idsFor(cls, row) {
    var out = [];
    (row.names || []).forEach(function (n) {
      cls.forEach(function (c) { if (c.name === n && out.indexOf(c.id) < 0 && out.length < 2) out.push(c.id); });
    });
    return out;
  }
  function loadRow(mode, src, row) {
    var key = mode + '|' + (src ? src.key : '') + '|' + row.id;
    var hit = rowCache[key];
    if (hit && Date.now() - hit.t < HOME_ROW_TTL) return Promise.resolve(hit.list);
    var srcs = mode === 'agg' ? null : [src];
    return getSources().then(function (all) {
      var targets = srcs || all;
      return Promise.all(targets.map(function (s) {
        return getClasses(s).then(function (cls) {
          var ids = row.all ? [null] : idsFor(cls, row);
          if (!ids.length) return [];
          return Promise.all(ids.map(function (id) { return listing(s, id); })).then(function (arrs) {
            var merged = [];
            arrs.forEach(function (a) { merged = merged.concat(a); });
            return dedupeByName(merged.map(function (v) { return toCard(v, s); })).slice(0, mode === 'agg' ? 12 : 30);
          });
        });
      })).then(function (arrs) {
        var list = dedupeByName([].concat.apply([], arrs)).slice(0, mode === 'agg' ? 36 : 30);
        rowCache[key] = { t: Date.now(), list: list };
        return list;
      });
    });
  }
  function cardHtml(c) {
    var pic = c.pic ? '<img loading="lazy" alt="" src="' + esc(proxy(c.pic)) + '" onerror="this.style.display=\'none\'">' : '';
    var rem = c.remark && c.remark !== '正片' ? '<span class="ltvx-remark">' + esc(c.remark) + '</span>' : '';
    // 同一部剧在多个来源里都有时，在卡片右上角标出来（点击进去后可在播放页「切换资源」）
    var multi = c.nsrc > 1 ? '<span class="ltvx-multi">' + c.nsrc + ' 个源</span>' : '';
    return '<a class="ltvx-card" href="' + esc(watchHrefRaw(c.src.key, c.src.url, c.id, c.name)) + '">' +
      '<div class="ltvx-poster">' + pic + rem + multi + '</div><div class="ltvx-name">' + esc(c.name) + '</div></a>';
  }
  function withTimeout(p, ms) {
    return Promise.race([p, new Promise(function (res) { setTimeout(function () { res(null); }, ms); })]);
  }
  function appendCards(strip, list, shown) {
    var st = strip.querySelector('.ltvx-status');
    var html = '';
    (list || []).forEach(function (c) {
      var k = mergeKey(c.name);
      if (!k) return;
      var prev = shown[k];
      if (prev) {
        // 同一部剧出现在另一个来源里：不再新增卡片，只给已有的卡片标上「N 个源」
        var srcName = (c.src && c.src.name) || '';
        if (prev.el && prev.srcs.indexOf(srcName) < 0) {
          prev.srcs.push(srcName);
          var tag = prev.el.querySelector('.ltvx-multi');
          if (tag) tag.textContent = prev.srcs.length + ' 个源';
          else {
            var poster = prev.el.querySelector('.ltvx-poster');
            if (poster) poster.insertAdjacentHTML('beforeend', '<span class="ltvx-multi">' + prev.srcs.length + ' 个源</span>');
          }
        }
        return;
      }
      if (st) { st.parentNode.removeChild(st); st = null; }
      strip.insertAdjacentHTML('beforeend', cardHtml(c));
      shown[k] = { el: strip.lastElementChild, srcs: [((c.src && c.src.name) || '')] };
    });
  }
  function renderRow(block, mode, src, row) {
    var strip = block.querySelector('.ltvx-strip');
    strip.innerHTML = '<div class="ltvx-status">加载中…</div>';
    if (mode !== 'agg') {
      // 单个片源：带缓存；片源长时间不响应就提示，不一直转圈
      withTimeout(loadRow(mode, src, row), 12000).then(function (list) {
        if (!block.isConnected) return;
        if (list && list.length) strip.innerHTML = list.map(cardHtml).join('');
        else strip.innerHTML = '<div class="ltvx-status">' + (list ? '这个片源暂时没有内容' : '片源响应超时，请稍后再试或换个片源') + '</div>';
      });
      return;
    }
    // 聚合模式：哪个片源先返回就先显示，慢的片源不拖累整体（单个片源最多等 8 秒）
    var shown = {};
    getSources().then(function (all) {
      var left = all.length;
      all.forEach(function (s) {
        var task = getClasses(s).then(function (cls) {
          var ids = row.all ? [null] : idsFor(cls, row);
          if (!ids.length) return [];
          return Promise.all(ids.map(function (id) { return listing(s, id); })).then(function (arrs) {
            var merged = [];
            arrs.forEach(function (a) { merged = merged.concat(a); });
            return dedupeByName(merged.map(function (v) { return toCard(v, s); })).slice(0, 12);
          });
        }).catch(function () { return []; });
        withTimeout(task, 8000).then(function (list) {
          left--;
          if (!block.isConnected) return;
          appendCards(strip, list || [], shown);
          if (left === 0 && !strip.querySelector('.ltvx-card')) {
            strip.innerHTML = '<div class="ltvx-status">各个片源暂时都没有内容</div>';
          }
        });
      });
    });
  }
  function isSearchMode() {
    var main = document.querySelector('main');
    return !!(main && main.querySelector('section[aria-label="搜索结果"]'));
  }
  function appRecSection() {
    var main = document.querySelector('main');
    if (!main) return null;
    var kids = Array.prototype.slice.call(main.children);
    for (var i = 0; i < kids.length; i++) {
      var c = kids[i];
      if (c.id === 'ltvx-home' || c.tagName !== 'SECTION') continue;
      if (c.getAttribute('aria-label') === '搜索结果' || c.querySelector('form')) continue;
      return c;
    }
    return null;
  }
  function applyHomeMode() {
    var mine = document.getElementById('ltvx-home');
    var mode = lsGet(LS_HOME_MODE, 'source');
    var search = isSearchMode();
    if (mine) mine.style.display = (mode === 'source' && !search) ? '' : 'none';
    if (search) return; // 搜索结果页由应用自己控制显隐
    var rec = appRecSection();
    if (rec) rec.style.display = mode === 'source' ? 'none' : '';
  }
  function renderHome() {
    var block = document.getElementById('ltvx-home');
    if (!block) return;
    var mode = lsGet(LS_HOME_MODE, 'source');
    block.querySelector('.ltvx-alt').textContent = mode === 'source' ? '查看豆瓣 / 热榜' : '查看片源推荐';
    var srcKey = lsGet(LS_HOME_SOURCE, null);
    var wrap = block.querySelector('.ltvx-chips');
    getSources().then(function (all) {
      if (!block.isConnected) return;
      if (!srcKey || (srcKey !== 'agg' && !all.some(function (s) { return s.key === srcKey; }))) srcKey = all.length ? all[0].key : 'agg';
      var chips = [{ key: 'agg', name: '聚合' }].concat(all.map(function (s) { return { key: s.key, name: s.name }; }));
      wrap.innerHTML = chips.map(function (c) {
        return '<button type="button" class="ltvx-chip' + (c.key === srcKey ? ' on' : '') + '" data-key="' + esc(c.key) + '">' + esc(c.name) + '</button>';
      }).join('');
      wrap.querySelectorAll('.ltvx-chip').forEach(function (b) {
        b.addEventListener('click', function () {
          lsSet(LS_HOME_SOURCE, b.getAttribute('data-key'));
          renderHome();
        });
      });
      var src = all.filter(function (s) { return s.key === srcKey; })[0] || null;
      var agg = srcKey === 'agg';
      var rows = ROWS.filter(function (r) { return !agg || AGG_ROWS.indexOf(r.id) >= 0; });
      var holder = block.querySelector('.ltvx-rows');
      holder.innerHTML = rows.map(function (r) {
        return '<div class="ltvx-rowblock" data-row="' + r.id + '"><h3>' + r.name + '</h3><div class="ltvx-strip"></div></div>';
      }).join('');
      if (homeObserver) homeObserver.disconnect();
      homeObserver = new IntersectionObserver(function (entries) {
        entries.forEach(function (en) {
          if (!en.isIntersecting) return;
          var rb = en.target;
          homeObserver.unobserve(rb);
          var row = rows.filter(function (r) { return r.id === rb.getAttribute('data-row'); })[0];
          if (row) renderRow(rb, agg ? 'agg' : 'one', src, row);
        });
      }, { rootMargin: '600px 0px' });
      Array.prototype.forEach.call(holder.querySelectorAll('.ltvx-rowblock'), function (rb) { homeObserver.observe(rb); });
    });
  }
  function ensureHome() {
    if (location.pathname !== '/') return;
    if (document.getElementById('ltvx-home')) { applyHomeMode(); return; }
    var main = document.querySelector('main');
    if (!main || main.querySelector('form') == null) return;
    injectStyle();
    var block = document.createElement('section');
    block.id = 'ltvx-home';
    block.setAttribute('aria-label', '片源推荐');
    block.innerHTML =
      '<div class="ltvx-bar"><h2>片源推荐</h2><div class="ltvx-chips"></div>' +
      '<button type="button" class="ltvx-alt">查看豆瓣 / 热榜</button></div><div class="ltvx-rows"></div>';
    var rec = appRecSection();
    if (rec) main.insertBefore(block, rec); else main.appendChild(block);
    block.querySelector('.ltvx-alt').addEventListener('click', function () {
      lsSet(LS_HOME_MODE, lsGet(LS_HOME_MODE, 'source') === 'source' ? 'douban' : 'source');
      applyHomeMode();
      renderHome();
    });
    applyHomeMode();
    renderHome();
  }

  // ============ 片源编号对齐：调整点播源顺序后，修复按旧编号保存的数据 ============
  // 点播源的编号（env_0、env_1…）是按配置顺序分配的。一旦按速度重新排序，
  // 观看历史、播放进度、源健康度里按旧编号保存的数据就会指向别的源。
  // 这里按「片源地址 -> 新编号」把历史记录和进度表的编号改正，
  // 并重写浏览器设置里的编号；改完后刷新一次页面让应用读到新的设置。
  var LS_SRCMAP = 'ltvx-source-map'; // 上次见到的片源映射 {地址: 编号}
  // 2026-12 按速度排序之前的 5 个源及编号，用于第一次迁移
  var BASELINE_MAP = {
    'https://api.ffzyapi.com/api.php/provide/vod': 'env_0',
    'https://caiji.moduapi.cc/api.php/provide/vod': 'env_1',
    'https://360zy.com/api.php/provide/vod': 'env_2',
    'https://www.hongniuzy2.com/api.php/provide/vod': 'env_3',
    'https://api.guangsuapi.com/api.php/provide/vod': 'env_4'
  };
  function normSrcUrl(u) { return String(u || '').trim().replace(/\/+$/, ''); }
  function remapPersistedSettings(keyMap) {
    try {
      var raw = localStorage.getItem('libretv-settings');
      if (!raw) return false;
      var data = JSON.parse(raw), st = data && data.state;
      if (!st) return false;
      var touched = false;
      ['sourceHealth', 'qualityMap'].forEach(function (field) {
        var obj = st[field];
        if (!obj || typeof obj !== 'object') return;
        var out = {};
        Object.keys(obj).forEach(function (k) {
          var nk = k;
          Object.keys(keyMap).forEach(function (ok) {
            if (k === ok || [':', '_', '|', '#'].some(function (sep) { return k.indexOf(ok + sep) === 0; })) {
              nk = keyMap[ok] + k.slice(ok.length);
            }
          });
          out[nk] = obj[k];
        });
        st[field] = out;
        touched = true;
      });
      if (!touched) return false;
      localStorage.setItem('libretv-settings', JSON.stringify(data));
      return true;
    } catch (e) { return false; }
  }
  function realignSourceKeys(sources) {
    var now = {};
    (sources || []).forEach(function (s) { now[normSrcUrl(s.url)] = s.key; });
    if (!Object.keys(now).length) return Promise.resolve();
    var prev = lsGet(LS_SRCMAP, null);
    if (!prev) {
      // 没有历史映射时：只有当前编号确实和「排序前」不一样，才需要迁移
      var changed = Object.keys(BASELINE_MAP).some(function (u) { return now[u] && now[u] !== BASELINE_MAP[u]; });
      prev = changed ? BASELINE_MAP : now;
    }
    lsSet(LS_SRCMAP, now);
    var keyMap = {};
    Object.keys(prev).forEach(function (u) {
      if (now[u] && now[u] !== prev[u]) keyMap[prev[u]] = now[u];
    });
    if (!Object.keys(keyMap).length) return Promise.resolve();
    return openDB().then(function (db) {
      if (!db) return;
      return readHistory(db).then(function (all) {
        return new Promise(function (res) {
          var tx = db.transaction(['history', 'progress'], 'readwrite');
          var hs = tx.objectStore('history'), ps = tx.objectStore('progress');
          all.forEach(function (e) {
            var k = now[normSrcUrl(e.sourceUrl)];
            if (!k || k === e.sourceKey) return;
            hs.delete(e.id);
            e.sourceKey = k;
            e.id = k + '_' + e.vodId;
            hs.put(e);
          });
          var cur = ps.openCursor();
          cur.onsuccess = function (ev) {
            var c = ev.target.result;
            if (!c) return;
            var key = String(c.key);
            var oldKey = Object.keys(keyMap).filter(function (ok) { return key.indexOf(ok + '_') === 0; })[0];
            if (oldKey) {
              var val = c.value;
              val.key = keyMap[oldKey] + key.slice(oldKey.length);
              ps.put(val);
              c.delete();
            }
            c.continue();
          };
          tx.oncomplete = function () { res(); };
          tx.onerror = function () { res(); };
        });
      }).then(function () {
        if (remapPersistedSettings(keyMap) && !sessionStorage.getItem('ltvx-realigned')) {
          // 应用启动时已经读过旧的设置，刷新一次让它按新编号重新读取
          sessionStorage.setItem('ltvx-realigned', '1');
          location.reload();
        }
      });
    }).catch(function () { /* 静默 */ });
  }

  // ---------------- 统一的 DOM 观察者：路由切换后重新挂载 ----------------
  var pending = false;
  var lastOpenCheck = 0;
  function tick() {
    pending = false;
    try {
      ensureWatchButton();
      ensureDiscoverLink();
      ensureHome();
      decorateBadges();
    } catch (e) { /* 静默 */ }
    // 任意一个「观看历史」面板（应用自带的或自绘的）被打开时，立刻核对一次最新集数
    var now = Date.now();
    if (now - lastOpenCheck < 15000) return;
    var open = document.getElementById('ltvx-drawer') ||
      document.querySelector('div.fixed.inset-0.z-50 [aria-label="观看历史"]');
    if (!open) return;
    lastOpenCheck = now;
    refreshHistory(OPEN_CHECK_INTERVAL);
  }
  function decorateSoon() {
    if (pending) return;
    pending = true;
    setTimeout(tick, 150);
  }
  function start() {
    if (window.__ltvxStarted) return;
    window.__ltvxStarted = true;
    injectStyle();
    // 片源顺序调整后，先把观看历史、播放进度里的源编号对齐到新顺序
    getSources().then(realignSourceKeys);
    // 等应用完成水合（hydration）后再改它管理的 DOM，避免水合不一致
    setTimeout(function () {
      tick();
      var mo = new MutationObserver(decorateSoon);
      mo.observe(document.documentElement, { childList: true, subtree: true });
      refreshHistory();
      setInterval(refreshHistory, 30 * 60 * 1000);
      // 返回首页等客户端路由切换时也要刷新显示
      window.addEventListener('popstate', decorateSoon);
    }, 1000);
  }
  // 供发现页（public/discover.html）的「观看历史」按钮调用
  window.ltvxOpenHistory = openDrawer;

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', start);
  } else {
    start();
  }
})();