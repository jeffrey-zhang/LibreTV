import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { getPassword, isAuthDisabled } from './auth';

/**
 * 列表接口的 HTTP 缓存响应头工具（浏览器端缓存 + 条件请求）。
 *
 * 服务端缓存（`aggregate-cache.ts`）解决「同一进程内不重复打上游」；
 * 这里解决「同一浏览器/客户端不重复打本站」：
 * - `Cache-Control: <visibility>, max-age=<ttl>, stale-while-revalidate=<2*ttl>`：
 *   浏览器在 TTL 内直接用本地副本，过期后先给旧内容再后台刷（体验优先）。
 * - `ETag` + `If-None-Match` → 304：缓存过期后浏览器带着 ETag 回来问，
 *   内容没变就只回 304（无 body），省一次完整传输。
 *
 * `visibility` 由接口决定，不是一刀切 public：
 * - 公开只读数据（发现页 `/api/discover/list`）→ `public`，CDN/反代也能缓存；
 * - 口令保护的接口（`/api/tvbox/cms`，`t=<口令>`）→ `private`，共享缓存不得跨客户端
 *   复用，并声明 `Vary: Cookie`（守卫也接受会话 cookie）。
 * ⚠️ 任何带用户身份的响应都**不能**套用 public。
 */

/** 缓存可见性：public = 共享缓存可存；private = 只允许浏览器私有缓存 */
export type CacheVisibility = 'public' | 'private';

export interface CacheHeaderInput {
  /** 生效的 TTL（秒）；<= 0 表示不缓存 */
  ttlSeconds: number;
  /** 本次是否命中服务端缓存 */
  status: 'HIT' | 'MISS';
  /** 命中时的缓存年龄（秒） */
  ageSeconds?: number;
  /** 默认 public；口令保护的接口传 private */
  visibility?: CacheVisibility;
  /** 自定义 Vary；private 且未指定时默认 `Cookie` */
  vary?: string;
}

/**
 * 判断当前部署下「分类内容」能否对共享缓存标 public。
 *
 * 配了 `PASSWORD` 且没关鉴权（`DISABLE_AUTH=1`）时，接口是靠口令/会话放行的，
 * 响应不该被 CDN、反向代理跨客户端复用 → private。免密部署（本机形态）保持 public，
 * 让边缘缓存也能省掉回源。
 */
export function resolveCacheVisibility(): CacheVisibility {
  const passwordProtected = !isAuthDisabled() && getPassword().length > 0;
  return passwordProtected ? 'private' : 'public';
}

/** 生成 `Cache-Control` 值：TTL <= 0 时退化为 `no-store` */
export function buildCacheControl(
  ttlSeconds: number,
  visibility: CacheVisibility = 'public'
): string {
  if (!(ttlSeconds > 0)) return 'no-store';
  const ttl = Math.trunc(ttlSeconds);
  return `${visibility}, max-age=${ttl}, stale-while-revalidate=${ttl * 2}`;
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
  const visibility = input.visibility ?? 'public';
  const headers: Record<string, string> = {
    'Cache-Control': buildCacheControl(input.ttlSeconds, visibility),
    'X-Cache': input.status,
  };
  if (input.status === 'HIT') {
    headers['X-Cache-Age'] = String(Math.max(0, Math.round(input.ageSeconds ?? 0)));
  }
  // private 的响应随凭据变化（口令参数 / 会话 cookie），必须声明 Vary：
  // 否则中间缓存仍可能把 A 的响应发给 B（private 只是「别存」，Vary 才是「按什么区分」）
  const vary = input.vary ?? (visibility === 'private' ? 'Cookie' : undefined);
  if (vary) headers.Vary = vary;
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
