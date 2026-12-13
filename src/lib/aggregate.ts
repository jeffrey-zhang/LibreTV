import { cmsRequestHeaders, normalizeTitle, parseDetail, parseSearchList } from './cms-parser';
import { fetchUpstream, getCache, setCache } from './fetch-utils';
import { checkUpstreamAllowed } from './ssrf';
import type { SourceConfig, VideoDetail } from './types';

/**
 * 把多个采集站聚合成「一个源」，供电视端 TVBox 使用。
 *
 * 发现页（/discover.html）是在浏览器里同时请求多个采集站再合并，TVBox 只认单个苹果CMS 接口，
 * 所以这里把同样的聚合搬到服务端：一个接口内部查所有源，同名影片合并成一条，
 * 播放时把各家线路并列成多条线路，效果与发现页一致。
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
 * 聚合接口返回给 TVBox 的分类列表（35 项：5 个大类 + 30 个细分分类）。
 *
 * 为什么不是只有 5 类：各采集站真实存在的「动作片 / 国产剧 / 大陆综艺 / 国产动漫……」
 * 等细分类型，之前只被 include/exclude/preferred 规则折叠进 5 个大类用于内部取数，
 * 并没有作为分类返回给 TVBox，导致电视端只能看到 5 个分类。这里把它们作为独立分类
 * 暴露出去，名称带层级前缀（如「电影·动作片」）以便在 TVBox 扁平分类栏里看出归属。
 *
 * 顺序按「大类 + 紧随其后的细分」排列，保证电视端分类栏视觉上成组。
 */
export const TVBOX_CATEGORIES: Array<{ id: string; name: string }> = [
  { id: 'movie', name: '电影' },
  { id: 'movie_action', name: '电影·动作片' },
  { id: 'movie_comedy', name: '电影·喜剧片' },
  { id: 'movie_romance', name: '电影·爱情片' },
  { id: 'movie_scifi', name: '电影·科幻片' },
  { id: 'movie_drama', name: '电影·剧情片' },
  { id: 'movie_war', name: '电影·战争片' },
  { id: 'movie_horror', name: '电影·恐怖片' },
  { id: 'movie_thriller', name: '电影·惊悚片' },
  { id: 'movie_mystery', name: '电影·悬疑片' },
  { id: 'movie_crime', name: '电影·犯罪片' },
  { id: 'movie_costume', name: '电影·古装片' },
  { id: 'movie_short', name: '电影·短片' },
  { id: 'tv', name: '电视剧' },
  { id: 'tv_cn', name: '电视剧·国产剧' },
  { id: 'tv_us', name: '电视剧·欧美剧' },
  { id: 'tv_hk', name: '电视剧·香港剧' },
  { id: 'tv_kr', name: '电视剧·韩国剧' },
  { id: 'tv_jp', name: '电视剧·日本剧' },
  { id: 'tv_tw', name: '电视剧·台湾剧' },
  { id: 'tv_th', name: '电视剧·泰国剧' },
  { id: 'tv_overseas', name: '电视剧·海外剧' },
  { id: 'tv_short', name: '电视剧·短剧' },
  { id: 'variety', name: '综艺' },
  { id: 'variety_cn', name: '综艺·大陆综艺' },
  { id: 'variety_hk_tw', name: '综艺·港台综艺' },
  { id: 'variety_jp_kr', name: '综艺·日韩综艺' },
  { id: 'variety_west', name: '综艺·欧美综艺' },
  { id: 'anime', name: '动漫' },
  { id: 'anime_cn', name: '动漫·国产动漫' },
  { id: 'anime_jp_kr', name: '动漫·日韩动漫' },
  { id: 'anime_west', name: '动漫·欧美动漫' },
  { id: 'anime_hk_tw', name: '动漫·港台动漫' },
  { id: 'anime_movie', name: '动漫·动漫电影' },
  { id: 'doc', name: '纪录片' },
];

/**
 * 兼容旧导出名：路由与测试此前引用 `AGGREGATED_CATEGORIES`。
 * 值即上面的 35 项 `TVBOX_CATEGORIES`，保留别名可把改动面降到最小。
 */
export const AGGREGATED_CATEGORIES = TVBOX_CATEGORIES;

/** 采集站 class 里的一个分类项（`?ac=list` 响应的 class 数组） */
export interface SourceClass {
  typeId: string;
  typeName: string;
}

/**
 * 各采集站分类 ID 完全不统一（同一个「电影」，光速是 1、金鹰是 2、魔都是 7），
 * 所以绝不能硬编码「movie→1」这种数字映射，只能按中文分类名去匹配每个站自己的 class。
 *
 * 每个聚合分类用一组规则：
 * - include：分类名命中其中之一即视为属于该分类（覆盖 parent 与各类叶子分类）；
 * - exclude：命中即排除（如「动漫电影」要从电影里剔除给动漫；「伦理」整体排除）；
 * - preferred：候选很多时按此顺序取前若干项，保证拿到的是「有内容且具代表性」的分类，
 *   而不是一个空的父分类（实测多家站点的父分类 `t` 返回空，只有叶子分类有片）。
 */
