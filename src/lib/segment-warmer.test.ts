import { afterEach, describe, expect, it, vi } from 'vitest';

const cacheStore = new Map<string, Buffer>();

vi.mock('./segment-cache', () => ({
  isCacheableSegment: (url: string) => /\.(ts|m4s|mp4|key)(?:$|[?#])/i.test(url),
  getCachedSegment: async (url: string) => cacheStore.get(url) ?? null,
  putCachedSegment: async (url: string, data: Buffer) => {
    cacheStore.set(url, data);
  },
  // 预取器现在用 stat 判存在性 + 流式写盘（避免整片进内存），mock 要跟着提供这两个出口
  hasCachedSegment: async (url: string) => cacheStore.has(url),
  putCachedSegmentFromStream: async (url: string, body: ReadableStream<Uint8Array>) => {
    const buf = Buffer.from(await new Response(body).arrayBuffer());
    if (buf.byteLength > 0) cacheStore.set(url, buf);
  },
}));

import { fetchWithSafeRedirects } from './fetch-utils';
import { getWarmStats, noteSegmentPlayed, parsePlaylistSegments, startServerWarm } from './segment-warmer';

vi.mock('./fetch-utils', () => ({
  fetchWithSafeRedirects: vi.fn(async (url: string) => ({
    res: new Response(new ArrayBuffer(16), { status: 200 }),
    finalUrl: url,
  })),
}));

const BASE = 'https://cdn.example.com/vod/index.m3u8';

function playlist(count: number): string {
  return ['#EXTM3U', ...Array.from({ length: count }, (_, i) => `#EXTINF:6,\nseg${i + 1}.ts`)].join('\n');
}

afterEach(() => {
  cacheStore.clear();
  vi.mocked(fetchWithSafeRedirects).mockClear();
});

describe('parsePlaylistSegments', () => {
  it('解析相对地址并按播放列表地址解析成绝对地址', () => {
    expect(parsePlaylistSegments(playlist(3), BASE)).toEqual([
      'https://cdn.example.com/vod/seg1.ts',
      'https://cdn.example.com/vod/seg2.ts',
      'https://cdn.example.com/vod/seg3.ts',
    ]);
  });

  it('master 列表（多码率）不当作分片列表', () => {
    const master = ['#EXTM3U', '#EXT-X-STREAM-INF:BANDWIDTH=800000', 'v1/index.m3u8'].join('\n');
    expect(parsePlaylistSegments(master, BASE)).toEqual([]);
  });
});

describe('服务端预取', () => {
  it('开启后按并发把分片下到缓存，不需要播放器逐个请求', async () => {
    // 分片够多，会话不会在断言前就跑完
    const segs = parsePlaylistSegments(playlist(400), BASE);
    startServerWarm(segs);
    await vi.waitFor(() => expect(cacheStore.size).toBeGreaterThanOrEqual(6), { timeout: 5000 });
    // 播放器一片都没请求，缓存里已经有内容
    expect(vi.mocked(fetchWithSafeRedirects).mock.calls.length).toBeGreaterThanOrEqual(6);
    const stats = getWarmStats();
    expect(stats.sessions).toBe(1);
    expect(stats.concurrency).toBe(6);
  });

  it('播放头片由播放器自己取：标记归属且预取游标跳过该片（含续播）', async () => {
    const segs = parsePlaylistSegments(playlist(400), BASE);
    startServerWarm(segs);
    // 续播从 seg20 起：这一片归播放器，自己即时回源不等 warm
    expect(noteSegmentPlayed(segs[20])).toBe(true);
    expect(noteSegmentPlayed('https://cdn.example.com/unknown.ts')).toBe(false);
    await vi.waitFor(() => {
      const s = getWarmStats().detail[0];
      expect(s).toBeTruthy();
      expect(s.playhead).toBe(20);
      // 游标至少推到播放头的下一片，预热不与播放器抢同一片
      expect(s.cursor).toBeGreaterThanOrEqual(21);
    });
  });

  it('播放器请求某一片后，播放位置跟着移动', async () => {
    const segs = parsePlaylistSegments(playlist(400), BASE);
    startServerWarm(segs);
    noteSegmentPlayed(segs[20]);
    await vi.waitFor(() => {
      const s = getWarmStats().detail[0];
      expect(s).toBeTruthy();
      expect(s.playhead).toBe(20);
    });
    // 窗口跟着播放位置走：游标至少推到播放位置
    expect(getWarmStats().detail[0].cursor).toBeGreaterThanOrEqual(20);
  });
});