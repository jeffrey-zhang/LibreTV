import { NextResponse } from 'next/server';
import {
  AGGREGATED_CATEGORIES,
  aggregateDetail,
  decodeAggregatedId,
  encodeAggregatedId,
} from '@/lib/aggregate';
import { aggregateListCached } from '@/lib/aggregate-cache';
import { runPool } from '@/lib/concurrency';
import { jsonResponseWithCache, resolveCacheVisibility } from '@/lib/http-cache';
import { getSources } from '@/lib/source-store';
import {
  rankEnabled,
  rankMaxCandidates,
  rankProbeBudgetMs,
  rankSources,
} from '@/lib/source-rank';
import { tvboxGuard, tvboxTokenQuery } from '@/lib/tvbox-auth';

export const runtime = 'nodejs';

/**
 * 聚合点播接口（苹果CMS v10 兼容），供电视端 TVBox 使用。
 *
 * 为什么需要它：TVBox 只认单个苹果CMS 接口，一条配置就是一个源；
 * 而我们的发现页是「同时查多个采集站再合并」。把聚合放到服务端之后，
 * TVBox 里只加一条「LibreTV 聚合」，搜索、列表、播放就都和发现页一致了。
 *
 * 支持的参数与苹果CMS 一致：
 *   ?ac=class               分类列表（默认 9 个一级；设 TVBOX_CLASS_LEAVES=1 恢复 92 项）
 *   ?ac=list&pg=1&t=<分类>   分类列表（t 可传一级，服务端展开并按页轮转）
 *   ?wd=关键词              聚合搜索
 *   ?ac=detail&ids=<id>     详情（多条线路并列）
 *   ?h=<小时>               只取最近 N 小时更新的内容
 *   ?nocache=1              跳过缓存读（强制回源并刷新缓存）
 *
 * 列表/搜索走 `aggregateListCached`：与发现页共享同一份服务端缓存
 * （同分类同页同源集合 → 同一个 key），所以电视端与浏览器看到的内容完全一致。
 * 详情（ids）**不缓存**，保持实时。
 */

const PAGE_SIZE = 60;

/** 取客户端实际访问的源站地址（优先反向代理头，其次 Host，最后退回 req.url） */
function originOf(req: Request): string {
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  const proto = req.headers.get('x-forwarded-proto') || 'http';
  if (host) return `${proto}://${host}`;
  return new URL(req.url).origin;
}

/** 播放地址：指向本站的播放列表中转，分片再经 /api/proxy 走服务端缓存 */
function playUrlFor(origin: string, episodeUrl: string): string {
  return `${origin}/api/tvbox/play?u=${encodeURIComponent(episodeUrl)}${tvboxTokenQuery()}`;
}

/**
 * 取出「分类」参数。
 *
 * ⚠️ `t` 在 TVBox 场景下被用了两次：一次是鉴权口令（配置地址写成
 * `.../api/tvbox/cms?t=口令`），一次是分类 id（客户端追加 `&t=movie`）。
 * 直接 `searchParams.get('t')` 拿到的是口令，分类会静默失效（永远落到「最新」）。
 * 所以这里取全部 t 值，剔掉与当前口令相同的那一个，剩下的才是分类。
 */
function pickCategoryId(url: URL): string {
  const token = process.env.TVBOX_TOKEN || process.env.PASSWORD || '';
  const values = url.searchParams
    .getAll('t')
    .map((value) => value.trim())
    .filter(Boolean);
  const candidates = token ? values.filter((value) => value !== token) : values;
  return candidates[0] || '';
}

/**
 * TVBox 分类栏。
 *
 * 默认只返回 9 个一级分类：TVBox（电视端）的分类栏只能把分类在顶部一字排开，
 * 没有一级/二级折叠菜单，92 项会拉成很长的一行、遥控器翻找极慢。
 * 一级分类本身仍可正常点开浏览——`aggregateList` 会把一级展开成它下面全部叶子
 * （按页轮转），所以砍掉叶子只影响「能点到哪些分类」，不影响取数能力。
 *
 * 少数用户仍想在电视上点二级分类时，设 `TVBOX_CLASS_LEAVES=1` 恢复全量 92 项
 * （9 个一级 + 83 个可见二级，二级名带 `一级·` 前缀）。
 */
