import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  computeWindow,
  getInflightSegment,
  indexAtTime,
  requestUrgentSegment,
  trackInflightSegment,
  VideoPrefetcher,
} from './video-prefetcher';
import { buildSegmentCacheKey, clearVideoCache } from './video-cache';
import { parseM3u8Playlist } from './m3u8-parse';
import { rewriteM3u8 } from './m3u8';

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await clearVideoCache();
});

describe('computeWindow', () => {
  const durations = [4, 4, 4, 4, 4]; // 总长 20s

  it('indexAtTime：累计时长定位分片', () => {
    expect(indexAtTime(durations, 0)).toBe(0);
    expect(indexAtTime(durations, 4.5)).toBe(1);
    expect(indexAtTime(durations, 100)).toBe(4);
  });

  it('有限窗口：从回看点到当前 + horizon', () => {
    // 当前 10s，回看 5s → from 覆盖 5s 处；horizon 6s → to 覆盖 16s 处
    const { fromIdx, toIdx } = computeWindow(durations, 10, 6, 5);
    expect(fromIdx).toBe(1); // 5s 落在第 2 片
    expect(toIdx).toBe(4);   // 16s 落在第 4 片末
  });

  it('horizon = 0：无限铺满到片尾', () => {
    const { fromIdx, toIdx } = computeWindow(durations, 10, 0, 5);
    expect(fromIdx).toBe(1);
    expect(toIdx).toBe(5);
  });

  it('锚点接近片尾时钳制', () => {
    const { toIdx } = computeWindow(durations, 19, 6, 5);
    expect(toIdx).toBe(5);
  });

  it('时长全缺失时按数量兜底，且不越过分片总数', () => {
    expect(computeWindow(new Array(6).fill(0), 0, 6).toIdx).toBe(6);
    // 分片数必须超过兜底上限才钉得住：否则「兜底」与「整集」结果相同，断言落空
    expect(computeWindow(new Array(300).fill(0), 0, 6).toIdx).toBe(200);
    // 无限模式（暂停黄金窗口）对这类源同样收在兜底上限，不再铺满整集
    expect(computeWindow(new Array(300).fill(0), 0, 0).toIdx).toBe(200);
  });
});

