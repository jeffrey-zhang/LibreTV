import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAggregateListCacheForTest } from '@/lib/aggregate-cache';
import { resetSourceStoreForTest } from '@/lib/source-store';
import { GET } from './route';

/**
 * /api/discover/list 单测：发现页的唯一取数入口。
 *
 * 锁住：分类浏览有结果且每项带 srcKey/srcUrl/vodId/nsrc、目录型分类走静态目录、
 * `src=` 只请求选中的源、无源时给出提示；
 * 以及内容缓存层：X-Cache HIT/MISS、ETag、If-None-Match→304、Cache-Control、nocache=1。
 */

interface ListBody {
  items: Array<{
    vodId: string;
    name: string;
    pic: string;
    remarks: string;
    year: string;
    time: string;
    srcKey: string;
    srcName: string;
    srcUrl: string;
    nsrc: number;
  }>;
  page: number;
  pageCount: number;
  total: number;
  hint?: string;
}

const SEED = [
  { name: '源甲', url: 'https://discover-a.example.com/api.php/provide/vod' },
  { name: '源乙', url: 'https://discover-b.example.com/api.php/provide/vod' },
];

let tmpDir = '';

function installFetchMock(): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    if (url.includes('ac=list')) {
      return json({
        code: 1,
        class: [
          { type_id: 1, type_name: '动作片' },
          { type_id: 2, type_name: '喜剧片' },
          { type_id: 3, type_name: '爱情片' },
          { type_id: 4, type_name: '科幻片' },
        ],
      });
    }
    if (url.includes('ac=videolist')) {
      const t = /[?&]t=(\d+)/.exec(url)?.[1] || '0';
      return json({
        code: 1,
        pagecount: 2,
        list: [
          { vod_id: `${t}01`, vod_name: `影片${t}A`, vod_time: '2026-03-09 16:07:09', vod_pic: 'https://img/a.jpg' },
          { vod_id: `${t}02`, vod_name: `影片${t}B`, vod_time: '2026-03-02 09:00:00' },
        ],
      });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

function makeRequest(query: string): Request {
  return new Request(`https://local.test/api/discover/list?${query}`);
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'libretv-discover-'));
  process.env.SOURCES_FILE = path.join(tmpDir, 'sources.json');
  process.env.DEFAULT_SOURCES = JSON.stringify(SEED);
  delete process.env.SOURCES_LOCKED;
  delete process.env.SOURCES_MAX;
  delete process.env.DISCOVER_CACHE_TTL;
  // 内容缓存是模块级单例：每个用例从干净状态起步，避免互相命中
  resetAggregateListCacheForTest();
  resetSourceStoreForTest();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  resetSourceStoreForTest();
  resetAggregateListCacheForTest();
  delete process.env.SOURCES_FILE;
  delete process.env.DEFAULT_SOURCES;
  delete process.env.DISCOVER_CACHE_TTL;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('GET /api/discover/list', () => {
  it('分类浏览：返回带 srcKey/srcUrl/vodId/nsrc 的条目', async () => {
    installFetchMock();
    const res = await GET(makeRequest('cat=movie&pg=1&h=0'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as ListBody;
    expect(data.items.length).toBeGreaterThan(0);
    for (const item of data.items) {
      expect(item.vodId).not.toBe('');
      expect(item.name).not.toBe('');
      expect(item.srcKey).toMatch(/^env_\d+$/);
      expect(item.srcUrl).toContain('example.com');
      expect(item.nsrc).toBeGreaterThanOrEqual(1);
    }
    expect(data.page).toBe(1);
  });

  it('时间档 h 透传到上游', async () => {
    const fetchSpy = installFetchMock();
    await GET(makeRequest('cat=movie&pg=1&h=24'));
    const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(urls.some((u) => u.includes('h=24'))).toBe(true);
  });

  it('非法 h 被忽略（不把任意值透传给采集站）', async () => {
    const fetchSpy = installFetchMock();
    await GET(makeRequest('cat=movie&pg=1&h=999999'));
    const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(urls.some((u) => u.includes('h=999999'))).toBe(false);
  });

  it('src=env_0 时只请求该源', async () => {
    const fetchSpy = installFetchMock();
    await GET(makeRequest('cat=movie&pg=1&src=env_0'));
    const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(urls.length).toBeGreaterThan(0);
    expect(urls.every((u) => u.includes('discover-a.example.com'))).toBe(true);
  });

  it('未知 src key 过滤后无可用源时返回 hint，不发请求', async () => {
    const fetchSpy = installFetchMock();
    const res = await GET(makeRequest('cat=movie&pg=1&src=env_999'));
    const data = (await res.json()) as ListBody;
    const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(urls).toHaveLength(0);
    expect(data.items).toEqual([]);
    expect(data.hint).toContain('片源');
  });

  it('目录型分类 cat=bl 走静态目录，不发上游请求', async () => {
    const fetchSpy = installFetchMock();
    const res = await GET(makeRequest('cat=bl&pg=1'));
    const data = (await res.json()) as ListBody;
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(data.items.length).toBeGreaterThan(0);
    expect(data.items[0].srcKey).not.toBe('');
  });

  it('无源时返回空列表 + hint', async () => {
    installFetchMock();
    process.env.DEFAULT_SOURCES = '[]';
    resetSourceStoreForTest();
    const res = await GET(makeRequest('cat=movie&pg=1'));
    const data = (await res.json()) as ListBody;
    expect(data.items).toEqual([]);
    expect(data.hint).toContain('未配置点播源');
  });
});

describe('GET /api/discover/list 内容缓存', () => {
  it('第一次 MISS（带 ETag / Cache-Control），第二次 HIT 且不再打上游', async () => {
    const fetchSpy = installFetchMock();
    const first = await GET(makeRequest('cat=movie&pg=1'));
    expect(first.status).toBe(200);
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(first.headers.get('cache-control')).toBe(
      'public, max-age=90, stale-while-revalidate=180'
    );
    const etag = first.headers.get('etag');
    expect(etag).toMatch(/^"[0-9a-f]{16}"$/);
    const callsAfterFirst = fetchSpy.mock.calls.length;
    expect(callsAfterFirst).toBeGreaterThan(0);

    const second = await GET(makeRequest('cat=movie&pg=1'));
    expect(second.headers.get('x-cache')).toBe('HIT');
    expect(second.headers.get('x-cache-age')).toBe('0');
    // 命中缓存 = 一个上游请求都不发
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
    expect(await second.json()).toEqual(await first.json());
  });

  it('If-None-Match 匹配 → 304 且无 body', async () => {
    installFetchMock();
    const first = await GET(makeRequest('cat=movie&pg=1'));
    const etag = first.headers.get('etag') as string;
    expect(etag).toBeTruthy();

    const second = await GET(
      new Request('https://local.test/api/discover/list?cat=movie&pg=1', {
        headers: { 'if-none-match': etag },
      })
    );
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
    expect(await second.text()).toBe('');
  });

  it('?nocache=1 强制回源（MISS）', async () => {
    const fetchSpy = installFetchMock();
    await GET(makeRequest('cat=movie&pg=1'));
    const callsAfterFirst = fetchSpy.mock.calls.length;
    // 先确认普通请求会命中
    expect((await GET(makeRequest('cat=movie&pg=1'))).headers.get('x-cache')).toBe('HIT');
    // nocache 跳过读缓存 → 重新回源
    const forced = await GET(makeRequest('cat=movie&pg=1&nocache=1'));
    expect(forced.headers.get('x-cache')).toBe('MISS');
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
    // 刷新后普通请求又命中
    expect((await GET(makeRequest('cat=movie&pg=1'))).headers.get('x-cache')).toBe('HIT');
  });

  it('DISCOVER_CACHE_TTL 反映到 Cache-Control', async () => {
    installFetchMock();
    process.env.DISCOVER_CACHE_TTL = '30';
    const res = await GET(makeRequest('cat=movie&pg=1'));
    expect(res.headers.get('cache-control')).toBe(
      'public, max-age=30, stale-while-revalidate=60'
    );
  });

  it('DISCOVER_CACHE_TTL=0 关闭缓存：no-store、无 ETag、每次都回源', async () => {
    const fetchSpy = installFetchMock();
    process.env.DISCOVER_CACHE_TTL = '0';
    const first = await GET(makeRequest('cat=movie&pg=1'));
    expect(first.headers.get('cache-control')).toBe('no-store');
    expect(first.headers.get('etag')).toBeNull();
    expect(first.headers.get('x-cache')).toBe('MISS');
    const callsAfterFirst = fetchSpy.mock.calls.length;

    const second = await GET(makeRequest('cat=movie&pg=1'));
    expect(second.headers.get('x-cache')).toBe('MISS');
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('src 子集与全源分属不同缓存（不同源集合不互相污染）', async () => {
    installFetchMock();
    const all = await GET(makeRequest('cat=movie&pg=1'));
    expect(all.headers.get('x-cache')).toBe('MISS');
    const subset = await GET(makeRequest('cat=movie&pg=1&src=env_0'));
    expect(subset.headers.get('x-cache')).toBe('MISS');
    // 回到全源仍命中自己那份
    const again = await GET(makeRequest('cat=movie&pg=1'));
    expect(again.headers.get('x-cache')).toBe('HIT');
  });
});
