import { createHash } from 'node:crypto';
import { aggregateList } from './aggregate';
import type { AggregatedItem } from './aggregate';
import { isGroupId, isLeafId } from './categories';
import type { SourceConfig } from './types';

/**
 * 「分类内容」缓存层：包在 `aggregateList` 外面，供发现页与 TVBox 共用。
 *
 * 为什么需要它：`aggregateList` 每次都要 7 个采集站 × 每站 3 个叶子 = 21 个并发
 * 上游请求，耗时等于「最慢的那个站」（实测 1.6~2.7s）。内容层此前完全没有缓存，
 * 重复请求毫无提速。发现页与 TVBox 走的是同一条链路（同参数 = 同内容），
 * 所以在链路外层放一份服务端缓存，两边自然共享，第二次请求直接 <50ms。
 *
 * 设计要点：
 * 1. **key 可复现**：按业务参数逐字段拼接，绝不用 `JSON.stringify(options)`
 *    （字段顺序不稳定 → key 抖动 → 缓存永不命中）。
 * 2. **源变更自动失效**：key 里带 `srcsHash`（源集合指纹），加/删/改源后 key 变化，
 *    不会命中旧源产出的内容，无需手动清缓存。
 * 3. **singleflight**：同 key 并发只打一次上游，其余复用同一个 Promise。
 * 4. **失败不写缓存**：避免把一次超时错误钉死一整个 TTL。
 * 5. **TTL 短**（默认 90 秒，最长 1 小时）：内容不会长时间不更新。
 */

/** 列表接口的入参（与 `aggregateList` 的 options 结构一致） */
export interface AggregateListOptions {
  /** 搜索词（缺省 = 非搜索） */
  wd?: string;
  /** 页码（clamp 到 >= 1） */
  page?: number;
  /** 一级/二级分类 id（未知 id 视为「最新」） */
  categoryId?: string;
  /** 最近 N 小时（0 / 缺省 = 不限） */
  h?: number;
  /** 目录型分类的年份档（'all' / 'y2025' / '2025' / 'yolder'） */
  year?: string;
  /** 上游单请求超时（不参与缓存 key） */
  timeoutMs?: number;
}

/** 聚合结果（与 `aggregateList` 的返回值一致） */
export interface AggregateListResult {
  items: AggregatedItem[];
  page: number;
  pageCount: number;
}

/** 缓存命中状态，会以 `X-Cache` 响应头暴露出去，便于线上验证 */
export type AggregateCacheStatus = 'HIT' | 'MISS';

/** 一次请求的缓存元信息 */
export interface AggregateCacheMeta {
  status: AggregateCacheStatus;
  /** 命中时的缓存年龄（秒）；未命中为 0 */
  ageSeconds: number;
  /** 本次请求生效的 TTL（秒）；0 = 缓存被关闭 */
  ttlSeconds: number;
  /** 本次请求的缓存 key（调试用，不进响应头） */
  key: string;
}

/** 带缓存元信息的聚合结果 */
export interface AggregateListCachedResult extends AggregateListResult {
  cache: AggregateCacheMeta;
}

/** 缓存默认 TTL（秒） */
export const DEFAULT_CACHE_TTL_SECONDS = 90;

/** 缓存 TTL 上限（秒）：1 小时，防止配错把内容钉死一整天 */
export const MAX_CACHE_TTL_SECONDS = 3600;

/** 缓存条目上限（超出按 FIFO 淘汰），防止搜索长尾把内存撑爆 */
export const MAX_CACHE_ENTRIES = 200;

/** in-flight 表上限：超限的请求直接回源，不进表 */
export const MAX_IN_FLIGHT = 100;

interface CacheEntry {
  value: AggregateListResult;
  /** 过期时刻（ms 时间戳） */
  expiresAt: number;
  /** 写入时刻（ms 时间戳），用于算 `X-Cache-Age` */
  storedAt: number;
}

/** 内容缓存：key → 条目 */
const store = new Map<string, CacheEntry>();

/** 在途请求表：同 key 并发只打一次上游 */
const inFlight = new Map<string, Promise<AggregateListResult>>();

