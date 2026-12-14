import { NextResponse } from 'next/server';
import { guardWrite, jsonError } from '@/lib/api-guard';
import { isValidProxyUrl } from '@/lib/ssrf';
import { SourceStoreError, addSource, getSources, removeSource } from '@/lib/source-store';

export const runtime = 'nodejs';

/**
 * 源管理接口（服务端唯一一份源配置）。
 *
 *   GET    /api/sources            读（无守卫，与 /api/proxy、/api/categories 一致）
 *   POST   /api/sources            增（guardWrite）body {name, url, detail?, isAdult?}
 *   DELETE /api/sources?key=<key>  删（guardWrite）
 *
 * 读接口不加守卫的理由：发现页需要它渲染片源行，配置了 PASSWORD 时页面也应可用；
 * 响应里没有用户数据。写接口走 guardWrite（DISABLE_AUTH=1 或未配密码时放行）。
 */

/** 把存储层异常映射成 HTTP 响应；未知异常统一 500 并带可读原因 */
function errorResponse(err: unknown): NextResponse {
  if (err instanceof SourceStoreError) {
    return jsonError(err.message, err.status);
  }
  const reason = err instanceof Error ? err.message : String(err);
  return jsonError(`源配置写入失败：${reason}`, 500);
}

/** 当前生效的源配置（含 origin / writable / limit） */
export async function GET(): Promise<NextResponse> {
  const view = await getSources();
  // 源集合会随浏览器增删立即变化，不能被任何一层缓存住
  return NextResponse.json(view, { headers: { 'Cache-Control': 'no-store' } });
}

/** 新增一个源 */
export async function POST(req: Request): Promise<NextResponse> {
  const guarded = guardWrite(req);
  if (guarded) return guarded;

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return jsonError('请求体不是合法 JSON', 400);
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return jsonError('请求体格式错误', 400);
  }

  const { name, url, detail, isAdult } = body as Record<string, unknown>;
  try {
    const source = await addSource({ name, url, detail, isAdult });
    // 内网采集站只警告不阻断：部署者可能确实有 LAN 自建 CMS（取数需 SOURCES_ALLOW_PRIVATE=1）
    const warnings: string[] = [];
    if (!isValidProxyUrl(source.url)) {
      warnings.push('该地址为内网地址，需要 SOURCES_ALLOW_PRIVATE=1 才能取数');
    }
    return NextResponse.json({ source, warnings }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}

/** 删除一个源 */
export async function DELETE(req: Request): Promise<NextResponse> {
  const guarded = guardWrite(req);
  if (guarded) return guarded;

  const key = (new URL(req.url).searchParams.get('key') || '').trim();
  if (!key) return jsonError('缺少 key 参数', 400);

  try {
    const removed = await removeSource(key);
    if (!removed) return jsonError('源不存在', 404);
    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err);
  }
}