interface CategoryRule {
  include: RegExp;
  exclude?: RegExp;
  preferred: string[];
}

/**
 * 30 条细分分类规则（5 个主分类之外的新增项）。
 *
 * 结构与主分类规则完全一致：`resolveCategoryTypeIds` 按分类中文名匹配各站 class，
 * 所以细分分类天然复用同一套解析链路——`categoryId='movie_action'` 会命中各站的
 * 「动作片」分类。主分类规则保持不变，行为不受影响。
 */
const TVBOX_CATEGORY_RULES_EXTRA: Record<string, CategoryRule> = {
  movie_action: { include: /动作/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['动作片', '动作'] },
  movie_comedy: { include: /喜剧/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['喜剧片', '喜剧'] },
  movie_romance: { include: /爱情/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['爱情片', '爱情'] },
  movie_scifi: { include: /科幻/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['科幻片', '科幻'] },
  movie_drama: { include: /剧情/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['剧情片', '剧情'] },
  movie_war: { include: /战争/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['战争片', '战争'] },
  movie_horror: { include: /恐怖/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['恐怖片', '恐怖'] },
  movie_thriller: { include: /惊悚/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['惊悚片', '惊悚'] },
  movie_mystery: { include: /悬疑/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['悬疑片', '悬疑'] },
  movie_crime: { include: /犯罪/, exclude: /动漫|动画|解说|伦理|综艺|体育|足球|篮球|短剧/, preferred: ['犯罪片', '犯罪'] },
  movie_costume: { include: /古装/, exclude: /仙侠|短剧|动漫|动画|综艺|伦理/, preferred: ['古装片', '古装'] },
  movie_short: { include: /短片/, exclude: /短剧/, preferred: ['短片'] },
  tv_cn: { include: /国产剧|大陆剧|内地剧/, exclude: /综艺|动漫|动画|解说|伦理|短剧/, preferred: ['国产剧', '大陆剧', '内地剧'] },
  tv_us: { include: /欧美剧/, exclude: /综艺|动漫|动画|解说|伦理/, preferred: ['欧美剧'] },
  tv_hk: { include: /香港剧|港澳剧|港剧/, exclude: /综艺|动漫|动画|解说|伦理/, preferred: ['香港剧', '港澳剧', '港剧'] },
  tv_kr: { include: /韩国剧|韩剧/, exclude: /综艺|动漫|动画|解说|伦理/, preferred: ['韩国剧', '韩剧'] },
  tv_jp: { include: /日本剧|日剧/, exclude: /综艺|动漫|动画|解说|伦理/, preferred: ['日本剧', '日剧'] },
  tv_tw: { include: /台湾剧/, exclude: /综艺|动漫|动画|解说|伦理/, preferred: ['台湾剧'] },
  tv_th: { include: /泰国剧|泰剧|马泰剧/, exclude: /综艺|动漫|动画|解说|伦理/, preferred: ['泰国剧', '泰剧', '马泰剧'] },
  tv_overseas: { include: /海外剧/, exclude: /综艺|动漫|动画|解说|伦理/, preferred: ['海外剧'] },
  tv_short: { include: /短剧/, exclude: /擦边/, preferred: ['短剧', '爽文短剧'] },
  variety_cn: { include: /大陆综艺/, exclude: /伦理/, preferred: ['大陆综艺'] },
  variety_hk_tw: { include: /港台综艺/, exclude: /伦理/, preferred: ['港台综艺'] },
  variety_jp_kr: { include: /日韩综艺/, exclude: /伦理/, preferred: ['日韩综艺'] },
  variety_west: { include: /欧美综艺/, exclude: /伦理/, preferred: ['欧美综艺'] },
  anime_cn: { include: /国产动漫|中国动漫/, exclude: /伦理|真人|解说/, preferred: ['国产动漫', '中国动漫'] },
  anime_jp_kr: { include: /日韩动漫|日本动漫/, exclude: /伦理|真人|解说/, preferred: ['日韩动漫', '日本动漫'] },
  anime_west: { include: /欧美动漫/, exclude: /伦理|真人|解说/, preferred: ['欧美动漫'] },
  anime_hk_tw: { include: /港台动漫/, exclude: /伦理|真人|解说/, preferred: ['港台动漫'] },
  anime_movie: { include: /动漫电影|动画电影/, exclude: /伦理|真人|解说/, preferred: ['动漫电影'] },
};

