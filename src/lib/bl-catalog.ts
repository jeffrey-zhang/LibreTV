import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * 目录型分类数据加载器（当前用于「耽美」）。
 *
 * 采集站没有「耽美」这个 class：数据来自 `public/bl-catalog.json`，由
 * `tools/refresh-bl.py` 用 38 个人工标题跨源精确搜索生成，条目自带 srcKey/vodId，
 * 因此可以直接编码成聚合 id 播放。
 *
 * 读取用 `process.cwd() + /public`（与 Next 运行目录一致，standalone 已 COPY public）。
 * 失败一律降级为空数组并告警——目录缺失只应让耽美空白，不能让整个接口 500。
 */

/** 目录条目（字段来自 tools/refresh-bl.py 的输出） */
export interface CatalogRow {
  /** 该源站内的影片 id */
  vodId: string;
  name: string;
  pic?: string;
  remarks?: string;
  year?: string;
  score?: string;
  /** 上游 vod_time，用于倒序 */
  time?: string;
  /** 采集站分类名（跨类型：电影解说 / 动漫电影 / 现代都市 / 短剧 / 台湾剧…） */
  type?: string;
  /** 命中的源 key（env_0 / web_xxx），与 SourceConfig.key 一致 */
  srcKey: string;
  srcName?: string;
  srcUrl?: string;
  /** 命中的搜索标题（人工维护），便于回溯 */
  match?: string;
}

/** 缓存时长：5 分钟（目录由脚本重新生成，不需要秒级新鲜度） */
const CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

let cache: { file: string; expiresAt: number; rows: CatalogRow[] } | null = null;

/** 目录文件绝对路径 */
export function catalogFilePath(file: string): string {
  return path.join(process.cwd(), 'public', file);
}

/** 校验一条目录条目；缺 vodId / name / srcKey 的条目无法播放，直接丢弃 */
function normalizeRow(raw: unknown): CatalogRow | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const vodId = String(item.vodId ?? '').trim();
  const name = String(item.name ?? '').trim();
  const srcKey = String(item.srcKey ?? '').trim();
  if (!vodId || !name || !srcKey) return null;
  const str = (value: unknown): string | undefined => {
    const text = typeof value === 'string' ? value.trim() : '';
    return text || undefined;
  };
  return {
    vodId,
    name,
    srcKey,
    pic: str(item.pic),
    remarks: str(item.remarks),
    year: str(item.year),
    score: str(item.score),
    time: str(item.time),
    type: str(item.type),
    srcName: str(item.srcName),
    srcUrl: str(item.srcUrl),
    match: str(item.match),
  };
}

/**
 * 读取目录（带 5 分钟缓存）。
 * 文件缺失 / JSON 坏 / 结构不对 → 告警 + 空数组，绝不抛错。
 */
export async function loadCatalog(file: string): Promise<CatalogRow[]> {
  if (cache && cache.file === file && Date.now() < cache.expiresAt) return cache.rows;

  const target = catalogFilePath(file);
  try {
    const raw = await fs.readFile(target, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('目录不是 JSON 数组');
    const rows = parsed.map(normalizeRow).filter((row): row is CatalogRow => row !== null);
    cache = { file, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, rows };
    return rows;
  } catch (err) {
    console.warn(
      `[LibreTV] 目录型分类 ${file} 加载失败，按空目录处理：`,
      err instanceof Error ? err.message : err
    );
    // 缓存空结果，避免每次请求都去撞一次不存在的文件
    cache = { file, expiresAt: Date.now() + CATALOG_CACHE_TTL_MS, rows: [] };
    return [];
  }
}

/** 年份档解析：'all'/空 → 不限；'y2025' 或 '2025' → 该年；'yolder' → 2022 及更早 */
function yearMatcher(year?: string): ((value: string | undefined) => boolean) | null {
  const key = String(year ?? '').trim().toLowerCase();
  if (!key || key === 'all') return null;
  if (key === 'yolder') {
    return (value) => {
      const parsed = Number.parseInt(String(value ?? ''), 10);
      return Number.isFinite(parsed) && parsed <= 2022;
    };
  }
  const digits = /^y?(\d{4})$/.exec(key);
  if (!digits) return null;
  const target = Number.parseInt(digits[1], 10);
  return (value) => Number.parseInt(String(value ?? ''), 10) === target;
}

/** 按 time 倒序（缺 time 的排最后）；同值保持原顺序（Array.sort 稳定） */
function sortByTimeDesc<T extends { time?: string }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => String(b.time || '').localeCompare(String(a.time || '')));
}

export interface CatalogPage {
  items: CatalogRow[];
  page: number;
  pageCount: number;
  total: number;
}

/** 年份筛选 + time 倒序 + 分页（默认每页 60，与 TVBox 的 PAGE_SIZE 对齐） */
export function filterAndPage(
  rows: CatalogRow[],
  query: { year?: string; page?: number; pageSize?: number } = {}
): CatalogPage {
  const page = Math.max(1, Math.trunc(query.page ?? 1) || 1);
  const pageSize = Math.max(1, Math.trunc(query.pageSize ?? 60) || 60);
  const matchYear = yearMatcher(query.year);
  const filtered = matchYear ? rows.filter((row) => matchYear(row.year)) : [...rows];
  const sorted = sortByTimeDesc(filtered);
  const total = sorted.length;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const start = (page - 1) * pageSize;
  return { items: sorted.slice(start, start + pageSize), page, pageCount, total };
}

/** 清空缓存（单测用） */
export function resetCatalogCacheForTest(): void {
  cache = null;
}
