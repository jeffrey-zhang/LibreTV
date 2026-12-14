import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fetch-utils')>();
  return { ...actual, fetchUpstream: vi.fn() };
});

import type { AggregatedPlay } from './aggregate';
import { fetchUpstream } from './fetch-utils';
import { qualityCacheKey, writeQualityCache } from './quality-cache';
import { rankScoreOf, rankSources } from './source-rank';
import type { SourceConfig } from './types';

/**
 * 多源择优排序单测。
 *
 * 这套规则直接决定「用户点开影片后播哪一个源」，任何一条顺序错了都会让用户
 * 看到更糊或更慢的线路，所以把四条规则逐条钉死：
 * 清晰度降序 → 同清晰度速度升序 → 未知清晰度排已知之后 → 不可用永远最后（且稳定）。
 *
 * 注意：画质缓存键是「源地址 + 影片 id」，每个测试站必须用独立域名，
 * 否则多个源会共用同一条缓存（真实场景里两个源的 URL 本来就不同）。
 */

const mockedFetch = vi.mocked(fetchUpstream);

/** 一个采集站：独立域名 + 便捷生成第一集地址 */
function site(host: string, key: string): { source: SourceConfig; episode: (name?: string) => string } {
  return {
    source: { key, name: `${key}站`, url: `https://${key}.${host}.example.com/api.php/provide/vod` },
    episode: (name = '1') => `https://${key}.${host}.example.com/${name}.m3u8`,
  };
}

function play(src: SourceConfig, episodes: string[]): AggregatedPlay {
  return { sourceKey: src.key, sourceName: src.name, episodes };
}

/** master playlist：只写 RESOLUTION，parseBestHeight 取短边 */
function masterText(height: number): string {
  return `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x${height}\nindex.m3u8\n`;
}

/** 单码率媒体列表：没有 STREAM-INF，画质测不出（不是失败） */
const MEDIA_TEXT = '#EXTM3U\n#EXTINF:5,\nseg1.ts\n';

interface FakeReply {
  height?: number;
  status?: number;
  /** 模拟首字节延迟（毫秒） */
  delayMs?: number;
  /** 永不返回，直到被 abort（模拟超出探测预算的慢源） */
  hang?: boolean;
}

/** 按 m3u8 地址配置假响应 */
function replyFor(reply: FakeReply, signal?: AbortSignal | null): Promise<Response> {
  if (reply.hang) {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(new DOMException('已中止', 'AbortError')));
    });
  }
  const text = reply.height === undefined ? MEDIA_TEXT : masterText(reply.height);
  return new Promise((resolve) => {
    setTimeout(() => resolve(new Response(text, { status: reply.status ?? 200 })), reply.delayMs ?? 0);
  });
}

function stubProbes(map: Record<string, FakeReply>) {
  mockedFetch.mockImplementation((async (url: string, options?: { signal?: AbortSignal }) => {
    const reply = map[url];
    if (!reply) return new Response('not found', { status: 404 });
    return replyFor(reply, options?.signal);
  }) as unknown as typeof fetchUpstream);
}

/** 每个测试用独立的 host，保证画质缓存不串味 */
let hostSeq = 0;
function freshHost(): string {
  hostSeq += 1;
  return `h${hostSeq}`;
}

