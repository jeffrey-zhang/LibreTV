import { NextResponse } from 'next/server';
import { aggregateDetail, decodeAggregatedId } from '@/lib/aggregate';
import { aggregateListCached } from '@/lib/aggregate-cache';
import { guardRequest } from '@/lib/api-guard';
import { normalizeTitle } from '@/lib/cms-parser';
import { getSources } from '@/lib/source-store';
import {
  rankEnabled,
  rankFallbackMs,
  rankMaxCandidates,
  rankProbeBudgetMs,
  rankSources,
} from '@/lib/source-rank';
import type { DetailRankResponse, RankedSource } from '@/lib/types';

export const runtime = 'nodejs';

/**
 * 多源择优排序：给「同一部影片在各采集站的线路」测速 + 探清晰度，按
 * 「清晰度优先、同清晰度速度优先」排出候选，供前端自动选源与自动 fallback。
 *
 * GET /api/detail/rank?id=<vodId>&sources=<逗号分隔源 key>&title=<片名>
 *
 * id 的三种形态：
 * 1. 聚合 id（`源A-id1~源B-id2`，TVBox 用）→ 直接解出各源各自的 id；
 * 2. 普通 id + title：浏览器观看页只有「某个源的 id」，同一部影片在其他站是另一个 id，
 *    所以按片名跨源搜一次再取详情——否则候选永远只有当前这一个源，fallback 无从谈起；
 * 3. 普通 id 无 title：按「同 id 在各源通用」的乐观假设取详情（部分镜像站确实如此）。
 *
 * 详情（aggregateDetail）是必要开销：探测必须基于真实的 m3u8 地址，不能再查一遍详情。
 * 排序本身有预算（RANK_PROBE_BUDGET_MS），超时未探完的源标记未探测但仍可用。
 */

/** 单次请求最多参与排序的源数：防止把全部源一次拉满 */
const MAX_SOURCES = 20;

/** 浏览器侧返回的候选上限：再多也没有 fallback 的意义，还会撑大响应 */
const MAX_RETURNED = 12;

/** 片名太短（一两个字）时跨源搜索噪声太大，不如退回同 id 假设 */
const MIN_TITLE_LENGTH = 2;

function rankResponse(payload: DetailRankResponse): NextResponse {
  return NextResponse.json(payload, {
    headers: {
      // 便于线上排障时一眼看出响应来自择优链路（而非普通 /api/detail）
      'X-Rank': '1',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * 解出「各源各自的影片 id」。
 * 拿不到可靠映射时退回「同一个 id 适用于所有源」，让 aggregateDetail 自己筛掉没有该片的源。
 */
async function resolveRefs(
  pool: Array<{ key: string; name: string; url: string; detail?: string }>,
  id: string,
  title: string
): Promise<Array<{ sourceKey: string; vodId: string }>> {
  const inPool = (key: string) => pool.some((source) => source.key === key);

  if (id.includes('~')) {
    const refs = decodeAggregatedId(id).filter((ref) => inPool(ref.sourceKey));
    if (refs.length > 0) return refs;
  }

  if (title.length >= MIN_TITLE_LENGTH) {
    try {
      // 复用聚合搜索（带服务端缓存）：一次拿到同名影片在各站的 id。
      // 必须走 aggregateListCached：原来直接调 aggregateList，播放页每次打开都要付一次
      // 7 源并发搜索（1.6~2.7s）且白白多打 7 个上游请求。pool 子集有独立 srcsHash，
      // 天然分桶，不会污染发现页/TVBox 的全源缓存。
      const { items } = await aggregateListCached(pool, { wd: title, page: 1, timeoutMs: 8000 });
      const wanted = normalizeTitle(title);
      const hit =
        items.find((item) => normalizeTitle(item.title) === wanted) ??
        items.find((item) => normalizeTitle(item.title).startsWith(wanted));
      const refs = hit?.refs.filter((ref) => inPool(ref.sourceKey)) ?? [];
      if (refs.length > 0) return refs;
    } catch {
      // 搜索失败不阻塞：退回同 id 假设，至少还能把当前源排出来
    }
  }

  return pool.map((source) => ({ sourceKey: source.key, vodId: id }));
}

export async function GET(req: Request) {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const id = (url.searchParams.get('id') || '').trim();
  const title = (url.searchParams.get('title') || '').trim();
  const requestedKeys = (url.searchParams.get('sources') || '')
    .split(',')
    .map((key) => key.trim())
    .filter(Boolean);

  // 聚合 id 含 `~`、站内 id 常见 `-`/数字/字母；其余字符一律视为非法
  if (!id || !/^[\w~.-]+$/.test(id) || id.length > 512) {
    return NextResponse.json({ error: '无效的视频ID' }, { status: 400 });
  }

  const { sources } = await getSources();
  const allowed = new Set(requestedKeys);
  const pool = (allowed.size > 0 ? sources.filter((source) => allowed.has(source.key)) : sources).slice(
    0,
    MAX_SOURCES
  );

  const enabled = rankEnabled();
  const startedAt = Date.now();

  // 无源可排：返回空列表而不是报错，前端据此退回单源 detail
  if (pool.length === 0) {
    return rankResponse({ items: [], probeMs: 0, enabled, fallbackMs: rankFallbackMs() });
  }

  try {
    const refs = await resolveRefs(pool, id, title);
    const { info, plays } = await aggregateDetail(pool, refs);
    const vodIds = Object.fromEntries(refs.map((ref) => [ref.sourceKey, ref.vodId]));

    let items: RankedSource[];
    if (enabled) {
      items = await rankSources(pool, plays, {
        vodId: id,
        vodIds,
        probeBudget: rankProbeBudgetMs(),
        maxCandidates: rankMaxCandidates(),
        signal: req.signal,
      });
    } else {
      // RANK_ENABLED=0：完全退回原行为——不探测、不排序，按详情返回顺序
      items = plays.map((play, index) => ({
        sourceKey: play.sourceKey,
        sourceName: play.sourceName,
        episodes: play.episodes,
        score: -index,
        available: true,
        probed: false,
        vodId: vodIds[play.sourceKey],
        sourceUrl: pool.find((source) => source.key === play.sourceKey)?.url,
        sourceDetail: pool.find((source) => source.key === play.sourceKey)?.detail,
      }));
    }

    return rankResponse({
      items: items.slice(0, MAX_RETURNED),
      probeMs: Date.now() - startedAt,
      enabled,
      fallbackMs: enabled ? rankFallbackMs() : 0,
      info,
    });
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : '获取详情失败' },
      { status: 502, headers: { 'X-Rank': '1' } }
    );
  }
}