const CATEGORY_RULES: Record<string, CategoryRule> = {
  movie: {
    // 「电影」「电影片」以及动作片/喜剧片/科幻片等电影叶子分类
    include: /电影|片/,
    // 排除动漫、解说、伦理、纪录片，以及电视剧/短剧（注意不能只排除「剧」字，
    // 否则「喜剧片」「剧情片」也会被误杀——它们是电影分类）
    exclude: /动漫|动画|解说|伦理|纪录|记录|里番|电视剧|连续剧|短剧|剧集/,
    preferred: [
      '电影', '电影片',
      '动作片', '喜剧片', '爱情片', '科幻片', '剧情片', '战争片', '恐怖片', '惊悚片',
      '悬疑片', '犯罪片', '古装片', '历史片', '家庭片', '家庭篇', '灾难片', '西部片', '短片',
    ],
  },
  tv: {
    include: /剧/,
    // 「喜剧」「剧情」是电影题材（喜剧片/剧情片），不属于电视剧
    exclude: /喜剧|剧情|悲剧|动漫|动画|解说|伦理|里番|擦边/,
    preferred: [
      '电视剧', '连续剧', '电视连续剧',
      '国产剧', '大陆剧', '欧美剧', '香港剧', '韩国剧', '日本剧', '台湾剧', '海外剧', '泰国剧',
      '港剧', '日剧', '韩剧', '泰剧', '短剧',
    ],
  },
  variety: {
    include: /综艺|秀/,
    exclude: /伦理|里番/,
    preferred: [
      '综艺', '综艺片', '综艺节目',
      '大陆综艺', '港台综艺', '日韩综艺', '欧美综艺',
    ],
  },
  anime: {
    include: /动漫|动画/,
    exclude: /伦理|里番|真人|解说/,
    preferred: [
      '动漫', '动漫片', '动画', '动画片',
      '国产动漫', '中国动漫', '日韩动漫', '日本动漫', '欧美动漫', '港台动漫', '海外动漫', '动漫电影',
    ],
  },
  doc: {
    include: /纪录|记录/,
    exclude: /伦理/,
    preferred: ['纪录片', '记录片'],
  },
  // 追加 30 条细分分类规则（主分类规则保持原样，不改变既有行为）
  ...TVBOX_CATEGORY_RULES_EXTRA,
};

/** 分类浏览时每个采集站最多并发请求多少个叶子分类（兼顾覆盖度与耗时） */
export const MAX_CATEGORY_LEAVES = 3;

/** 采集站 class 列表缓存时长 */
const CLASS_CACHE_TTL_MS = 15 * 60 * 1000;