describe('VideoPrefetcher.ensure 幂等', () => {
  /** 200 片 × 5s = 1000s：前向余量判定需要窗口明显大于 FORWARD_MARGIN_SECONDS */
  const SEG_COUNT = 200;
  const SEG_BASE = 'https://cdn.example.com/';
  const M3U8_URL = `${SEG_BASE}index.m3u8`;
  const PLAYLIST = [
    '#EXTM3U',
    ...Array.from({ length: SEG_COUNT }, (_, i) => `#EXTINF:5,\n${SEG_BASE}seg${i + 1}.ts`),
  ].join('\n');
  const segUrl = (n: number) => `${SEG_BASE}seg${n}.ts`;

  function deferred() {
    let resolve = () => {};
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  interface MockOptions {
    /** 首次 m3u8 拉取挂起指定毫秒，制造「parsing 在途」的窗口 */
    gateM3u8Ms?: number;
    /** 分片请求全部挂起，让运行稳定停在 running 状态 */
    holdSegments?: boolean;
  }

  function makePrefetcher(opts: MockOptions = {}) {
    const m3u8Fetches = vi.fn();
    const segUrls: string[] = [];
    const hold = deferred();
    let firstM3u8 = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('.m3u8')) {
        m3u8Fetches();
        if (firstM3u8 && opts.gateM3u8Ms) {
          firstM3u8 = false;
          await new Promise((r) => setTimeout(r, opts.gateM3u8Ms));
        }
        return new Response(PLAYLIST, { status: 200 });
      }
      segUrls.push(url);
      if (opts.holdSegments) {
        // 挂起到 release；期间如果请求被中止（插队时会中止最近开始的下载），按真实 fetch 的行为拒绝
        await new Promise<void>((resolve, reject) => {
          const signal = init?.signal;
          const onAbort = (): void => reject(new DOMException('aborted', 'AbortError'));
          if (signal?.aborted) onAbort();
          else signal?.addEventListener('abort', onAbort, { once: true });
          hold.promise.then(resolve, reject);
        });
      }
      return new Response(new ArrayBuffer(1024), { status: 200 });
    })
    );
    return { m3u8Fetches, segUrls, release: () => hold.resolve() };
  }

  function ensureAt(pf: VideoPrefetcher, currentTime: number) {
    pf.ensure({ m3u8Url: M3U8_URL, currentTime, episodeKey: 's:v:0', horizonSeconds: 300 });
  }

  it('parsing 期间同锚点的第二次 ensure 不 abort 刚起跑的运行', async () => {
    const { m3u8Fetches, segUrls, release } = makePrefetcher({ gateM3u8Ms: 30, holdSegments: true });
    const pf = new VideoPrefetcher();

    ensureAt(pf, 0);
    expect(pf.getStats().state).toBe('parsing');
    ensureAt(pf, 0);
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);

    // 复用的是同一次运行：解析完成后照常推进到分片
    await vi.waitFor(() => expect(pf.getStats().state).toBe('running'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);
    expect(segUrls[0]).toBe(segUrl(1));

    pf.stop();
    release();
  });

  it('parsing 期间锚点变化必须重建，且窗口按新锚点计算', async () => {
    const { m3u8Fetches, segUrls, release } = makePrefetcher({ gateM3u8Ms: 30, holdSegments: true });
    const pf = new VideoPrefetcher();

    ensureAt(pf, 0);
    // 解析在途时用户拖到 600s：沿用旧锚点会把整个窗口建在片头，且要到队列耗尽才纠正
    ensureAt(pf, 600);
    expect(m3u8Fetches).toHaveBeenCalledTimes(2);

    await vi.waitFor(() => expect(pf.getStats().state).toBe('running'));
    // 新窗口从播放位置 600s 起向前，即第 120 片（回看的分片排在后面）
    expect(segUrls[0]).toBe(segUrl(120));

    pf.stop();
    release();
  });

  it('running 状态的前向余量按最新播放头判定，不按建窗时的旧值', async () => {
    const { m3u8Fetches, release } = makePrefetcher({ holdSegments: true });
    const pf = new VideoPrefetcher();

    ensureAt(pf, 0);
    await vi.waitFor(() => expect(pf.getStats().state).toBe('running'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);

    // 窗口 [0, 300]：播放头 100s 仍有 200s 前向余量 → 复用
    ensureAt(pf, 100);
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);

    // 播放头 260s：余量不足 60s → 必须重建（按建窗时的 0s 判定会永远判「够用」）
    ensureAt(pf, 260);
    expect(m3u8Fetches).toHaveBeenCalledTimes(2);

    pf.stop();
    release();
  });

  it('done 状态的重复 ensure 按设计重建；换集必重建', async () => {
    const { m3u8Fetches, release } = makePrefetcher();
    const pf = new VideoPrefetcher();

    ensureAt(pf, 0);
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(1);

    // done 后的 ensure 会重查覆盖并重建（分片已缓存的拉取在 loader 侧命中）
    ensureAt(pf, 0);
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(2);

    // 换集：descriptor 不同 → 必须重建
    pf.ensure({ m3u8Url: M3U8_URL, currentTime: 0, episodeKey: 's:v:1', horizonSeconds: 300 });
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));
    expect(m3u8Fetches).toHaveBeenCalledTimes(3);
    release();
  });


  it('遇到别人正在下载的分片时等它的结果，不重复下载', async () => {
    // 最小化的 Cache Storage：只支持本用例需要的 match / put
    const entries = new Map<string, Response>();
    vi.stubGlobal('caches', {
      open: vi.fn(async () => ({
        match: vi.fn(async (key: string | Request) => entries.get(typeof key === 'string' ? key : key.url)),
        put: vi.fn(async (key: string | Request, value: Response) => { entries.set(typeof key === 'string' ? key : key.url, value); }),
      })),
      delete: vi.fn(async () => { entries.clear(); }),
    });
    const { segUrls, release } = makePrefetcher();
    const pf = new VideoPrefetcher();
    // 模拟播放器正在下载第 1 片
    let resolve: (data: ArrayBuffer) => void = () => {};
    trackInflightSegment(
      buildSegmentCacheKey(segUrl(1)),
      new Promise<ArrayBuffer>((r) => {
        resolve = r;
      })
    );

    ensureAt(pf, 0);
    await vi.waitFor(() => expect(segUrls).toContain(segUrl(2)));
    expect(segUrls).not.toContain(segUrl(1));

    resolve(new ArrayBuffer(1024));
    // 等待方拿到结果后本轮运行正常结束；第 1 片自始至终没有被预取器自己请求过
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));
    expect(segUrls).not.toContain(segUrl(1));

    pf.stop();
    release();
  });
  it('播放器请求插队时，预取器立即优先下载该分片（并中止最近开始的一个下载腾出连接）', async () => {
    const { segUrls, release } = makePrefetcher({ holdSegments: true });
    const pf = new VideoPrefetcher();
    ensureAt(pf, 0);
    await vi.waitFor(() => expect(segUrls.length).toBeGreaterThanOrEqual(2));
    // 其余在途请求都挂着，此时已发起的请求数就是正在跑的并发数
    const running = segUrls.length;
    expect(requestUrgentSegment('https://cdn.example.com/not-in-queue.ts')).toBe(false);
    // 第 30 片还在队列里没有开始：请求插队
    expect(requestUrgentSegment(segUrl(30))).toBe(true);
    await vi.waitFor(() => expect(segUrls).toContain(segUrl(30)));
    // 插队后紧接着发起的新请求就是第 30 片：被中止的那个工作线程空出来后接手了它
    expect(segUrls[running]).toBe(segUrl(30));

    pf.stop();
    release();
  });
  it('已缓存分片直接跳过网络，不再重复拉流', async () => {
    const entries = new Map<string, Response>();
    const keyOf = (input: string | Request) => (typeof input === 'string' ? input : input.url);
    vi.stubGlobal('caches', {
      open: vi.fn(async () => ({
        match: vi.fn(async (key: string | Request) => entries.get(keyOf(key))),
        put: vi.fn(async (key: string | Request, value: Response) => { entries.set(keyOf(key), value); }),
      })),
      delete: vi.fn(async () => { entries.clear(); }),
    });
    for (let i = 1; i <= 3; i++) {
      entries.set(buildSegmentCacheKey(segUrl(i)), new Response(new ArrayBuffer(16)));
    }
    const PLAYLIST_3 = ['#EXTM3U', ...[1, 2, 3].map((n) => `#EXTINF:5,\n${segUrl(n)}`)].join('\n');
    const segmentFetches = vi.fn();
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : (input as Request).url;
      if (url.includes('.m3u8')) return new Response(PLAYLIST_3, { status: 200 });
      segmentFetches(url);
      return new Response(new ArrayBuffer(16), { status: 200 });
    }));

    const pf = new VideoPrefetcher();
    pf.ensure({ m3u8Url: M3U8_URL, currentTime: 0, episodeKey: 's:v:0', horizonSeconds: 60, lookBehindSeconds: 0 });
    await vi.waitFor(() => expect(pf.getStats().state).toBe('done'));

    expect(segmentFetches).not.toHaveBeenCalled();
    expect(pf.getStats().cached).toBe(3);
  });
});


