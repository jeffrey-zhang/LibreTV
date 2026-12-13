import { NextResponse } from 'next/server';
import { AGGREGATED_CATEGORIES, aggregateDetail, aggregateList, decodeAggregatedId, encodeAggregatedId } from '@/lib/aggregate';
import { getEnvSources } from '@/lib/env-sources';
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
 *   ?ac=list&pg=1&t=<分类>   最近更新（不分页也可，pg 缺省 1）
 *   ?wd=关键词              聚合搜索
 *   ?ac=detail&ids=<id>     详情（多条线路并列）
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
  const categoryId = url.searchParams.get('t') || '';

  const sources = getEnvSources();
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
    const list: Record<string, unknown>[] = [];
    for (const id of idList) {
      const refs = decodeAggregatedId(id);
      if (refs.length === 0) continue;
      const { info, plays } = await aggregateDetail(sources, refs);
      if (!info) continue;
      list.push({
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
        // 每条线路对应一个采集站，与发现页的「切换片源」一致
        vod_play_from: plays.map((p) => p.sourceName).join('$$$'),
        vod_play_url: plays
          .map((p) =>
            p.episodes
              .map((ep, i) => `第${i + 1}集$${playUrlFor(origin, ep)}`)
              .join('#')
          )
          .join('$$$'),
      });
    }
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
    const classList = AGGREGATED_CATEGORIES.map((c) => ({ type_id: c.id, type_name: c.name }));
    return NextResponse.json({
      code: 1,
      msg: '数据列表',
      page: 1,
      pagecount: 1,
      limit: String(PAGE_SIZE),
      total: classList.length,
      class: classList,
    });
  }

  // —— 列表 / 搜索 ——
  const { items, page, pageCount } = await aggregateList(sources, {
    wd: wd || undefined,
    page: wd ? 1 : pg,
    categoryId: categoryId || undefined,
  });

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

  return NextResponse.json({
    code: 1,
    msg: '数据列表',
    page,
    pagecount: wd ? 1 : pageCount,
    limit: String(PAGE_SIZE),
    total: list.length,
    class: wd ? [] : AGGREGATED_CATEGORIES.map((c) => ({ type_id: c.id, type_name: c.name })),
    list,
  });
}
