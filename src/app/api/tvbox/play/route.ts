import { NextResponse } from 'next/server';
import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import { rewriteM3u8 } from '@/lib/m3u8';
import { checkUpstreamAllowed } from '@/lib/ssrf';
import { warmFromPlaylist } from '@/lib/segment-warmer';
import { tvboxGuard, tvboxTokenQuery } from '@/lib/tvbox-auth';

export const runtime = 'nodejs';

/**
 * TVBox 的播放列表中转。
 *
 * 聚合接口下发的播放地址不是采集站的 m3u8，而是本路由。原因有两个：
 * 1. TVBox 直接连采集站时，服务端缓存完全用不上；
 * 2. 采集站的播放列表常带防盗链/相对路径，TVBox 处理不一。
 * 这里取回原始列表后，把分片地址改写成 /api/proxy，于是分片走本站、命中服务端缓存。
 */
export async function GET(req: Request) {
  const guarded = tvboxGuard(req);
  if (guarded) return guarded;

  const url = new URL(req.url);
  const target = url.searchParams.get('u') || '';
  if (!/^https?:\/\//.test(target)) {
    return new NextResponse('#EXTM3U\n', { status: 400, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
  }

  const verdict = await checkUpstreamAllowed(target);
  if (!verdict.ok) {
    return new NextResponse('#EXTM3U\n', { status: 403, headers: { 'Content-Type': 'application/vnd.apple.mpegurl' } });
  }

  let text: string;
  let finalUrl = target;
  try {
    const result = await fetchWithSafeRedirects(target, {
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
        Accept: '*/*',
      },
      // 这里只取播放列表文本（通常几十 KB，几千片的超长列表也就几百 KB），
      // 整链 15s 死线可以接受：不存在「切断慢速大文件」的问题（那正是 /api/proxy
      // 通用透传要改看门狗的原因）。为它加逐块看门狗属于过度设计。
      signal: AbortSignal.timeout(15000),
    });
    if (!result.res.ok) throw new Error(`HTTP ${result.res.status}`);
    text = await result.res.text();
    finalUrl = result.finalUrl;
  } catch (err) {
    return new NextResponse('#EXTM3U\n', {
      status: 502,
      headers: { 'Content-Type': 'application/vnd.apple.mpegurl', 'X-Error': String(err instanceof Error ? err.message : err) },
    });
  }

  // 电视端一开始播放，服务端就按 6 路并发预取后面的分片
  warmFromPlaylist(text, finalUrl);

  // 分片地址改写成本站代理（带口令时一并带上），让分片命中服务端缓存
  const token = tvboxTokenQuery();
  const prefix = token ? `/api/proxy?t=${token.slice(3)}&url=` : '/api/proxy?url=';
  const rewritten = rewriteM3u8(text, finalUrl, 0, prefix);

  return new NextResponse(rewritten, {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    },
  });
}