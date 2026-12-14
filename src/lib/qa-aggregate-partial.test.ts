import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AggregatedItem } from './aggregate';
import type { SourceConfig } from './types';

/**
 * QA 独立对抗性验证 · T5（软死线部分结果）· 缓存层。
 *
 * 工程师的用例锁了「partial 不覆盖完整条目」「TTL ≤ 20s」。这里换角度去证伪：
 * 1. **partial 的 TTL 不得叠加**：连续两次 partial，第二次必须从本次时刻重新起算 20s，
 *    而不是继承上一次的剩余窗口（否则慢源抖动 4 次就能把残缺内容钉住 80s）；
 * 2. **完整条目已过期后**，partial 可以覆盖，但 TTL 仍必须 ≤ 20s（不能借 max() 复活旧长 TTL）。
 *
 * 真实 aggregateList 的软死线行为见 qa-aggregate-deadline.test.ts（那里不能 mock aggregate）。
 */

vi.mock('./aggregate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./aggregate')>();
  return { ...actual, aggregateList: vi.fn() };
});

import { aggregateList } from './aggregate';
import { aggregateListCached, resetAggregateListCacheForTest } from './aggregate-cache';

const mockAggregateList = vi.mocked(aggregateList);

const SOURCES: SourceConfig[] = [
  { key: 'a', name: '源a', url: 'https://a.example.com/api.php/provide/vod' },
];

function itemOf(title: string): AggregatedItem {
  return { title, refs: [{ sourceKey: 'a', vodId: title }] };
}

function resultOf(title: string, partial = false) {
  return {
    items: [itemOf(title)],
    page: 1,
    pageCount: 3,
    ...(partial ? { partial: true } : {}),
  };
}

let nowMs = 1_700_000_000_000;

beforeEach(() => {
  nowMs = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  mockAggregateList.mockReset();
  // 默认给一个 partial 结果：用例里用 mockImplementationOnce 覆盖前几次调用，
  // 之后（例如「过期后重新回源」）落到默认实现上，避免拿到 undefined。
  mockAggregateList.mockImplementation(async () => resultOf('默认回源', true));
  resetAggregateListCacheForTest();
  delete process.env.DISCOVER_CACHE_TTL;
});

afterEach(() => {
  vi.restoreAllMocks();
  resetAggregateListCacheForTest();
  delete process.env.DISCOVER_CACHE_TTL;
});

describe('T5 · partial 的 TTL 不得叠加', () => {
  it('连续两次 partial：第二次从本次时刻重新起算 20s（不继承上次剩余窗口）', async () => {
    mockAggregateList.mockImplementationOnce(async () => resultOf('P1', true));
    await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 }, { ttlSeconds: 1800 });

    nowMs += 15_000; // 第一次 partial 只剩 5s
    mockAggregateList.mockImplementationOnce(async () => resultOf('P2', true));
    await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 }, { ttlSeconds: 1800, noCache: true });

    nowMs += 18_000; // 距第二次写入 18s < 20s
    const hit = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 });
    expect(hit.cache.status).toBe('HIT');
    expect(hit.items[0].title).toBe('P2');

    nowMs += 3_000; // 累计 21s > 20s
    const expired = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 });
    expect(expired.cache.status).toBe('MISS');
  });
});

describe('T5 · 完整条目过期后的 partial 覆盖', () => {
  it('旧完整条目过期后 partial 可覆盖，但 TTL 仍 ≤ 20s', async () => {
    mockAggregateList.mockImplementationOnce(async () => resultOf('完整', false));
    await aggregateListCached(SOURCES, { categoryId: 'tv', page: 1 }, { ttlSeconds: 1800 });

    nowMs += 1_801_000; // 完整条目已过期
    mockAggregateList.mockImplementationOnce(async () => resultOf('部分', true));
    const partialRes = await aggregateListCached(
      SOURCES,
      { categoryId: 'tv', page: 1 },
      { ttlSeconds: 1800 }
    );
    expect(partialRes.partial).toBe(true);

    nowMs += 19_000;
    const hit = await aggregateListCached(SOURCES, { categoryId: 'tv', page: 1 });
    expect(hit.cache.status).toBe('HIT');
    expect(hit.items[0].title).toBe('部分');

    nowMs += 2_000;
    const expired = await aggregateListCached(SOURCES, { categoryId: 'tv', page: 1 });
    expect(expired.cache.status).toBe('MISS');
  });
});