function matchTypeName(rule: CategoryRule, typeName: string): boolean {
  if (!typeName) return false;
  if (!rule.include.test(typeName)) return false;
  if (rule.exclude && rule.exclude.test(typeName)) return false;
  return true;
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
 * 从某个采集站的 class 列表中，解析出属于指定聚合分类的采集站类型 ID。
 *
 * 优先取 preferred 列表里出现过的分类（保证拿到有片且具代表性的叶子分类），
 * 不足时再按 class 原顺序补充其余命中项，最多取 `max` 个。
 * 该站没有匹配分类时返回空数组——调用方应跳过该站，绝不拿错误的 t 去查。
 */
export function resolveCategoryTypeIds(
  classes: SourceClass[],
  categoryId: string,
  max: number = MAX_CATEGORY_LEAVES
): string[] {
  const rule = CATEGORY_RULES[categoryId];
  if (!rule) return [];
  const matched = classes.filter((c) => matchTypeName(rule, c.typeName));
  if (matched.length === 0) return [];

  // 按分类名建索引，同名只保留第一个（各站一般不会有重名）
  const byName = new Map<string, SourceClass>();
  for (const c of matched) if (!byName.has(c.typeName)) byName.set(c.typeName, c);

  const picked: string[] = [];
  const used = new Set<string>();

  for (const name of rule.preferred) {
    const hit = byName.get(name);
    if (!hit || used.has(hit.typeId)) continue;
    used.add(hit.typeId);
    picked.push(hit.typeId);
    if (picked.length >= max) return picked;
  }

  // preferred 没能凑够：按 class 原顺序补其余命中项
  for (const c of matched) {
    if (used.has(c.typeId)) continue;
    used.add(c.typeId);
    picked.push(c.typeId);
    if (picked.length >= max) break;
  }
  return picked;
}

/**
 * 拉取（并缓存）某个采集站的 class 列表。
 * 用 `?ac=list`——实测所有采集站都支持，且无需额外参数即可拿到 class 数组。
 */
async function fetchSourceClasses(source: SourceConfig, timeoutMs: number): Promise<SourceClass[]> {
  const cacheKey = `tvbox:classes:${source.url}`;
  const cached = getCache<SourceClass[]>(cacheKey);
  if (cached) return cached;

  const verdict = await checkUpstreamAllowed(source.url);
  if (!verdict.ok) throw new Error(verdict.reason);
  const query = new URLSearchParams({ ac: 'list' }).toString();
  const res = await fetchUpstream(`${source.url}?${query}`, {
    timeoutMs,
    headers: cmsRequestHeaders(),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const classes = parseSourceClasses(await res.json());
  // 只有拿到有效 class 才缓存，空结果下不缓存以便下次重试
  if (classes.length > 0) setCache(cacheKey, classes, CLASS_CACHE_TTL_MS);
  return classes;
}

/** 影片 id 的编码：一条影片可能对应多个采集站，用 ~ 连接，站内用最后一个 - 分隔 */
export function encodeAggregatedId(refs: Array<{ sourceKey: string; vodId: string }>): string {
  return refs.map((r) => `${r.sourceKey}-${r.vodId}`).join('~');
}

export function decodeAggregatedId(id: string): Array<{ sourceKey: string; vodId: string }> {
  return id
    .split('~')
    .map((part) => {
      const at = part.lastIndexOf('-');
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
  timeoutMs: number
): Promise<SourcePage> {
  const verdict = await checkUpstreamAllowed(source.url);
  if (!verdict.ok) throw new Error(verdict.reason);
  const query = new URLSearchParams({ ac: 'videolist', ...params }).toString();
  const res = await fetchUpstream(`${source.url}?${query}`, {
    timeoutMs,
    headers: cmsRequestHeaders(),
  });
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
 * - 有 `wd`：原样转发搜索（各站搜索路径不变，行为与修复前一致）；
 * - 有 `categoryId`：先按分类名解析出每个站自己的数字 t（可能多个叶子分类），
 *   再请求 `?ac=videolist&t=<该站 type_id>&pg=<page>`，结果不再做本地关键词过滤
 *   （采集站已按分类返回，本地再过滤会把正确结果删掉）。找不到匹配分类的站直接跳过；
 * - 都没有：最近更新（各站最新列表）。
 */
export async function aggregateList(
  sources: SourceConfig[],
  options: { wd?: string; page?: number; categoryId?: string; timeoutMs?: number }
): Promise<{ items: AggregatedItem[]; page: number; pageCount: number }> {
  const page = Math.max(1, options.page || 1);
  const timeoutMs = options.timeoutMs ?? 9000;
  // 未知分类 ID 视为「最新」，避免把非法 t 透传给采集站
  const categoryId =
    options.categoryId && CATEGORY_RULES[options.categoryId] ? options.categoryId : undefined;

  const tasks: PageTask[] = [];

  if (categoryId && !options.wd) {
    // 分类浏览：按站解析该站自己的数字 t（并发解析，class 列表有缓存）
    const resolved = await Promise.allSettled(
      sources.map(async (source) => {
        const classes = await fetchSourceClasses(source, timeoutMs);
        return { source, typeIds: resolveCategoryTypeIds(classes, categoryId) };
      })
    );
    for (const result of resolved) {
      if (result.status !== 'fulfilled') continue;
      for (const typeId of result.value.typeIds) {
        tasks.push({ source: result.value.source, params: { t: typeId, pg: String(page) } });
      }
    }
  } else {
    // 最新 / 搜索：所有站共用同一组参数
    const params: Record<string, string> = { pg: String(page) };
    if (options.wd) params.wd = options.wd;
    for (const source of sources) tasks.push({ source, params });
  }

  if (tasks.length === 0) {
    return { items: [], page, pageCount: 1 };
  }

  const settled = await Promise.allSettled(
    tasks.map((task) => fetchSourcePage(task.source, task.params, timeoutMs))
  );

  const merged = new Map<string, AggregatedItem>();
  let pageCount = 1;
  for (const result of settled) {
    if (result.status !== 'fulfilled') continue;
    pageCount = Math.max(pageCount, result.value.pageCount);
    for (const item of result.value.items) {
      if (!item.name) continue;
      const key = groupKey(item.name, item.year);
      const next: AggregatedItem = {
        title: item.name,
        pic: item.pic,
        remarks: item.remarks,
        year: item.year,
        area: item.area,
        typeName: item.typeName,
        refs: [{ sourceKey: item.sourceKey, vodId: item.vodId }],
      };
      const existing = merged.get(key);
      if (existing) mergeInto(existing, next);
      else merged.set(key, next);
    }
  }

  return { items: [...merged.values()], page, pageCount: Math.max(1, pageCount) };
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
      const verdict = await checkUpstreamAllowed(source.url);
      if (!verdict.ok) throw new Error(verdict.reason);
      const query = new URLSearchParams({ ac: 'videolist', ids: ref.vodId }).toString();
      const res = await fetchUpstream(`${source.url}?${query}`, {
        timeoutMs,
        headers: cmsRequestHeaders(),
      });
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
