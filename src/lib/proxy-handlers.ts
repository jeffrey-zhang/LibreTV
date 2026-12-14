import { createHash, timingSafeEqual } from 'node:crypto';
import { NextResponse } from 'next/server';
import { guardRequest, jsonError } from '@/lib/api-guard';
import { checkLiveUrlAllowed, isValidProxyUrl } from '@/lib/ssrf';
import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import { getCachedSegment, joinSegmentFetch, kindOf, putCachedSegment } from '@/lib/segment-cache';
import type { CacheKind } from '@/lib/segment-cache';
import { getWarmPromise, noteSegmentPlayed, warmFromPlaylist } from '@/lib/segment-warmer';
import { rewriteM3u8, LIVE_STREAM_BASE } from '@/lib/m3u8';

/**
 * 代理目标地址的两种传入形式：
 * - 路径段：/api/proxy/<encodeURIComponent(url)>（旧形式，保持兼容）；
 * - 查询串：/api/proxy?url=<encodeURIComponent(url)>（新形式）。
 *
 * 路径形式在 EdgeOne 等会做 URL 归一化的网关上有致命缺陷：路径里的 %2F
 * 会在路由匹配前被解码成 /，多段路径令单段动态路由 [url] 匹配失败（404）。
 * 查询串不参与路径归一化，全平台行为一致；路由同时支持两种形式，
 * 旧地址（缓存页 / 已下发的播放列表）不受影响。
 */

/** 环境变量必须是纯整数且在合理范围内；非法值直接回退默认，避免 AbortSignal.timeout(NaN) / attempt <= NaN */
export function parseProxyEnvInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = raw?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  const value = Number(text);
  return Number.isFinite(value) && value >= min && value <= max ? value : fallback;
}

