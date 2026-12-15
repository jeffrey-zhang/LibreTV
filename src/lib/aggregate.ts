import { withHostLimit } from './host-gate';
import { filterAndPage, loadCatalog } from './bl-catalog';
import {
  GROUP_BY_ID,
  LEAF_BY_ID,
  TVBOX_CLASS_LIST,
  catalogOf,
  isGroupId,
  isLeafId,
} from './categories';
import type { CategoryLeaf, TvboxClassItem } from './categories';
import { cmsRequestHeaders, normalizeTitle, parseDetail, parseSearchList } from './cms-parser';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import { checkUpstreamAllowed } from './ssrf';
import type { SourceConfig, VideoDetail } from './types';

/**
 * 把多个采集站聚合成「一个源」，供电视端 TVBox 与发现页共用。
 *
 * 取数链路只有这一条：发现页走 /api/discover/list → aggregateList，
 * TVBox 走 /api/tvbox/cms → aggregateList。两端的分类、合并、排序、分页
 * 因此天然一致（差异只剩发现页可以勾选源子集与时间档）。
 *
 * 分类匹配规则从「35 条 include/exclude 正则」改为「categories.ts 里的中文名精确匹配」：
 * 采集站分类名已穷举实测，精确匹配零歧义（「古装片」不会命中「古装仙侠」，
 * 「短片」不会命中「短剧」，「电影解说」不会命中「电影」）。
 */

/** 合并后的一条影片 */
export interface AggregatedItem {
  title: string;
  pic?: string;
  remarks?: string;
  year?: string;
  area?: string;
  typeName?: string;
  actor?: string;
  director?: string;
  /** 上游 vod_time，合并后按它倒序 */
  time?: string;
  /** 这条影片在各采集站里的对应条目 */
  refs: Array<{ sourceKey: string; vodId: string }>;
}

/** 每条线路（一个采集站）的播放地址 */
export interface AggregatedPlay {
  sourceKey: string;
  sourceName: string;
  episodes: string[];
}

/**
 * 聚合接口可用的 TVBox 分类列表**全量**（92 项 = 9 个一级 + 83 个可见叶子）。
 *
 * 注意：`/api/tvbox/cms` 默认只下发其中 9 个一级（`id === groupId`），
 * 仅 `TVBOX_CLASS_LEAVES=1` 时返回全部 92 项；`aggregateList` 的分类展开
 * 仍需完整叶子定义，所以这里保持全量不变。
 * 数据来自 categories.ts 的唯一分类定义，这里只做别名导出。
 */
export const AGGREGATED_CATEGORIES: readonly TvboxClassItem[] = TVBOX_CLASS_LIST;

/** 兼容旧导出名（路由与测试此前引用 TVBOX_CATEGORIES） */
export const TVBOX_CATEGORIES: readonly TvboxClassItem[] = TVBOX_CLASS_LIST;

/** 分类浏览时每个采集站最多并发请求多少个叶子分类（兼顾覆盖度与耗时） */
export const MAX_CATEGORY_LEAVES = 3;

/** 采集站 class 列表缓存时长 */
const CLASS_CACHE_TTL_MS = 15 * 60 * 1000;

/** 采集站 class 里的一个分类项（`?ac=list` 响应的 class 数组） */
export interface SourceClass {
  typeId: string;
  typeName: string;
}

/**
 * 出网校验（点播源专用）。
 *
 * 默认沿用严格口径 `checkUpstreamAllowed`（公网 http/https + DNS 解析校验）；
 * 部署者显式设 `SOURCES_ALLOW_PRIVATE=1` 时只校验协议，放行内网自建采集站
 * （否则 LAN 里的 CMS 会被 SSRF 防护静默拦下，添加成功却取不到数据）。
 */
export async function checkSourceUrlAllowed(
  urlString: string
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (process.env.SOURCES_ALLOW_PRIVATE === '1') {
    try {
      const parsed = new URL(urlString);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { ok: false, reason: '源地址仅支持 http/https 协议' };
      }
      return { ok: true };
    } catch {
      return { ok: false, reason: '无效的源地址' };
    }
  }
  return checkUpstreamAllowed(urlString);
}