describe('在途分片登记（预取器与播放器共用）', () => {
  it('登记后可被查询，下载完成后自动移除', async () => {
    let resolve: (data: ArrayBuffer) => void = () => {};
    const pending = trackInflightSegment(
      'https://cdn.example.com/a.ts',
      new Promise<ArrayBuffer>((r) => {
        resolve = r;
      })
    );
    expect(getInflightSegment('https://cdn.example.com/a.ts')).toBe(pending);
    resolve(new ArrayBuffer(8));
    await pending;
    await Promise.resolve();
    expect(getInflightSegment('https://cdn.example.com/a.ts')).toBeUndefined();
  });

  it('下载失败同样移除登记', async () => {
    const pending = trackInflightSegment(
      'https://cdn.example.com/b.ts',
      Promise.reject(new Error('boom'))
    );
    pending.catch(() => {});
    await Promise.resolve();
    await Promise.resolve();
    expect(getInflightSegment('https://cdn.example.com/b.ts')).toBeUndefined();
  });
});
describe('缓存 key 归一（代理形态根相对地址）', () => {
  const APP = 'https://app.example.com';
  const UPSTREAM = 'https://cdn.example.com/live/index.m3u8';
  const MANIFEST = `/api/proxy?url=${encodeURIComponent(UPSTREAM)}`;

  beforeEach(() => {
    vi.stubGlobal('document', { baseURI: `${APP}/watch` });
  });

  it('同一分片的相对形式与绝对形式收敛为同一个 key', () => {
    const rel = '/api/proxy?url=https%3A%2F%2Fcdn.example.com%2Flive%2Fseg1.ts';
    expect(buildSegmentCacheKey(rel)).toBe(buildSegmentCacheKey(`${APP}${rel}`));
  });

  it('代理回退下预取解析出的分片地址与 hls.js 解析同一行完全一致', async () => {
    // 服务端 /api/proxy 下发给播放器的正是这个改写后的 body（分片为本站根相对地址）
    const proxied = rewriteM3u8('#EXTM3U\n#EXTINF:5,\nseg1.ts', UPSTREAM);
    vi.stubGlobal('fetch', vi.fn(async () => new Response(proxied, { status: 200 })));

    const parsed = await parseM3u8Playlist(MANIFEST);
    const loaderUrl = new URL(proxied.split('\n')[2], `${APP}${MANIFEST}`).href;

    expect(parsed.segments[0].url).toBe(loaderUrl);
  });
});