/**
 * 读取缓存 TTL（秒）。
 *
 * 环境变量 `DISCOVER_CACHE_TTL`：缺省 90，`0`（或负数）表示关闭缓存，
 * 上限 clamp 到 3600。非法值回落默认值——配错了也不该让接口瘫掉。
 * 每次调用现读，方便测试与运行时改配置。
 */
export function resolveListCacheTtlSeconds(): number {
  const raw = (process.env.DISCOVER_CACHE_TTL ?? '').trim();
  if (!raw) return DEFAULT_CACHE_TTL_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_CACHE_TTL_SECONDS;
  if (parsed <= 0) return 0;
  return Math.min(MAX_CACHE_TTL_SECONDS, parsed);
}

/** 归一化入参：key 生成与回源必须用同一套归一化，否则 key 与实际内容会对不上 */
function normalizeOptions(options: AggregateListOptions): {
  page: number;
  wd: string;
  categoryId: string;
  hours: number;
  year: string;
} {
  const page = Math.max(1, Math.trunc(options.page ?? 1) || 1);
  const wd = options.wd?.trim() || '';
  const rawCategory = options.categoryId?.trim() || '';
  // 未知分类 id 在 aggregateList 里等价于「最新」，key 也必须折叠成同一个值，
  // 否则 ?cat=垃圾值 会造出一堆内容完全相同却互不复用的缓存条目。
  const categoryId =
    rawCategory && (isGroupId(rawCategory) || isLeafId(rawCategory)) ? rawCategory : '';
  const h = options.h;
  const hours = typeof h === 'number' && Number.isFinite(h) && h > 0 ? Math.trunc(h) : 0;
  const year = options.year?.trim() || '';
  return { page, wd, categoryId, hours, year };
}

/**
 * 源集合指纹：`sources.map(s => s.key + ':' + s.url).join('|')` 的 SHA1 前 12 位。
 *
 * 为什么不用源数量或版本号：源可以被改名、换地址、增删，指纹覆盖 key + url
 * 之后任何一种变更都会让 key 变化 → 旧内容自然失效，不需要手动清缓存。
 * 顺序敏感是正确的：顺序变了（例如默认源与自定义源调换）也视为不同的源集合。
 */
export function hashSources(sources: SourceConfig[]): string {
  const fingerprint = sources.map((source) => `${source.key}:${source.url}`).join('|');
  return createHash('sha1').update(fingerprint).digest('hex').slice(0, 12);
}

/**
 * 生成列表缓存 key。
 *
 * 形如 `list:v1:<wd|->:<categoryId|latest>:<page>:<h>:<year|->:<srcsHash>`：
 * - `wd` 缺省用 `-`，`categoryId` 缺省用 `latest`（不能直接用空串，避免歧义）；
 * - `year` 只对目录型分类有意义，非目录型忽略，但仍进 key（保持 key 唯一性）；
 * - `v1` 是格式版本号：将来改 key 语义时升版本即可让旧缓存整体作废。
 */
export function buildAggregateListCacheKey(
  sources: SourceConfig[],
  options: AggregateListOptions = {}
): string {
  const { page, wd, categoryId, hours, year } = normalizeOptions(options);
  return [
    'list',
    'v1',
    wd || '-',
    categoryId || 'latest',
    String(page),
    String(hours),
    year || '-',
    hashSources(sources),
  ].join(':');
}

/** 读缓存：TTL 内返回条目，过期即删除并视为未命中 */
function readCache(
  key: string,
  now: number
): { value: AggregateListResult; ageSeconds: number } | undefined {
  const entry = store.get(key);
  if (!entry) return undefined;
  if (now >= entry.expiresAt) {
    store.delete(key);
    return undefined;
  }
  return { value: entry.value, ageSeconds: Math.max(0, Math.round((now - entry.storedAt) / 1000)) };
}

/** 腾出空间：先清过期条目，仍超限就按插入顺序淘汰最旧的（Map 保序，等价 FIFO） */
function evict(now: number): void {
  for (const [key, entry] of store) {
    if (now >= entry.expiresAt) store.delete(key);
  }
  while (store.size >= MAX_CACHE_ENTRIES) {
    const oldest = store.keys().next();
    if (oldest.done) break;
    store.delete(oldest.value);
  }
}

