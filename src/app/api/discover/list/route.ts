import { NextResponse } from 'next/server';
import { aggregateListCached } from '@/lib/aggregate-cache';
import { jsonResponseWithCache } from '@/lib/http-cache';
import { getSources } from '@/lib/source-store';

export const runtime = 'nodejs';

/**
 * 发现页列表接口（公开只读）。
 *
 * 发现页此前在浏览器里直接并发请求各采集站再自己合并——那套逻辑（跨源合并、
 * 分类匹配、翻页去重）与服务端 TVBox 的实现是两份代码，两边内容必然漂移。
 * 现在发现页只渲染，取数统一走 `aggregateListCached`——与 TVBox 同一条链路、
 * 同一份服务端缓存（同分类同页同源集合 = 同一个缓存 key）。
 *
 * 参数：
 *   cat  一级/二级分类 id（缺省 = 各站最新）
 *   pg   页码（clamp 1..1000）
 *   h    最近 N 小时（只允许 0/24/168/720，与发现页时间档一致）
 *   src  逗号分隔的源 key 子集（缺省 = 全部；未知 key 忽略）
 *   year 目录型分类的年份档（'all' / 'y2025' / '2025' / 'yolder'）
 *   nocache=1  跳过缓存读（强制回源并刷新缓存），便于调试与强制更新
 */

/** 允许的时间档（白名单，防止被当成任意上游参数透传） */
const ALLOWED_HOURS = new Set([0, 24, 168, 720]);

/**
 * 单页条数上限，必须与 TVBox 聚合接口的 PAGE_SIZE 保持一致。
 * 「发现页与 TVBox 同分类同页内容一致」是靠两边都切同一刀保证的：
 * aggregateList 一次合并的结果可能远超 60 条（3 个二级 × 7 个源），
 * 不切的话发现页会显示 200 条而 TVBox 只有 60 条，集合必然对不上。
 */
const PAGE_SIZE = 60;

function parseIntClamped(raw: string | null, fallback: number, min: number, max: number): number {
  const value = Number.parseInt(raw ?? '', 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

export async function GET(req: Request): Promise<NextResponse> {
  const url = new URL(req.url);
  const cat = (url.searchParams.get('cat') || '').trim();
  const pg = parseIntClamped(url.searchParams.get('pg'), 1, 1, 1000);
  const hoursRaw = parseIntClamped(url.searchParams.get('h'), 0, 0, 100000);
  const h = ALLOWED_HOURS.has(hoursRaw) ? hoursRaw : 0;
  const year = (url.searchParams.get('year') || '').trim();
  const srcParam = (url.searchParams.get('src') || '').trim();
  const noCache = url.searchParams.get('nocache') === '1';

  const { sources } = await getSources();
  const wanted = srcParam
    ? new Set(
        srcParam
          .split(',')
          .map((key) => key.trim())
          .filter(Boolean)
      )
    : null;
  const picked = wanted ? sources.filter((source) => wanted.has(source.key)) : sources;

  if (picked.length === 0) {
    return NextResponse.json({
      items: [],
      page: pg,
      pageCount: 1,
      total: 0,
      hint: sources.length === 0 ? '服务端未配置点播源' : '所选片源都不可用',
    });
  }

  const { items, page, pageCount, cache } = await aggregateListCached(
    picked,
    {
      categoryId: cat || undefined,
      page: pg,
      h,
      year: year || undefined,
    },
    { noCache }
  );

  // srcUrl 用全量源表解析：目录型分类的条目可能来自「当前未勾选但存在」的源
  const byKey = new Map(sources.map((source) => [source.key, source]));
  const list = items.slice(0, PAGE_SIZE).map((item) => {
    const primary = item.refs[0];
    const matched = primary ? byKey.get(primary.sourceKey) : undefined;
    return {
      vodId: primary?.vodId || '',
      name: item.title,
      pic: item.pic || '',
      remarks: item.remarks || '',
      year: item.year || '',
      score: '',
      time: item.time || '',
      srcKey: primary?.sourceKey || '',
      srcName: matched?.name || '',
      srcUrl: matched?.url || '',
      nsrc: item.refs.length,
    };
  });

  // 缓存头：TTL 内浏览器直接用本地副本；ETag 让过期后的回访只付 304 的代价
  const res = jsonResponseWithCache(
    req,
    {
      items: list,
      page,
      pageCount,
      total: list.length,
      // 软死线到点返回的残缺列表要能被识别：TVBox/发现页忽略未知字段，安全；
      // 响应头另给 X-Cache-Partial 便于线上用 curl 一眼看出
      ...(cache.partial ? { partial: true } : {}),
    },
    { ttlSeconds: cache.ttlSeconds, status: cache.status, ageSeconds: cache.ageSeconds }
  );
  if (cache.partial) res.headers.set('X-Cache-Partial', '1');
  return res;
}