/**
 * 解析 `?ac=list` 响应里的 class 数组为标准结构。
 * 兼容 type_id / typeId、type_name / typeName 两种写法，非法项直接丢弃。
 */
export function parseSourceClasses(data: unknown): SourceClass[] {
  const raw = (data as { class?: unknown } | null | undefined)?.class;
  if (!Array.isArray(raw)) return [];
  const out: SourceClass[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as Record<string, unknown>;
    const typeIdRaw = item.type_id ?? item.typeId;
    const typeNameRaw = item.type_name ?? item.typeName;
    if (typeIdRaw === undefined || typeIdRaw === null) continue;
    const typeId = String(typeIdRaw).trim();
    const typeName = typeof typeNameRaw === 'string' ? typeNameRaw.trim() : '';
    if (!typeId || !typeName) continue;
    out.push({ typeId, typeName });
  }
  return out;
}

/**
 * 单个叶子在某站 class 里的 type_id。
 *
 * 只认「中文名精确匹配」（names 是穷举实测过的分类名）；精确名没命中时，
 * 才用 leaf.pattern 兜底（应对采集站将来新增的分类名）。
 */
function matchLeafTypeIds(classes: SourceClass[], leaf: CategoryLeaf, max: number): string[] {
  const picked: string[] = [];
  const used = new Set<string>();

  for (const name of leaf.names) {
    for (const item of classes) {
      if (item.typeName !== name || used.has(item.typeId)) continue;
      used.add(item.typeId);
      picked.push(item.typeId);
      if (picked.length >= max) return picked;
    }
  }
  if (picked.length > 0) return picked;

  if (leaf.pattern) {
    for (const item of classes) {
      if (!leaf.pattern.test(item.typeName) || used.has(item.typeId)) continue;
      used.add(item.typeId);
      picked.push(item.typeId);
      if (picked.length >= max) return picked;
    }
  }
  return picked;
}

/**
 * 从某个采集站的 class 列表中，解析出属于指定分类的采集站类型 ID。
 *
 * - 目录型叶子（有 catalog）→ `[]`（不走采集站 class，数据来自静态目录）；
 * - 二级叶子 → 该叶子精确名命中的 type_id（去重，最多 `max` 个）；
 * - 一级 → 展开其下所有叶子（树序）收集 type_id；超过 `max` 时按 `page` 轮转取窗口；
 * - 未知 id → `[]`（调用方跳过该站，绝不拿错误的 t 去查）。
 *
 * 为什么一级要轮转：一级 `movie` 有 21 个叶子，一次全展开 = 21 × 7 源 = 147 个请求必超时；
 * 取窗口 3 → 7 源 × 3 = 21 个并发（与改造前同量级）；`page` 参与取模，翻页换一批叶子，
 * 持续翻页即可覆盖全部叶子。TVBox 与发现页传同一个 `pg`，所以同一页两边内容一致。
 */
export function resolveCategoryTypeIds(
  classes: SourceClass[],
  categoryId: string,
  opts: { max?: number; page?: number } = {}
): string[] {
  const max = Math.max(1, Math.trunc(opts.max ?? MAX_CATEGORY_LEAVES) || MAX_CATEGORY_LEAVES);
  const page = Math.max(1, Math.trunc(opts.page ?? 1) || 1);
  const id = String(categoryId || '').trim();
  if (!id) return [];

  const leaf = LEAF_BY_ID.get(id);
  if (leaf) {
    if (leaf.catalog) return [];
    return matchLeafTypeIds(classes, leaf, max);
  }

  const group = GROUP_BY_ID.get(id);
  if (!group) return [];

  // 一级：逐叶子按树序收集（跨叶子去重，避免两个叶子命中同一个 type_id）
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const child of group.children) {
    if (child.catalog) continue;
    for (const typeId of matchLeafTypeIds(classes, child, Number.MAX_SAFE_INTEGER)) {
      if (seen.has(typeId)) continue;
      seen.add(typeId);
      ids.push(typeId);
    }
  }

  if (ids.length === 0) return [];
  if (ids.length <= max) return ids;

  const start = ((page - 1) * max) % ids.length;
  const window: string[] = [];
  for (let i = 0; i < max; i += 1) window.push(ids[(start + i) % ids.length]);
  return window;
}