beforeEach(() => {
  mockedFetch.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('rankScoreOf', () => {
  it('清晰度严格优先于速度', () => {
    const slow1080 = rankScoreOf({ available: true, height: 1080, ttfbMs: 3000 }, 0);
    const fast720 = rankScoreOf({ available: true, height: 720, ttfbMs: 1 }, 1);
    expect(slow1080).toBeGreaterThan(fast720);
  });

  it('同清晰度速度越快分越高', () => {
    expect(rankScoreOf({ available: true, height: 720, ttfbMs: 100 }, 0)).toBeGreaterThan(
      rankScoreOf({ available: true, height: 720, ttfbMs: 900 }, 1)
    );
  });

  it('未知清晰度低于任何已知档位；不可用低于未知', () => {
    const unknown = rankScoreOf({ available: true }, 0);
    const known = rankScoreOf({ available: true, height: 480 }, 1);
    const dead = rankScoreOf({ available: false, height: 2160 }, 2);
    expect(known).toBeGreaterThan(unknown);
    expect(unknown).toBeGreaterThan(dead);
  });
});

describe('rankSources 排序', () => {
  it('1080 > 720 > 480；同清晰度按首字节升序', async () => {
    const host = freshHost();
    const a = site(host, 'a');
    const b = site(host, 'b');
    const c = site(host, 'c');
    const d = site(host, 'd');
    stubProbes({
      [a.episode()]: { height: 720, delayMs: 10 },
      [b.episode()]: { height: 1080, delayMs: 80 },
      [c.episode()]: { height: 480, delayMs: 5 },
      [d.episode()]: { height: 720, delayMs: 60 },
    });

    const ranked = await rankSources(
      [a.source, b.source, c.source, d.source],
      [
        play(a.source, [a.episode()]),
        play(b.source, [b.episode()]),
        play(c.source, [c.episode()]),
        play(d.source, [d.episode()]),
      ],
      { vodId: 'v1', probeBudget: 3000 }
    );

    expect(ranked.map((item) => item.sourceKey)).toEqual(['b', 'a', 'd', 'c']);
    expect(ranked.map((item) => item.height)).toEqual([1080, 720, 720, 480]);
    expect(ranked.every((item) => item.available && item.probed)).toBe(true);
    // 同清晰度：ttfb 升序（10ms 的 a 在 60ms 的 d 前）
    expect(ranked[1].ttfbMs!).toBeLessThan(ranked[2].ttfbMs!);
  });

  it('未知清晰度排在已知之后，但仍算可用', async () => {
    const host = freshHost();
    const known = site(host, 'known');
    const unknown = site(host, 'unknown');
    stubProbes({
      [known.episode()]: { height: 480, delayMs: 50 },
      [unknown.episode()]: { delayMs: 1 },
    });

    const ranked = await rankSources(
      [known.source, unknown.source],
      [play(known.source, [known.episode()]), play(unknown.source, [unknown.episode()])],
      { vodId: 'v2' }
    );

    expect(ranked.map((item) => item.sourceKey)).toEqual(['known', 'unknown']);
    expect(ranked[1].height).toBeUndefined();
    expect(ranked[1].available).toBe(true);
    expect(ranked[1].probed).toBe(true);
  });

  it('探测失败（403）标记不可用并排最后，失败原因保留', async () => {
    const host = freshHost();
    const ok = site(host, 'ok');
    const forbidden = site(host, 'forbidden');
    stubProbes({
      [ok.episode()]: { height: 360 },
      [forbidden.episode()]: { status: 403 },
    });

    const ranked = await rankSources(
      [forbidden.source, ok.source],
      [play(forbidden.source, [forbidden.episode()]), play(ok.source, [ok.episode()])],
      { vodId: 'v3' }
    );

    expect(ranked.map((item) => item.sourceKey)).toEqual(['ok', 'forbidden']);
    expect(ranked[1].available).toBe(false);
    expect(ranked[1].error).toBe('HTTP 403');
  });

  it('同分保持原始顺序（稳定排序）', async () => {
    const host = freshHost();
    // 三条都是 mp4 直链：轻量探测不适用 → 都按「未探测」，分相同
    const first = site(host, 'first');
    const second = site(host, 'second');
    const third = site(host, 'third');
    const mp4 = (s: ReturnType<typeof site>) => s.source.url.replace('/api.php/provide/vod', '.mp4');
    const ranked = await rankSources(
      [first.source, second.source, third.source],
      [
        play(first.source, [mp4(first)]),
        play(second.source, [mp4(second)]),
        play(third.source, [mp4(third)]),
      ],
      { vodId: 'v4' }
    );

    expect(ranked.map((item) => item.sourceKey)).toEqual(['first', 'second', 'third']);
    expect(ranked.every((item) => item.available && !item.probed)).toBe(true);
  });

  it('无播放地址的线路标记不可用', async () => {
    const host = freshHost();
    const empty = site(host, 'empty');
    const ranked = await rankSources([empty.source], [play(empty.source, [])], { vodId: 'v5' });
    expect(ranked[0].available).toBe(false);
    expect(ranked[0].error).toBe('无播放资源');
  });

  it('源配置缺失时保留线路但标记不可用', async () => {
    const ranked = await rankSources(
      [],
      [{ sourceKey: 'ghost', sourceName: '幽灵站', episodes: ['https://ghost.example.com/1.m3u8'] }],
      { vodId: 'v5b' }
    );
    expect(ranked[0].available).toBe(false);
    expect(ranked[0].error).toBe('未知的源');
    expect(ranked[0].sourceName).toBe('幽灵站');
  });
});

describe('rankSources 探测预算', () => {
  it('超预算未探完的源标记未探测，但仍可用', async () => {
    const host = freshHost();
    const fast = site(host, 'fast');
    const slow = site(host, 'slow');
    stubProbes({
      [fast.episode()]: { height: 1080 },
      [slow.episode()]: { hang: true },
    });

    const startedAt = Date.now();
    const ranked = await rankSources(
      [fast.source, slow.source],
      [play(fast.source, [fast.episode()]), play(slow.source, [slow.episode()])],
      { vodId: 'v6', probeBudget: 60 }
    );
    const elapsed = Date.now() - startedAt;

    // 预算到点就返回，不等慢源
    expect(elapsed).toBeLessThan(1000);
    const slowItem = ranked.find((item) => item.sourceKey === 'slow')!;
    expect(slowItem.available).toBe(true);
    expect(slowItem.probed).toBe(false);
    expect(slowItem.height).toBeUndefined();
    // 探到的 1080 排第一，未探测的排后
    expect(ranked[0].sourceKey).toBe('fast');
  });

  it('maxCandidates 限制探测数量，其余按未探测参与排序', async () => {
    const host = freshHost();
    const first = site(host, 'first');
    const second = site(host, 'second');
    stubProbes({
      [first.episode()]: { height: 480 },
      [second.episode()]: { height: 1080 },
    });

    const ranked = await rankSources(
      [first.source, second.source],
      [play(first.source, [first.episode()]), play(second.source, [second.episode()])],
      { vodId: 'v7', maxCandidates: 1 }
    );

    // 只探了第一条：第二条即使实际是 1080 也不会被测到
    expect(ranked[0].sourceKey).toBe('first');
    expect(ranked[0].probed).toBe(true);
    expect(ranked[1].probed).toBe(false);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});

describe('rankSources 缓存复用', () => {
  it('命中画质缓存时不再探测（复用 /api/quality 的键与 TTL）', async () => {
    const host = freshHost();
    const cached = site(host, 'cached');
    writeQualityCache(qualityCacheKey(cached.source, 'v8'), { height: 2160, ttfbMs: 123 });

    const ranked = await rankSources([cached.source], [play(cached.source, [cached.episode()])], {
      vodId: 'v8',
    });

    expect(mockedFetch).not.toHaveBeenCalled();
    expect(ranked[0].height).toBe(2160);
    expect(ranked[0].ttfbMs).toBe(123);
    expect(ranked[0].probed).toBe(true);
  });

  it('探测结果写入缓存，第二次调用零请求', async () => {
    const host = freshHost();
    const src = site(host, 'memo');
    stubProbes({ [src.episode()]: { height: 720 } });

    const first = await rankSources([src.source], [play(src.source, [src.episode()])], { vodId: 'v9' });
    expect(first[0].height).toBe(720);
    expect(mockedFetch).toHaveBeenCalledTimes(1);

    const second = await rankSources([src.source], [play(src.source, [src.episode()])], { vodId: 'v9' });
    expect(second[0].height).toBe(720);
    expect(mockedFetch).toHaveBeenCalledTimes(1);
  });
});

describe('rankSources 全失败', () => {
  it('全部探测失败时返回全不可用，不抛错', async () => {
    const host = freshHost();
    const a = site(host, 'a');
    const b = site(host, 'b');
    stubProbes({
      [a.episode()]: { status: 500 },
      [b.episode()]: { status: 403 },
    });

    const ranked = await rankSources(
      [a.source, b.source],
      [play(a.source, [a.episode()]), play(b.source, [b.episode()])],
      { vodId: 'v10' }
    );

    expect(ranked).toHaveLength(2);
    expect(ranked.every((item) => !item.available)).toBe(true);
    expect(ranked.every((item) => Boolean(item.error))).toBe(true);
  });

  it('空输入返回空数组', async () => {
    await expect(rankSources([], [], {})).resolves.toEqual([]);
  });
});