/** .m3u8 判定必须先剥 query/hash：带 token 的清单地址很常见，Content-Type 又未必是 mpegurl */
export function isM3u8TargetUrl(url: string): boolean {
  return url.toLowerCase().split(/[?#]/, 1)[0].endsWith('.m3u8');
}

/** fetchWithSafeRedirects 对首跳/跳转的 SSRF 拒绝统一带「被拒绝」字样 */
function isSSRFRejection(err: unknown): boolean {
  return err instanceof Error && /被拒绝/.test(err.message);
}

const TIMEOUT_MS = parseProxyEnvInt(process.env.REQUEST_TIMEOUT, 8000, 1, 120_000);
const MAX_RETRIES = parseProxyEnvInt(process.env.MAX_RETRIES, 1, 0, 10);
const HEADER_TIMEOUT_MS = 15_000;
/**
 * 分片下载的「无进展」超时（毫秒）。
 *
 * 不能用 AbortSignal.timeout 做整链死线：那个计时器拿到响应头后**不会清除**，
 * 8s 一到掐断的是响应体——采集站单连接限速 200~250KB/s 时，2MB 分片要 8~10s，
 * 表现为「播到一半卡死/黑屏」，而且越是本分支想加速的慢源越容易踩中。
 *
 * 改用看门狗：只要还在持续吐数据就不断续期，只有连续这么久一个字节都没收到才中止。
 * 慢源正常收流不受影响，真正的挂死连接仍会被回收。
 */
const SEGMENT_IDLE_TIMEOUT_MS = parseProxyEnvInt(
  process.env.SERVER_SEGMENT_IDLE_TIMEOUT_MS,
  30_000,
  5_000,
  300_000
);
const UA =
  process.env.USER_AGENT ||
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * 精确域名匹配：仅 `douban.com` 本身及其子域放行。
 * 不能用 endsWith('douban.com')——那样 `evil-douban.com` 也会命中，形成鉴权绕过。
 */
function isDoubanHost(host: string): boolean {
  const h = host.toLowerCase();
  return (
    h === 'douban.com' || h.endsWith('.douban.com') ||
    h === 'doubanio.com' || h.endsWith('.doubanio.com')
  );
}

/**
 * 未登录即可代理的图片域白名单（精确后缀匹配，防 `evil-bgm.tv` 类绕过）：
 * 豆瓣封面需要 Referer 伪装；热榜 cover_proxy 镜像与 Bangumi 封面
 * 均为公开图片 CDN，无 Referer 校验，仅需防开放代理滥用。
 */
function isAnonymousImageHost(host: string): boolean {
  const h = host.toLowerCase();
  if (isDoubanHost(h) || h === 'bgm.tv' || h.endsWith('.bgm.tv')) return true;
  // 第三方豆瓣图片镜像（热榜 cover_proxy 的兜底来源）。默认放行以保证热榜封面可用，
  // 但它与豆瓣无关，会扩大匿名可代理范围 —— 不需要热榜镜像的部署可用
  // ANON_IMAGE_HOSTS="" 显式关掉（或换成自己的镜像域，逗号分隔）。
  const extra = process.env.ANON_IMAGE_HOSTS;
  const defaults = ['doubanio.viki.moe'];
  const hosts = (extra === undefined ? defaults : extra.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean));
  return hosts.some((x) => h === x || h.endsWith(`.${x}`));
}

// 未鉴权的图片等资源也允许走代理（豆瓣防盗链需要 Referer 伪装）；
// 但为防止被当作开放代理滥用，仅放行上述公开图片域，其余必须已登录。
function looksLikeImageUrl(target: string): boolean {
  const host = (() => {
    try { return new URL(target).hostname; } catch { return ''; }
  })();
  return isAnonymousImageHost(host);
}

/** 解码路径段形式的代理目标（网关可能已把 %2F 解码为 /，失败时原样返回） */
export function decodePathTarget(encodedUrl: string): string {
  try { return decodeURIComponent(encodedUrl); } catch { return encodedUrl; }
}

/**
 * 通用流式代理（点播 / 图片）：
 * - 已登录会话（httpOnly cookie）→ m3u8 重写后的分片同源请求自动携带，不再有旧版丢鉴权参数的问题；
 * - 未登录仅放行图片目标（豆瓣封面等），且同样受 SSRF 防护约束；
 * - m3u8 文本重写为代理地址，分片/key/map 全部经本站转发，规避上游 CORS。
 */
export async function handleProxyRequest(req: Request, targetUrl: string): Promise<Response> {
  // 电视端的 TVBox 没有登录 cookie：允许用 t 参数带上口令（聚合源下发的地址里自带）
  const guarded = guardRequest(req);
  if (guarded && !looksLikeImageUrl(targetUrl) && !hasProxyToken(req)) return guarded;

  if (!isValidProxyUrl(targetUrl)) {
    return new NextResponse('无效的 URL', { status: 400 });
  }
  // 不再前置 isBlockedByDNS：fetchWithSafeRedirects 会对首跳和每一跳都做
  // checkUpstreamAllowed，重复一次 dns.lookup 没有收益。被拒绝时在下方映射回 403。

  // 服务端缓存（分片桶 / 图片桶）：浏览器、电视浏览器、走本站中转的 TVBox 共用同一份缓存。
  // 带 Range 的请求（拖动进度条）不参与，避免缓存半截内容。
  // 播放器请求某一片 → 告诉预取器播放位置，预取窗口跟着走。
  // 返回 true 表示这一片是当前播放头（续播时可能是 seg20 而非 seg0），由播放器即时回源。
  const isPlayheadSegment = noteSegmentPlayed(targetUrl);

  const cacheKind = kindOf(targetUrl);
  if (!req.headers.get('range') && cacheKind) {
    const hit = await getCachedSegment(targetUrl);
    if (hit) return cachedResponse(hit, 'HIT', targetUrl, cacheKind);
    // 预取器只服务分片：图片没有预取窗口，不需要等它。
    // 等 warm 最多 2.5 秒——hls.js 10 秒收不到数据就会取消重试，等太久反而变成
    // 「等超时 → 取消 → 再等」的死循环。等不到就自己回源，边下边发。
    // 当前播放头片例外：它正卡着首帧，等 warm 只会把「采集站抖一下」放大成
    // 「先等 2.5s 再回源」，跳过等待立即拉；续播的首片同样受此保护。
    const pendingWarm =
      cacheKind === 'segment' && !isPlayheadSegment ? getWarmPromise(targetUrl) : undefined;
    if (pendingWarm) {
      await Promise.race([pendingWarm, new Promise((r) => setTimeout(r, 2500))]);
      const afterWarm = await getCachedSegment(targetUrl);
      if (afterWarm) return cachedResponse(afterWarm, 'HIT', targetUrl, cacheKind);
    }
    // 未命中：边下发边攒，攒够了再写缓存。
    // 不能等整个响应下载完再回给播放器——慢源上单个分片要好几秒，
    // hls.js 10 秒收不到数据就会取消重试，表现为卡住。
    const streamed = await streamAndCacheSegment(targetUrl, cacheKind);
    if (streamed) return streamed;
  }

  const headers: Record<string, string> = { 'User-Agent': UA, Accept: '*/*' };
  try {
    if (isDoubanHost(new URL(targetUrl).hostname)) {
      headers.Referer = 'https://movie.douban.com/';
    }
  } catch { /* 忽略非法 URL */ }

  const range = req.headers.get('range');
  if (range) headers.Range = range;

  let response: Response | undefined;
  let finalUrl = targetUrl;
  let lastError: unknown = null;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      const result = await fetchWithSafeRedirects(targetUrl, {
        headers,
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      response = result.res;
      finalUrl = result.finalUrl;
      lastError = null;
      break;
    } catch (err) {
      lastError = err;
      // 前置 DNS 预检已移除，这里把逐跳校验的拒绝恢复成原来的 403 语义；
      // SSRF 拒绝不会因重试而改变，没必要浪费请求。
      if (isSSRFRejection(err)) {
        return new NextResponse(
          err instanceof Error ? err.message : '不允许访问私有/保留网络地址',
          { status: 403 }
        );
      }
    }
  }
  if (!response) {
    return new NextResponse(
      `代理请求失败: ${lastError instanceof Error ? lastError.message : '未知错误'}`,
      { status: 502 }
    );
  }

  const contentType = response.headers.get('content-type') || '';
  const isM3u8 =
    contentType.includes('mpegurl') || contentType.includes('x-mpegurl') ||
    isM3u8TargetUrl(targetUrl);

  // m3u8 文本：重写为代理地址（以重定向后的最终 URL 为 base 解析相对地址）
  if (isM3u8) {
    const text = await response.text();
    // 播放列表一到，服务端就开始按 6 路并发预取后面的分片（加速器）
    warmFromPlaylist(text, finalUrl);
    return new NextResponse(rewriteM3u8(text, finalUrl), {
      status: response.status,
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
      },
    });
  }

  // 其余（图片 / JSON / 分片 / key）流式透传
  const outHeaders = new Headers();
  for (const name of ['content-type', 'accept-ranges', 'content-range', 'etag', 'last-modified']) {
    const v = response.headers.get(name);
    if (v) outHeaders.set(name, v);
  }
  // fetch 会自动解压，转发时必须去掉长度相关头避免浏览器二次解压
  // 图片基本不变：长缓存交给浏览器与边缘 CDN（分片 / key 仍保守 1 小时）
  outHeaders.set(
    'Cache-Control',
    contentType.startsWith('image/') ? 'public, max-age=2592000' : 'public, max-age=3600'
  );
  outHeaders.set('Access-Control-Allow-Origin', '*');

  return new NextResponse(response.body, {
    status: response.status,
    headers: outHeaders,
  });
}