/** 写缓存：只有成功结果才写，ttlMs <= 0 时整体关闭 */
function writeCache(key: string, value: AggregateListResult, ttlMs: number, now: number): void {
  if (ttlMs <= 0) return;
  if (store.size >= MAX_CACHE_ENTRIES) evict(now);
  store.set(key, { value, expiresAt: now + ttlMs, storedAt: now });
}

/** 清空缓存与在途表（测试用） */
export function resetAggregateListCacheForTest(): void {
  store.clear();
  inFlight.clear();
}

/** 当前缓存规模（测试与排障用） */
export function getAggregateListCacheStats(): { entries: number; inFlight: number } {
  return { entries: store.size, inFlight: inFlight.size };
}

/**
 * 带缓存的聚合列表。
 *
 * 发现页（`/api/discover/list`）与 TVBox（`/api/tvbox/cms?ac=list`）都调这个函数，
 * 参数对齐后自然命中同一份缓存——这就是「浏览器和电视看到同一份内容」的实现方式。
 *
 * 命中：TTL 内直接返回，`X-Cache: HIT`，完全不碰上游。
 * 未命中：回源 `aggregateList` → 成功才写缓存 → `X-Cache: MISS`。
 * 过期：视为未命中重新回源（服务端**不做** stale-while-revalidate 后台刷新，
 *       保持实现简单；浏览器端的 stale-while-revalidate 由 HTTP 头控制）。
 *
 * @param sources 参与聚合的源（子集也行：子集有自己的 srcsHash，天然分桶）
 * @param options 业务参数（参与 key）
 * @param callOptions.noCache 为 true 时跳过读缓存但仍回写（`?nocache=1` 用）
 */
export async function aggregateListCached(
  sources: SourceConfig[],
  options: AggregateListOptions = {},
  callOptions: { noCache?: boolean } = {}
): Promise<AggregateListCachedResult> {
  const key = buildAggregateListCacheKey(sources, options);
  const ttlSeconds = resolveListCacheTtlSeconds();
  const ttlMs = ttlSeconds * 1000;
  const noCache = callOptions.noCache === true;

  // 缓存关闭（DISCOVER_CACHE_TTL=0）：直接回源，不读不写也不进 in-flight 表
  if (ttlMs <= 0) {
    const value = await aggregateList(sources, options);
    return { ...value, cache: { status: 'MISS', ageSeconds: 0, ttlSeconds: 0, key } };
  }

  if (!noCache) {
    const hit = readCache(key, Date.now());
    if (hit) {
      return {
        ...hit.value,
        cache: { status: 'HIT', ageSeconds: hit.ageSeconds, ttlSeconds, key },
      };
    }
  }

  // —— singleflight：同 key 并发只打一次上游 ——
  let task = inFlight.get(key);
  if (!task) {
    if (inFlight.size >= MAX_IN_FLIGHT) {
      // 在途请求过多（异常流量/上游极慢）：本次直接回源，不挤进表里加剧拥塞
      const value = await aggregateList(sources, options);
      writeCache(key, value, ttlMs, Date.now());
      return { ...value, cache: { status: 'MISS', ageSeconds: 0, ttlSeconds, key } };
    }
    task = (async () => {
      // 只有 resolve 才走到 writeCache：抛错时不会留下「错误内容缓存」
      const value = await aggregateList(sources, options);
      writeCache(key, value, ttlMs, Date.now());
      return value;
    })();
    inFlight.set(key, task);
    // 成功/失败都要清理在途表，否则一次超时会让该 key 永久卡在「在途」
    const settled = task;
    settled.then(
      () => {
        if (inFlight.get(key) === settled) inFlight.delete(key);
      },
      () => {
        if (inFlight.get(key) === settled) inFlight.delete(key);
      }
    );
  }

  const value = await task;
  return { ...value, cache: { status: 'MISS', ageSeconds: 0, ttlSeconds, key } };
}