/**
 * 拉取（并缓存）某个采集站的 class 列表。
 * 用 `?ac=list`——实测所有采集站都支持，且无需额外参数即可拿到 class 数组。
 */
async function fetchSourceClasses(
  source: SourceConfig,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<SourceClass[]> {
  const cacheKey = `tvbox:classes:${source.url}`;
  const cached = getCache<SourceClass[]>(cacheKey);
  if (cached) return cached;

  const verdict = await checkSourceUrlAllowed(source.url);
  if (!verdict.ok) throw new Error(verdict.reason);
  const query = new URLSearchParams({ ac: 'list' }).toString();
  // 走 host-gate：同一采集站的多个镜像域共用配额，避免搜索/聚合/预热同时打满被限流
  const res = await withHostLimit(source.url, () =>
    fetchUpstream(`${source.url}?${query}`, { timeoutMs, headers: cmsRequestHeaders(), signal })
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const classes = parseSourceClasses(await res.json());
  // 只有拿到有效 class 才缓存，空结果下不缓存以便下次重试
  if (classes.length > 0) setCache(cacheKey, classes, CLASS_CACHE_TTL_MS);
  return classes;
}

/**
 * 影片 id 的编码：一条影片可能对应多个采集站，用 ~ 连接，站内用 `-` 分隔。
 *
 * 分隔符约定：`sourceKey` 只允许 `[a-z0-9_]`（source-store 的 KEY_PATTERN 保证），
 * 因此第一个 `-` 就是分隔符；`vodId` 里可以合法地含 `-`（maccms 的分集/合集 id 很常见）。
 * 解码必须用 indexOf 而不是 lastIndexOf，否则 `web_ab12-123-1` 会被拆成
 * sourceKey=`web_ab12-123`（不存在的源）→ 详情静默拿不到线路。
 */
export function encodeAggregatedId(refs: Array<{ sourceKey: string; vodId: string }>): string {
  return refs.map((r) => `${r.sourceKey}-${r.vodId}`).join('~');
}

export function decodeAggregatedId(id: string): Array<{ sourceKey: string; vodId: string }> {
  return id
    .split('~')
    .map((part) => {
      // 从「第一个」分隔符切：sourceKey 不含 `-`，vodId 可以含
      const at = part.indexOf('-');
      if (at <= 0) return null;
      const sourceKey = part.slice(0, at);
      const vodId = part.slice(at + 1);
      if (!sourceKey || !vodId) return null;
      return { sourceKey, vodId };
    })
    .filter((v): v is { sourceKey: string; vodId: string } => v !== null);
}

interface SourcePage {
  items: ReturnType<typeof parseSearchList>;
  pageCount: number;
}

/** 拉取单个采集站的单个分页；`params` 可携带 wd（搜索）或 t（分类，按该站自己的数字 ID） */
async function fetchSourcePage(
  source: SourceConfig,
  params: Record<string, string>,
  timeoutMs: number,
  signal?: AbortSignal
): Promise<SourcePage> {
  const verdict = await checkSourceUrlAllowed(source.url);
  if (!verdict.ok) throw new Error(verdict.reason);
  const query = new URLSearchParams({ ac: 'videolist', ...params }).toString();
  const res = await withHostLimit(source.url, () =>
    fetchUpstream(`${source.url}?${query}`, { timeoutMs, headers: cmsRequestHeaders(), signal })
  );
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const data = (await res.json()) as { pagecount?: unknown };
  const items = parseSearchList(data, source);
  const raw = parseInt(String(data?.pagecount ?? '1'), 10);
  return { items, pageCount: Number.isFinite(raw) && raw > 0 ? raw : 1 };
}

/** 同名影片合并：标题归一后作为分组键，年份不同视为不同影片 */
function groupKey(title: string, year?: string): string {
  return `${normalizeTitle(title)}|${year || ''}`;
}

function mergeInto(target: AggregatedItem, item: AggregatedItem): void {
  // 补充缺失的元信息：不同站字段完整度差别很大，取各家之长
  target.pic = target.pic || item.pic;
  target.remarks = target.remarks || item.remarks;
  target.actor = target.actor || item.actor;
  target.director = target.director || item.director;
  target.area = target.area || item.area;
  target.typeName = target.typeName || item.typeName;
  target.time = target.time || item.time;
  for (const ref of item.refs) {
    if (!target.refs.some((r) => r.sourceKey === ref.sourceKey && r.vodId === ref.vodId)) {
      target.refs.push(ref);
    }
  }
}

/** 一个待发的分页请求：采集站 + 该站自己的查询参数（wd 或 t） */
interface PageTask {
  source: SourceConfig;
  params: Record<string, string>;
}

/**
 * 聚合一个分页。
 *
 * - 目录型分类（耽美）：读 public/bl-catalog.json → 年份筛选 → time 倒序 → 每页 60；
 * - 有 `categoryId`：按分类解析出每个站自己的数字 t（一级会按 page 轮转取 3 个叶子），
 *   再请求 `?ac=videolist&t=<该站 type_id>&pg=<page>`，结果不做本地关键词过滤
 *   （采集站已按分类返回，本地再过滤会把正确结果删掉）；找不到匹配分类的站直接跳过；
 * - 有 `wd`：原样转发搜索（行为与修复前一致）；
 * - 都没有：最近更新（各站最新列表）。
 *
 * 合并后按 `time`（vod_time）倒序，缺 time 的置后并保持稳定顺序。
 */
/**
 * 聚合的「软死线」（毫秒）：到点就把**已收集到的**结果返回，未完成的源继续在后台跑。
 *
 * 两阶段 `Promise.allSettled` 的语义是「等最慢的那个源」：快源的结果被压着，
 * 冷缓存首次访问的 TTFB 完全由最慢源决定（实测 1.3s~14s 不等）。
 * 软死线让「快源先出内容」，慢源的结果会在下次请求时命中缓存。
 *
 * 到点返回的是**部分结果**：返回值会带 `partial: true`，让缓存层用短 TTL 落盘
 * （否则残缺列表会被预热写入的 1800s 钉住半小时），并让预热器把它计为失败。
 *
 * 0 = 关闭（退回等全部完成）。可用 AGGREGATE_SOFT_DEADLINE_MS 覆盖。
 */
const SOFT_DEADLINE_MS = (() => {
  const raw = Number.parseInt(process.env.AGGREGATE_SOFT_DEADLINE_MS || '', 10);
  if (!Number.isFinite(raw)) return 4000;
  return raw >= 0 && raw <= 30_000 ? raw : 4000;
})();

/** 软死线到点时，已收集条目少于此数就继续等（避免首次启动/上游全慢时返回空列表） */
const MIN_EARLY_ITEMS = 12;

/**
 * 最近一次「用户请求」的时间戳（globalThis 共享）。
 *
 * 后台预热与用户请求打的是同一批采集站。预热每轮几百个请求，若不分时机，
 * 用户点开发现页时正好在跟预热抢带宽。预热器据此让路（最近 60s 有用户活动就跳过本轮）。
 */
const ACTIVITY_KEY = Symbol.for('libretv.aggregate.activity.v1');

interface ActivityGlobals {
  lastUserActivityAt: number;
}

function activityState(): ActivityGlobals {
  const box = globalThis as unknown as Record<symbol, ActivityGlobals | undefined>;
  let slot = box[ACTIVITY_KEY];
  if (!slot) {
    slot = { lastUserActivityAt: 0 };
    box[ACTIVITY_KEY] = slot;
  }
  return slot;
}

/** 最近一次前台（非预热）聚合请求的时间戳；0 表示从未有用户请求 */
export function getLastUserActivityAt(): number {
  return activityState().lastUserActivityAt;
}

export async function aggregateList(
  sources: SourceConfig[],
  options: {
    wd?: string;
    page?: number;
    categoryId?: string;
    /** 最近 N 小时（透传上游 &h=，0 或缺省表示不限） */
    h?: number;
    /** 目录型分类的年份筛选（'all' / 'y2025' / '2025' / 'yolder'） */
    year?: string;
    timeoutMs?: number;
    /** 后台任务（定时预热）：不更新「用户活动」时间戳，且会被用户请求让路 */
    background?: boolean;
  }
): Promise<{ items: AggregatedItem[]; page: number; pageCount: number; partial?: boolean }> {
  const page = Math.max(1, Math.trunc(options.page ?? 1) || 1);
  const timeoutMs = options.timeoutMs ?? 9000;
  // 前台请求打点：预热器据此判断「最近有没有用户在等」，有就让路
  if (!options.background) activityState().lastUserActivityAt = Date.now();
  const wd = options.wd?.trim() || undefined;
  const rawCategory = options.categoryId?.trim() || '';
  // 未知分类 ID 视为「最新」，避免把非法 t 透传给采集站
  const categoryId =
    rawCategory && (isGroupId(rawCategory) || isLeafId(rawCategory)) ? rawCategory : undefined;

  // —— 目录型分类（耽美）：不查采集站，读静态目录 ——
  const catalogFile = categoryId ? catalogOf(categoryId) : undefined;
  if (catalogFile && !wd) {
    const rows = await loadCatalog(catalogFile);
    const paged = filterAndPage(rows, { year: options.year, page });
    return {
      items: paged.items.map((row) => ({
        title: row.name,
        pic: row.pic,
        remarks: row.remarks,
        year: row.year,
        typeName: row.type,
        time: row.time,
        refs: [{ sourceKey: row.srcKey, vodId: row.vodId }],
      })),
      page: paged.page,
      pageCount: paged.pageCount,
    };
  }

  const hours = Number.isFinite(options.h) && (options.h as number) > 0 ? String(options.h) : undefined;

  /**
   * 每站一条「流水线」：拿到 class 就立刻发该站的分页请求，
   * 不再「所有站的第一阶段都完成 → 才开始第二阶段」。
   * 两阶段 barrier 让总耗时 = 最慢站的 class + 最慢站的分页；流水线后 = 最慢站的两步之和。
   */
  const collected: SourcePage[] = [];
  const pipelines: Array<Promise<void>> = [];
  /**
   * 软死线到点后用来中止仍在跑的 pipeline。
   *
   * 软死线原来只是「不等」，未完成的请求继续跑到 timeoutMs（默认 9s），结果写进一个
   * 没人再读的 collected 数组：纯浪费上游带宽，还继续占着该 host 的并发名额，
   * 与用户的下一次请求抢闸门。到点 abort 掉，名额与带宽立刻归还。
   * SOFT_DEADLINE_MS=0（关闭软死线）时不建 controller，行为与原来完全一致。
   */
  const deadlineController = SOFT_DEADLINE_MS > 0 ? new AbortController() : null;
  const signal = deadlineController?.signal;

  if (categoryId && !wd) {
    for (const source of sources) {
      pipelines.push(
        (async () => {
          const classes = await fetchSourceClasses(source, timeoutMs, signal);
          const typeIds = resolveCategoryTypeIds(classes, categoryId, { page });
          if (typeIds.length === 0) return;
          const pages = await Promise.all(
            typeIds.map((typeId) => {
              const params: Record<string, string> = { t: typeId, pg: String(page) };
              if (hours) params.h = hours;
              return fetchSourcePage(source, params, timeoutMs, signal);
            })
          );
          collected.push(...pages);
        })()
      );
    }
  } else {
    // 最新 / 搜索：所有站共用同一组参数，直接发分页（不需要先取 class）
    const params: Record<string, string> = { pg: String(page) };
    if (wd) params.wd = wd;
    if (hours) params.h = hours;
    for (const source of sources) {
      pipelines.push(
        fetchSourcePage(source, params, timeoutMs, signal).then((result) => {
          collected.push(result);
        })
      );
    }
  }

  if (pipelines.length === 0) {
    return { items: [], page, pageCount: 1 };
  }

  /**
   * 软死线竞速：用 race 的**胜者**直接判定「到点时是否已经全部完成」。
   *
   * 不要用「allSettled 的 .then 里置一个 settled 标志」那种写法：标志与 race 的结算
   * 之间隔了两个微任务跳，若所有 pipeline 恰好在 deadline 同一拍 settle，会误判成
   * 部分结果（完整内容被打上 partial → 20s TTL + X-Cache-Partial: 1）。
   * `all.then(() => 'all')` 只是给 race 造一个带标签的 promise，`all` 本身仍可 await。
   */
  const all = Promise.allSettled(pipelines);
  let partial = false;
  if (SOFT_DEADLINE_MS > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<'deadline'>((resolve) => {
      timer = setTimeout(() => resolve('deadline'), SOFT_DEADLINE_MS);
      (timer as unknown as { unref?: () => void }).unref?.();
    });
    const winner = await Promise.race([all.then(() => 'all' as const), deadline]);
    if (timer) clearTimeout(timer);
    // 到点但内容太少：说明上游普遍慢，继续等（返回半空列表比等几秒更糟）
    const collectedItems = collected.reduce((sum, p) => sum + p.items.length, 0);
    if (collectedItems < MIN_EARLY_ITEMS) {
      await all;
    } else if (winner === 'deadline') {
      // 软死线命中：本次返回的是**部分结果**（慢源的条目缺着）。标记出来让缓存层
      // 用短 TTL 落盘、让路由打 X-Cache-Partial、让预热器不计成功，
      // 否则一次慢源抖动产出的残缺列表会被预热写入的 1800s 钉住半小时。
      partial = true;
      deadlineController?.abort();
    }
  } else {
    await all;
  }

  const merged = new Map<string, AggregatedItem>();
  let pageCount = 1;
  for (const result of collected) {
    pageCount = Math.max(pageCount, result.pageCount);
    for (const item of result.items) {
      if (!item.name) continue;
      const key = groupKey(item.name, item.year);
      const next: AggregatedItem = {
        title: item.name,
        pic: item.pic,
        remarks: item.remarks,
        year: item.year,
        area: item.area,
        typeName: item.typeName,
        time: item.time,
        refs: [{ sourceKey: item.sourceKey, vodId: item.vodId }],
      };
      const existing = merged.get(key);
      if (existing) mergeInto(existing, next);
      else merged.set(key, next);
    }
  }

  // 按 vod_time 倒序；缺 time 的（空串）自然排到最后，同值保持稳定顺序
  const items = [...merged.values()].sort((a, b) =>
    String(b.time || '').localeCompare(String(a.time || ''))
  );

  return partial
    ? { items, page, pageCount: Math.max(1, pageCount), partial: true }
    : { items, page, pageCount: Math.max(1, pageCount) };
}

/** 聚合详情：把各家对应条目的线路并列出来 */
export async function aggregateDetail(
  sources: SourceConfig[],
  refs: Array<{ sourceKey: string; vodId: string }>,
  timeoutMs = 10000
): Promise<{ info: VideoDetail['videoInfo'] | null; plays: AggregatedPlay[] }> {
  const byKey = new Map(sources.map((s) => [s.key, s]));
  const settled = await Promise.allSettled(
    refs.map(async (ref) => {
      const source = byKey.get(ref.sourceKey);
      if (!source) throw new Error('未知的源');
      const verdict = await checkSourceUrlAllowed(source.url);
      if (!verdict.ok) throw new Error(verdict.reason);
      const query = new URLSearchParams({ ac: 'videolist', ids: ref.vodId }).toString();
      // 过 host 闸门（N6）：列表路径早就过了，详情路径原来没过。详情是「每次开影片都会走」
      // 的链路，多用户叠加时对同一 host 的并发完全不受控，正好命中闸门注释想避免的场景。
      const res = await withHostLimit(source.url, () =>
        fetchUpstream(`${source.url}?${query}`, {
          timeoutMs,
          headers: cmsRequestHeaders(),
        })
      );
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const detail = parseDetail(await res.json(), source);
      return { source, detail };
    })
  );

  let info: VideoDetail['videoInfo'] | null = null;
  const plays: AggregatedPlay[] = [];
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    const { source, detail } = result.value;
    if (!info) info = detail.videoInfo;
    if (detail.episodes.length > 0) {
      plays.push({ sourceKey: source.key, sourceName: source.name, episodes: detail.episodes });
    }
  }
  return { info, plays };
}