/**
 * 代理请求里的口令参数是否有效（TVBox 等无 cookie 的客户端用）。
 *
 * 用常量时间比较（先各自 sha256 成等长摘要再 timingSafeEqual）：
 * 直接 `===` 会在首个不同字节处提前返回，理论上可被逐字节试探。
 * 与 auth.checkPassword 同一套写法。
 */
function hasProxyToken(req: Request): boolean {
  try {
    const token = new URL(req.url).searchParams.get('t');
    if (!token) return false;
    const expected = process.env.TVBOX_TOKEN || process.env.PASSWORD || '';
    if (expected.length === 0) return false;
    const a = createHash('sha256').update(token).digest();
    const b = createHash('sha256').update(expected).digest();
    return timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/** 单个分片最多攒这么多用于写缓存，超过就不再攒（防止整段视频占满内存） */
const MAX_TEE_BYTES = 32 * 1024 * 1024;

/** 等 leader 写完的最长时间：超过就自己回源，避免 hls.js 的首字节超时 */
const SINGLEFLIGHT_WAIT_MS = 2500;

/**
 * 回源并「边下发边攒」：客户端立刻开始收数据，收完顺手写进服务端缓存。
 * 失败（上游不可达）返回 null，交给后面的通用流程兜底。
 *
 * 并发去重走 joinSegmentFetch：只让一个请求真正回源，后到的请求等它写盘后重查缓存。
 * 这里刻意不共享响应流——ReadableStream 只能有一个 reader，共享会导致第二个请求
 * 直接拿到 "stream is locked"，属于难查的故障，宁可等不到时各自回源。
 */
async function streamAndCacheSegment(url: string, kind: CacheKind): Promise<Response | null> {
  const slot = joinSegmentFetch(url);
  if (!slot.leader) {
    // 已有同一资源在回源：等它攒完写盘（最多 2.5s，别让 hls.js 首字节超时），再查一次缓存。
    await Promise.race([slot.done, new Promise<void>((r) => setTimeout(r, SINGLEFLIGHT_WAIT_MS))]);
    const hit = await getCachedSegment(url);
    return hit ? cachedResponse(hit, 'HIT', url, kind) : null;
  }

  let response: Response;
  // 看门狗：响应头用 headerTimeoutMs 限时，响应体用「无进展」超时兜底（见 SEGMENT_IDLE_TIMEOUT_MS）
  const controller = new AbortController();
  let idle: ReturnType<typeof setTimeout> | null = setTimeout(() => controller.abort(), SEGMENT_IDLE_TIMEOUT_MS);
  (idle as unknown as { unref?: () => void }).unref?.();
  const kickIdle = (): void => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => controller.abort(), SEGMENT_IDLE_TIMEOUT_MS);
    (idle as unknown as { unref?: () => void }).unref?.();
  };
  const clearIdle = (): void => {
    if (idle) clearTimeout(idle);
    idle = null;
  };
  try {
    const result = await fetchWithSafeRedirects(
      url,
      { headers: { 'User-Agent': UA, Accept: '*/*' }, signal: controller.signal },
      { headerTimeoutMs: HEADER_TIMEOUT_MS }
    );
    response = result.res;
  } catch {
    clearIdle();
    slot.finish();
    return null;
  }
  if (!response.ok || !response.body) {
    clearIdle();
    slot.finish();
    return null;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const body = new ReadableStream<Uint8Array>({
    async pull(out) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          clearIdle();
          out.close();
          // 落盘前再确认一次「内容确实是这个桶该有的东西」：URL 以 .jpg 结尾不等于
          // 响应体真是图片（采集站返回 HTML 错误页/防盗链提示页是常见现象），
          // 否则会把一个错误页当封面缓存一整天。
          if (total > 0 && total <= MAX_TEE_BYTES && responseMatchesKind(kind, response)) {
            // Buffer.concat(chunks, total) 直接按总长分配一次：不用先 map 复制每个 chunk，
            // 单分片内存峰值从「3 份」降到「2 份」（原缓冲 + 结果），见 R3。
            void putCachedSegment(url, Buffer.concat(chunks, total))
              .then(slot.finish, slot.finish);
          } else {
            slot.finish();
          }
          return;
        }
        if (value) {
          // 收到第一块有效数据 = 响应体在正常消费，立刻撤掉 15s 悬挂兜底，并续期无进展看门狗。
          // 慢源单片可能 >15s，若让兜底定时器提前 finish()，follower 会误判未命中而重复回源。
          if (value.byteLength > 0) {
            slot.cancelGuard();
            kickIdle();
          }
          // 按「加进来会不会超上限」判断，避免把 32MB 攒成 37MB
          if (total + value.byteLength <= MAX_TEE_BYTES) {
            chunks.push(value);
            total += value.byteLength;
          }
          out.enqueue(value);
        }
      } catch (err) {
        clearIdle();
        slot.finish();
        out.error(err);
      }
    },
    cancel(reason) {
      // 客户端断开（拖动、切集）：停止读上游，已经攒到的部分不再写缓存。
      // 同时唤醒等待者，别让它们白等（它们会走各自的回源）。
      clearIdle();
      void reader.cancel(reason).catch(() => {});
      slot.finish();
    },
  });

  return new NextResponse(body, {
    status: 200,
    headers: streamingHeaders(kind, url),
  });
}

