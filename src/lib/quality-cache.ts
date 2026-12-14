import { getCache, setCache } from './fetch-utils';
import type { SourceConfig } from './types';

/**
 * 服务端画质缓存（`/api/quality` 与多源择优 `/api/detail/rank` 共用同一份）。
 *
 * 为什么必须共用：画质探测要真实拉一次 m3u8（单连接限速 200~250KB/s 的采集站上很贵），
 * 换源面板探一次、择优排序再探一次等于把源站请求量翻倍。两处必须命中同一个 key，
 * 且 TTL 口径一致，否则「面板里显示 1080P，排序却当成未知」这种自相矛盾迟早出现。
 *
 * key 形如 `quality:<源地址>|<detail>|<影片 id>`：画质按「源 + 影片」记录，
 * 同一源的不同剧画质不同，不能按源整体缓存。
 */

/** 探测成功（含「测不出」）的缓存时长：源站短期内不会给同一部剧换片源 */
export const QUALITY_CACHE_OK_TTL_MS = 30 * 60 * 1000;

/** 失败结果短缓存：失败多为瞬时（超时/限流/防盗链偶发），不能像成功那样存 30 分钟 */
export const QUALITY_CACHE_FAIL_TTL_MS = 2 * 60 * 1000;

export interface QualityCacheValue {
  /** 视频高度（像素）；缺失表示「探测过但源站没给画质信息」，不是失败 */
  height?: number;
  /** 探测失败原因（HTTP 403 / 请求超时…）；有值即失败 */
  error?: string;
  /**
   * 首字节耗时（毫秒）。只有择优排序关心它（同清晰度按速度排），
   * 换源面板只读 height/error，多存一个字段对它无影响。
   */
  ttfbMs?: number;
}

/** 缓存键：与 /api/quality 完全一致（源地址去掉末尾斜杠 + detail + 影片 id） */
export function qualityCacheKey(source: Pick<SourceConfig, 'url' | 'detail'>, id: string): string {
  return `quality:${source.url.replace(/\/+$/, '')}|${source.detail ?? ''}|${id}`;
}

export function readQualityCache(key: string): QualityCacheValue | undefined {
  return getCache<QualityCacheValue>(key);
}

/**
 * 写入缓存。成功与失败用不同 TTL；
 * 若旧条目带有首字节耗时（择优排序写入）而本次没有，保留旧值——
 * 面板探测覆盖缓存时不该把速度信息抹掉，否则同清晰度的源会退化成「未探测」。
 */
export function writeQualityCache(key: string, value: QualityCacheValue): void {
  const ttl = value.error ? QUALITY_CACHE_FAIL_TTL_MS : QUALITY_CACHE_OK_TTL_MS;
  if (value.ttfbMs === undefined) {
    const prev = getCache<QualityCacheValue>(key);
    if (prev?.ttfbMs !== undefined) {
      setCache(key, { ...value, ttfbMs: prev.ttfbMs }, ttl);
      return;
    }
  }
  setCache(key, value, ttl);
}
