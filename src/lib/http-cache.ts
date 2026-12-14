import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';

/**
 * 列表接口的 HTTP 缓存响应头工具（浏览器端缓存 + 条件请求）。
 *
 * 服务端缓存（`aggregate-cache.ts`）解决「同一进程内不重复打上游」；
 * 这里解决「同一浏览器/客户端不重复打本站」：
 * - `Cache-Control: public, max-age=<ttl>, stale-while-revalidate=<2*ttl>`：
 *   浏览器在 TTL 内直接用本地副本，过期后先给旧内容再后台刷（体验优先）。
 * - `ETag` + `If-None-Match` → 304：缓存过期后浏览器带着 ETag 回来问，
 *   内容没变就只回 304（无 body），省一次完整传输。
 *
 * `public` 是安全的：分类内容是公开数据，与用户身份无关。
 * ⚠️ 任何带用户身份的响应都**不能**套用这里的 public 头。
 */

export interface CacheHeaderInput {
  /** 生效的 TTL（秒）；<= 0 表示不缓存 */
  ttlSeconds: number;
  /** 本次是否命中服务端缓存 */
  status: 'HIT' | 'MISS';
  /** 命中时的缓存年龄（秒） */
  ageSeconds?: number;
}

/** 生成 `Cache-Control` 值：TTL <= 0 时退化为 `no-store` */
export function buildCacheControl(ttlSeconds: number): string {
  if (!(ttlSeconds > 0)) return 'no-store';
  const ttl = Math.trunc(ttlSeconds);
  return `public, max-age=${ttl}, stale-while-revalidate=${ttl * 2}`;
}

/** 对响应 body 取内容指纹作为强 ETag（SHA1 前 16 位，带引号） */
export function computeEtag(body: string): string {
  return `"${createHash('sha1').update(body).digest('hex').slice(0, 16)}"`;
}

/** 去掉弱校验前缀 `W/` 与包裹引号，只比较内容 */
function normalizeTag(tag: string): string {
  return tag
    .trim()
    .replace(/^W\//i, '')
    .replace(/^"(.*)"$/, '$1');
}

/**
 * 判断 `If-None-Match` 是否匹配当前 ETag。
 * 支持逗号分隔多值、`W/` 弱校验前缀与通配 `*`。
 */
export function etagMatches(ifNoneMatch: string | null | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const target = normalizeTag(etag);
  for (const part of ifNoneMatch.split(',')) {
    const raw = part.trim();
    if (!raw) continue;
    if (raw === '*') return true;
    if (normalizeTag(raw) === target) return true;
  }
  return false;
}

/** 组装缓存相关响应头（`X-Cache` 便于线上验证命中情况） */
export function buildCacheHeaders(input: CacheHeaderInput): Record<string, string> {
  const headers: Record<string, string> = {
    'Cache-Control': buildCacheControl(input.ttlSeconds),
    'X-Cache': input.status,
  };
  if (input.status === 'HIT') {
    headers['X-Cache-Age'] = String(Math.max(0, Math.round(input.ageSeconds ?? 0)));
  }
  return headers;
}

/**
 * 返回带缓存头的 JSON 响应；`If-None-Match` 命中则返回 304（无 body）。
 *
 * body 只序列化一次——ETag 必须与实际发出的字节一致，重新序列化有漂移风险。
 */
export function jsonResponseWithCache(
  req: Request,
  payload: unknown,
  input: CacheHeaderInput
): NextResponse {
  const body = JSON.stringify(payload);
  const headers = buildCacheHeaders(input);

  if (input.ttlSeconds > 0) {
    const etag = computeEtag(body);
    headers.ETag = etag;
    if (etagMatches(req.headers.get('if-none-match'), etag)) {
      return new NextResponse(null, { status: 304, headers });
    }
  }

  return new NextResponse(body, {
    status: 200,
    headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
  });
}