/** 分片的 Content-Type：按扩展名给，缓存里没有保存原始响应头 */
function segmentContentType(url: string): string {
  const path = url.toLowerCase().split(/[?#]/, 1)[0];
  if (path.endsWith('.key')) return 'application/octet-stream';
  if (path.endsWith('.m4s') || path.endsWith('.mp4') || path.endsWith('.m4v') || path.endsWith('.m4a')) return 'video/mp4';
  if (path.endsWith('.aac')) return 'audio/aac';
  return 'video/mp2t';
}

/** 图片的 Content-Type：同样按扩展名给（缓存里没有保存原始响应头） */
function imageContentType(url: string): string {
  const path = url.toLowerCase().split(/[?#]/, 1)[0];
  if (path.endsWith('.png')) return 'image/png';
  if (path.endsWith('.webp')) return 'image/webp';
  if (path.endsWith('.avif')) return 'image/avif';
  if (path.endsWith('.gif')) return 'image/gif';
  return 'image/jpeg';
}

/**
 * 落盘前的第二道校验：URL 的扩展名只能说明「调用方以为这是图片」，
 * 真正该信的是上游给的 content-type。只对图片桶生效——分片没有这个歧义，
 * 且采集站的 ts/m4s 响应头经常不规范，加了反而会误伤缓存。
 */
function responseMatchesKind(kind: CacheKind, response: Response): boolean {
  if (kind !== 'image') return true;
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  return contentType.startsWith('image/');
}

/** 未命中（边下发边攒）时的响应头：与命中路径保持同一套 Content-Type 与缓存语义 */
function streamingHeaders(kind: CacheKind, url: string): Record<string, string> {
  const isImage = kind === 'image';
  const headers: Record<string, string> = {
    'Content-Type': isImage ? imageContentType(url) : segmentContentType(url),
    // 图片沿用浏览器侧 30 天长缓存（与直通路径一致）；分片仍保守 1 小时
    'Cache-Control': isImage ? 'public, max-age=2592000' : 'public, max-age=3600',
    'Access-Control-Allow-Origin': '*',
    'X-Cache': 'MISS',
  };
  if (isImage) headers['X-Image-Cache'] = 'MISS';
  return headers;
}

/**
 * 用缓存内容合成响应。
 * `X-Cache` 便于排查到底命中没有；图片额外给 `X-Image-Cache`（只有命中/未命中两种，
 * 没有这个头就说明该请求根本没走图片缓存，例如无扩展名、关闭缓存或带 Range）。
 */
function cachedResponse(
  data: Buffer,
  state: 'HIT' | 'MISS',
  url: string,
  kind: CacheKind
): NextResponse {
  const isImage = kind === 'image';
  const headers: Record<string, string> = {
    'Content-Type': isImage ? imageContentType(url) : segmentContentType(url),
    'Content-Length': String(data.byteLength),
    'Cache-Control': isImage ? 'public, max-age=2592000' : 'public, max-age=3600',
    'Access-Control-Allow-Origin': '*',
    'X-Cache': state,
  };
  if (isImage) headers['X-Image-Cache'] = state;
  return new NextResponse(new Uint8Array(data), { status: 200, headers });
}
/**
 * 直播流专用长连接代理（不复用 /api/proxy）：
 *
 * /api/proxy 的 AbortSignal.timeout(TIMEOUT_MS) 作用于整个响应流，
 * 8 秒后即切断长连接——对 HTTP-FLV（单一无限长连接）是致命的。
 * 本路由改为「仅对响应头等待设超时」（fetchWithSafeRedirects 的
 * headerTimeoutMs）：fetch 拿到响应头后立即清除计时器，
 * 之后 body 无限时长流式透传，直到客户端断开。
 *
 * - 不重试（重试对直播无意义）；
 * - m3u8 manifest 仍需重写（变体/分片地址改指本路由），FLV 等纯透传；
 * - 每一跳都强制 SSRF 校验（不信任解析阶段的校验结果）；
 * - 部署者可设 LIVE_ALLOW_PRIVATE=1 显式放行内网自建源（默认拒绝）。
 */
export async function handleLiveStreamRequest(req: Request, targetUrl: string): Promise<Response> {
  const guarded = guardRequest(req);
  if (guarded) return guarded;

  const verdict = await checkLiveUrlAllowed(targetUrl);
  if (!verdict.ok) return jsonError(verdict.reason, 403);

  const controller = new AbortController();
  // 客户端断开（切台/关页）时终止上游连接，防止连接泄漏
  const onClientAbort = () => controller.abort();
  req.signal.addEventListener('abort', onClientAbort, { once: true });

  const headers: Record<string, string> = { 'User-Agent': UA, Accept: '*/*' };

  let response: Response;
  let finalUrl: string;
  try {
    // 客户端断开（切台/关页）时经 controller.signal 终止上游连接，防止连接泄漏
    const result = await fetchWithSafeRedirects(
      targetUrl,
      { headers, signal: controller.signal },
      { allowPrivate: true, headerTimeoutMs: HEADER_TIMEOUT_MS }
    );
    response = result.res;
    finalUrl = result.finalUrl;
  } catch (err) {
    return jsonError(
      `直播流连接失败: ${err instanceof Error ? err.message : '未知错误'}`,
      502
    );
  }

  if (!response.ok && response.body) {
    // 非直播正常响应（403/404 等）：透传原始状态码便于前端与开发者工具定位
    // （一律包成 502 会掩盖「token 过期 403」与「源瞬断」的区别）
    try { await response.body.cancel(); } catch { /* 忽略 */ }
    return NextResponse.json(
      { error: `直播流上游返回 ${response.status}` },
      {
        status: response.status,
        headers: { 'Cache-Control': 'no-store', 'X-Live-Upstream-Status': String(response.status) },
      }
    );
  }

  const contentType = response.headers.get('content-type') || '';
  const isM3u8 =
    contentType.includes('mpegurl') || contentType.includes('x-mpegurl') ||
    isM3u8TargetUrl(targetUrl);

  // HLS manifest：重写变体/分片地址指向本路由，保证后续请求同源同鉴权。
  // 关键：以重定向后的最终 URL 为 base 解析相对地址（gslb 调度源 302 后路径会变）
  if (isM3u8) {
    const text = await response.text();
    return new NextResponse(rewriteM3u8(text, finalUrl, 0, LIVE_STREAM_BASE), {
      status: response.status,
      headers: {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Cache-Control': 'no-store',
      },
    });
  }

  // FLV / TS 等流媒体：纯流式透传（禁止缓冲与缓存）
  const outHeaders = new Headers();
  const ct = contentType || 'video/mp2t';
  outHeaders.set('Content-Type', ct);
  outHeaders.set('Cache-Control', 'no-store, no-transform');
  outHeaders.set('X-Accel-Buffering', 'no');

  return new NextResponse(response.body, {
    status: response.status,
    headers: outHeaders,
  });
}