function classList(): Array<{ type_id: string; type_name: string }> {
  const withLeaves = process.env.TVBOX_CLASS_LEAVES === '1';
  const items = withLeaves
    ? AGGREGATED_CATEGORIES
    : AGGREGATED_CATEGORIES.filter((item) => item.id === item.groupId);
  return items.map((item) => ({ type_id: item.id, type_name: item.name }));
}

export async function GET(req: Request) {
  const guarded = tvboxGuard(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  // 播放地址必须用电视实际访问的那个地址：Next 的 req.url 常常是 localhost，
  // 直接用它会让电视收到 http://localhost:8080 这种打不开的地址。
  const origin = originOf(req);
  const ac = (url.searchParams.get('ac') || 'list').toLowerCase();
  const wd = (url.searchParams.get('wd') || '').trim();
  const ids = (url.searchParams.get('ids') || url.searchParams.get('id') || '').trim();
  const pg = Math.max(1, parseInt(url.searchParams.get('pg') || '1', 10) || 1);
  const categoryId = pickCategoryId(url);
  const hoursRaw = parseInt(url.searchParams.get('h') || '0', 10);
  const h = Number.isFinite(hoursRaw) && hoursRaw > 0 ? hoursRaw : 0;
  const noCache = url.searchParams.get('nocache') === '1';

  // 源来自服务端唯一一份配置：data/sources.json 优先，缺失时回落 DEFAULT_SOURCES 种子。
  // 浏览器里加的源下一次请求就生效，TVBox 无需重启、无需改配置。
  const { sources } = await getSources();
  if (sources.length === 0) {
    return NextResponse.json({ code: 0, msg: '服务端没有配置点播源', list: [] });
  }

  // —— 详情 ——
  // ⚠️ 判定详情只能看 ids，绝不能看 ac！TVBox（OkHttp）的搜索请求是
  //   `?wd=老友记&ac=detail`——带 ac=detail 却不带 ids。若按 `ac==='detail'` 判定详情，
  //   搜索请求会落进详情分支，拿不到 id → 返回空列表 → 电视端「什么都搜不到」。
  //   分类请求同样可能带 `ac=detail&t=<分类>&pg=1`，也必须落到列表/分类分支。
  //   结论：详情请求一定带 ids（或 id）；搜索带 wd、分类带 t，都不带 ids。改为只认 ids。
  //   切勿改回 `ac === 'detail' || ids`。
  if (ids) {
    const idList = ids.split(',').map((s) => s.trim()).filter(Boolean);
    /**
     * 批量详情并发处理（上限 3）。
     *
     * 原来逐个 id 串行 `await`：TVBox 一次请求 5 个 id 时最坏 5 ×（详情 10s + 探测 3s），
     * OkHttp 默认读超时 10s 早就判定失败，表现为电视端「详情页一直转圈」。
     * 批量场景对单条画质不敏感，探测预算同步收窄，把时间留给「拿到线路」本身。
     */
    const detailConcurrency = idList.length > 1 ? Math.min(3, idList.length) : 1;
    const probeBudget = idList.length > 1 ? Math.min(rankProbeBudgetMs(), 1200) : rankProbeBudgetMs();
    const slots: Array<Record<string, unknown> | null> = new Array(idList.length).fill(null);
    await runPool(idList, detailConcurrency, async (id, slotIndex) => {
      const refs = decodeAggregatedId(id);
      if (refs.length === 0) return;
      const { info, plays } = await aggregateDetail(sources, refs);
      if (!info) return;
      // 按「清晰度优先、同清晰度速度优先」排序：TVBox 默认播第一条线路，
      // 排好序等于让电视端直接命中最优源。探测有预算（RANK_PROBE_BUDGET_MS），
      // 不可用的源仍保留在列表末尾——不能让电视端「看不到这条线路」。
      const ordered = rankEnabled()
        ? await rankSources(sources, plays, {
            vodIds: Object.fromEntries(refs.map((ref) => [ref.sourceKey, ref.vodId])),
            probeBudget,
            maxCandidates: rankMaxCandidates(),
          })
        : plays.map((play, index) => ({ ...play, score: -index }));
      slots[slotIndex] = {
        vod_id: id,
        vod_name: info.title || '',
        vod_pic: info.cover || '',
        vod_remarks: info.remarks || '',
        type_name: info.typeName || '',
        vod_year: info.year || '',
        vod_area: info.area || '',
        vod_lang: '',
        vod_actor: info.actor || '',
        vod_director: info.director || '',
        vod_content: info.desc || '',
        // 每条线路对应一个采集站，与发现页的「切换片源」一致；顺序即择优顺序
        vod_play_from: ordered.map((p) => p.sourceName).join('$$$'),
        vod_play_url: ordered
          .map((p) =>
            p.episodes
              .map((ep, i) => `第${i + 1}集$${playUrlFor(origin, ep)}`)
              .join('#')
          )
          .join('$$$'),
      };
    });
    // 按下标回填保证顺序与请求一致；失败/无资源的 id 直接略过（不留空洞）
    const list = slots.filter((item): item is Record<string, unknown> => item !== null);
    return NextResponse.json({
      code: 1,
      msg: '数据列表',
      page: 1,
      pagecount: 1,
      limit: String(PAGE_SIZE),
      total: list.length,
      list,
    });
  }

  // —— 分类列表 ——
  // TVBox 首页顶部导航单独请求 ac=class，只应返回分类、绝不带 list。
  // 此前这里漏了分支，ac=class 落进了列表分支，返回了 60 条影片和 pagecount 8414，
  // 导致 TVBox 无法正确解析分类。这里必须显式返回「纯分类」响应。
  if (ac === 'class') {
    const categories = classList();
    return NextResponse.json({
      code: 1,
      msg: '数据列表',
      page: 1,
      pagecount: 1,
      limit: String(PAGE_SIZE),
      total: categories.length,
      class: categories,
    });
  }

  // —— 列表 / 搜索 ——
  const { items, page, pageCount, cache } = await aggregateListCached(
    sources,
    {
      wd: wd || undefined,
      page: wd ? 1 : pg,
      categoryId: categoryId || undefined,
      h,
    },
    { noCache }
  );

  const list = items.slice(0, PAGE_SIZE).map((item) => ({
    vod_id: encodeAggregatedId(item.refs),
    vod_name: item.title,
    vod_pic: item.pic || '',
    vod_remarks: item.remarks || '',
    type_name: item.typeName || '',
    vod_year: item.year || '',
    vod_area: item.area || '',
    vod_lang: '',
    vod_actor: '',
    vod_director: '',
  }));

  // 缓存头：TVBox 用 OkHttp，默认不读 Cache-Control，加了无害；
  // 真正省时间的是服务端缓存（对它同样生效），ETag/304 则给支持条件请求的客户端分支用。
  // 可见性跟部署形态走：配了口令 → private（共享缓存不得跨客户端复用），免密 → public。
  const res = jsonResponseWithCache(
    req,
    {
      code: 1,
      msg: '数据列表',
      page,
      pagecount: wd ? 1 : pageCount,
      limit: String(PAGE_SIZE),
      total: list.length,
      class: wd ? [] : classList(),
      list,
      // 软死线到点的部分结果：TVBox 忽略未知字段，安全；同时给 X-Cache-Partial 便于排障
      ...(cache.partial ? { partial: true } : {}),
    },
    {
      ttlSeconds: cache.ttlSeconds,
      status: cache.status,
      ageSeconds: cache.ageSeconds,
      visibility: resolveCacheVisibility(),
    }
  );
  if (cache.partial) res.headers.set('X-Cache-Partial', '1');
  return res;
}
