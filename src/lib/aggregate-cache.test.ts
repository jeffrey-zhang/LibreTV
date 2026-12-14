import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AggregatedItem } from './aggregate';
import type { SourceConfig } from './types';

/**
 * 「分类内容」缓存层单测。
 *
 * 锁住六件事：
 * 1. key 生成稳定可复现（同参数同 key、字段顺序无关、源变化即换 key）；
 * 2. TTL 命中/过期语义；
 * 3. singleflight（同 key 并发只打一次上游）；
 * 4. 失败不写缓存、在途表必清理；
 * 5. `nocache` 绕过读缓存但仍刷新缓存；
 * 6. `DISCOVER_CACHE_TTL=0` 彻底关闭缓存。
 *
 * 上游一律 mock（vi.mock('./aggregate')），不产生任何真实网络请求。
 */

vi.mock('./aggregate', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./aggregate')>();
  return { ...actual, aggregateList: vi.fn() };
});

import { aggregateList } from './aggregate';
import {
  DEFAULT_CACHE_TTL_SECONDS,
  MAX_CACHE_ENTRIES,
  MAX_CACHE_TTL_SECONDS,
  MAX_IN_FLIGHT,
  aggregateListCached,
  buildAggregateListCacheKey,
  getAggregateListCacheStats,
  hashSources,
  resetAggregateListCacheForTest,
  resolveListCacheTtlSeconds,
} from './aggregate-cache';

const mockAggregateList = vi.mocked(aggregateList);

/** 造一组源（url 用 .example.com，测试里根本不会真发请求） */
function sourcesOf(...keys: string[]): SourceConfig[] {
  return keys.map((key) => ({
    key,
    name: `源${key}`,
    url: `https://${key}.example.com/api.php/provide/vod`,
  }));
}

const SOURCES = sourcesOf('a', 'b');

/** 造一个聚合结果 */
function resultOf(title = '影片甲'): {
  items: AggregatedItem[];
  page: number;
  pageCount: number;
} {
  return {
    items: [{ title, refs: [{ sourceKey: 'a', vodId: '1' }] }],
    page: 1,
    pageCount: 3,
  };
}

/** 可控时钟：缓存 TTL 判定全靠 Date.now()，直接接管它 */
let nowMs = 1_700_000_000_000;

beforeEach(() => {
  nowMs = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  delete process.env.DISCOVER_CACHE_TTL;
  mockAggregateList.mockReset();
  mockAggregateList.mockImplementation(async () => resultOf());
  resetAggregateListCacheForTest();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetAggregateListCacheForTest();
  delete process.env.DISCOVER_CACHE_TTL;
});

describe('缓存 key 生成', () => {
  it('相同参数生成相同的 key', () => {
    const a = buildAggregateListCacheKey(SOURCES, { categoryId: 'movie', page: 1, h: 0 });
    const b = buildAggregateListCacheKey(SOURCES, { categoryId: 'movie', page: 1, h: 0 });
    expect(a).toBe(b);
  });

  it('key 形如 list:v1:<wd>:<cat>:<page>:<h>:<year>:<srcsHash>', () => {
    const key = buildAggregateListCacheKey(SOURCES, { categoryId: 'movie', page: 2, h: 24 });
    expect(key).toBe(`list:v1:-:movie:2:24:-:${hashSources(SOURCES)}`);
  });

  it('字段顺序不影响 key（不用 JSON.stringify 拼 key）', () => {
    const a = buildAggregateListCacheKey(SOURCES, { categoryId: 'movie', page: 3, h: 168 });
    const b = buildAggregateListCacheKey(SOURCES, { h: 168, page: 3, categoryId: 'movie' });
    const c = buildAggregateListCacheKey(SOURCES, { h: 168, categoryId: 'movie', page: 3 });
    expect(a).toBe(b);
    expect(b).toBe(c);
  });

  it('发现页与 TVBox 的参数形态生成同一个 key（这是两边共享缓存的前提）', () => {
    // discover：{ categoryId, page, h, year: undefined }
    const discover = buildAggregateListCacheKey(SOURCES, {
      categoryId: 'movie',
      page: 1,
      h: 0,
      year: undefined,
    });
    // cms：{ wd: undefined, page, categoryId, h }
    const cms = buildAggregateListCacheKey(SOURCES, {
      wd: undefined,
      page: 1,
      categoryId: 'movie',
      h: 0,
    });
    expect(discover).toBe(cms);
  });

  it('源集合变化 → key 变化（源变更自动失效）', () => {
    const base = buildAggregateListCacheKey(SOURCES, { categoryId: 'movie' });
    // 1. 换地址
    const changedUrl = [{ ...SOURCES[0], url: 'https://a2.example.com/api.php' }, SOURCES[1]];
    expect(buildAggregateListCacheKey(changedUrl, { categoryId: 'movie' })).not.toBe(base);
    // 2. 换 key
    const changedKey = [{ ...SOURCES[0], key: 'a2' }, SOURCES[1]];
    expect(buildAggregateListCacheKey(changedKey, { categoryId: 'movie' })).not.toBe(base);
    // 3. 删源
    expect(buildAggregateListCacheKey([SOURCES[0]], { categoryId: 'movie' })).not.toBe(base);
    // 4. 顺序变化也视为不同集合
    expect(
      buildAggregateListCacheKey([SOURCES[1], SOURCES[0]], { categoryId: 'movie' })
    ).not.toBe(base);
  });

  it('源子集（发现页 src 过滤）与全源分属不同 key', () => {
    const all = buildAggregateListCacheKey(SOURCES, { categoryId: 'movie' });
    const subset = buildAggregateListCacheKey([SOURCES[0]], { categoryId: 'movie' });
    expect(subset).not.toBe(all);
  });

  it('未知分类 id 折叠成 latest（与 aggregateList 的语义一致）', () => {
    const unknown = buildAggregateListCacheKey(SOURCES, { categoryId: '不存在的分类' });
    const latest = buildAggregateListCacheKey(SOURCES, {});
    expect(unknown).toBe(latest);
    expect(unknown).toContain(':latest:');
  });

  it('wd 去空格、page 归一、h 非法值归零、year 进 key', () => {
    const key = buildAggregateListCacheKey(SOURCES, {
      wd: '  老友记  ',
      page: -5,
      h: Number.NaN,
      year: ' y2025 ',
    });
    expect(key).toBe(`list:v1:老友记:latest:1:0:y2025:${hashSources(SOURCES)}`);
  });

  it('year 只影响 key 不丢信息（目录型分类的年份档各占一份）', () => {
    const y2025 = buildAggregateListCacheKey(SOURCES, { categoryId: 'bl', year: 'y2025' });
    const yolder = buildAggregateListCacheKey(SOURCES, { categoryId: 'bl', year: 'yolder' });
    expect(y2025).not.toBe(yolder);
    expect(y2025).toContain(':y2025:');
    expect(yolder).toContain(':yolder:');
  });

  it('hashSources 是 SHA1 前 12 位十六进制', () => {
    expect(hashSources(SOURCES)).toMatch(/^[0-9a-f]{12}$/);
    expect(hashSources([])).toMatch(/^[0-9a-f]{12}$/);
  });
});

describe('TTL 配置（DISCOVER_CACHE_TTL）', () => {
  it('缺省 90 秒', () => {
    expect(DEFAULT_CACHE_TTL_SECONDS).toBe(90);
    expect(resolveListCacheTtlSeconds()).toBe(90);
  });

  it('合法值原样生效', () => {
    process.env.DISCOVER_CACHE_TTL = '30';
    expect(resolveListCacheTtlSeconds()).toBe(30);
  });

  it('0 或负数表示关闭缓存', () => {
    process.env.DISCOVER_CACHE_TTL = '0';
    expect(resolveListCacheTtlSeconds()).toBe(0);
    process.env.DISCOVER_CACHE_TTL = '-5';
    expect(resolveListCacheTtlSeconds()).toBe(0);
  });

  it('超过上限 clamp 到 3600 秒', () => {
    expect(MAX_CACHE_TTL_SECONDS).toBe(3600);
    process.env.DISCOVER_CACHE_TTL = '99999';
    expect(resolveListCacheTtlSeconds()).toBe(3600);
  });

  it('非法值回落默认 90 秒（配错也不该让接口瘫掉）', () => {
    process.env.DISCOVER_CACHE_TTL = 'abc';
    expect(resolveListCacheTtlSeconds()).toBe(90);
    process.env.DISCOVER_CACHE_TTL = '   ';
    expect(resolveListCacheTtlSeconds()).toBe(90);
  });
});

describe('命中 / 过期', () => {
  it('第一次 MISS 回源，第二次 HIT 不再碰上游', async () => {
    const first = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 });
    expect(first.cache.status).toBe('MISS');
    expect(first.cache.ttlSeconds).toBe(90);
    expect(mockAggregateList).toHaveBeenCalledTimes(1);

    const second = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 });
    expect(second.cache.status).toBe('HIT');
    expect(second.cache.ageSeconds).toBe(0);
    expect(mockAggregateList).toHaveBeenCalledTimes(1);
    expect(second.items).toEqual(first.items);
    expect(second.pageCount).toBe(first.pageCount);
  });

  it('命中时 X-Cache-Age 随缓存年龄增长', async () => {
    await aggregateListCached(SOURCES, { categoryId: 'movie' });
    nowMs += 30_000;
    const hit = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(hit.cache.status).toBe('HIT');
    expect(hit.cache.ageSeconds).toBe(30);
  });

  it('TTL 到期后视为 MISS 并重新回源', async () => {
    await aggregateListCached(SOURCES, { categoryId: 'movie' });
    nowMs += 89_000;
    expect((await aggregateListCached(SOURCES, { categoryId: 'movie' })).cache.status).toBe('HIT');
    nowMs += 2_000; // 累计 91s > 90s
    const expired = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(expired.cache.status).toBe('MISS');
    expect(mockAggregateList).toHaveBeenCalledTimes(2);
  });

  it('自定义 TTL 生效（DISCOVER_CACHE_TTL=2）', async () => {
    process.env.DISCOVER_CACHE_TTL = '2';
    await aggregateListCached(SOURCES, { categoryId: 'movie' });
    nowMs += 1_000;
    expect((await aggregateListCached(SOURCES, { categoryId: 'movie' })).cache.status).toBe('HIT');
    nowMs += 2_000;
    expect((await aggregateListCached(SOURCES, { categoryId: 'movie' })).cache.status).toBe('MISS');
  });

  it('不同参数各自分桶（互不影响）', async () => {
    await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 });
    const other = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 2 });
    expect(other.cache.status).toBe('MISS');
    expect(mockAggregateList).toHaveBeenCalledTimes(2);
    // 回到第一页仍命中
    expect((await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 })).cache.status).toBe(
      'HIT'
    );
  });
});

describe('singleflight（同 key 并发只打一次上游）', () => {
  it('并发 10 个同 key 请求只调用一次上游', async () => {
    let release: ((value: ReturnType<typeof resultOf>) => void) | null = null;
    mockAggregateList.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        })
    );

    const tasks = Array.from({ length: 10 }, () =>
      aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 })
    );
    expect(mockAggregateList).toHaveBeenCalledTimes(1);
    expect(getAggregateListCacheStats().inFlight).toBe(1);

    expect(release).not.toBeNull();
    (release as unknown as (v: unknown) => void)(resultOf('共享结果'));

    const results = await Promise.all(tasks);
    expect(mockAggregateList).toHaveBeenCalledTimes(1);
    // 只有 leader 真正回源（MISS）；其余 9 个跟随者复用同一份在途结果，观测上应报 HIT
    const statuses = results.map((r) => r.cache.status);
    expect(statuses.filter((s) => s === 'MISS')).toHaveLength(1);
    expect(statuses.filter((s) => s === 'HIT')).toHaveLength(9);
    expect(results.every((r) => r.items[0].title === '共享结果')).toBe(true);
    expect(getAggregateListCacheStats().inFlight).toBe(0);
  });

  it('上游失败后在途表被清理，后续请求能重新回源', async () => {
    mockAggregateList.mockRejectedValueOnce(new Error('上游超时'));
    await expect(aggregateListCached(SOURCES, { categoryId: 'movie' })).rejects.toThrow('上游超时');
    expect(getAggregateListCacheStats().inFlight).toBe(0);

    const retry = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(retry.cache.status).toBe('MISS');
    expect(mockAggregateList).toHaveBeenCalledTimes(2);
  });

  it('失败结果不写缓存（不会把错误钉死一整个 TTL）', async () => {
    mockAggregateList.mockRejectedValueOnce(new Error('上游 502'));
    await expect(aggregateListCached(SOURCES, { categoryId: 'movie' })).rejects.toThrow('502');
    expect(getAggregateListCacheStats().entries).toBe(0);

    mockAggregateList.mockImplementationOnce(async () => resultOf('恢复后的结果'));
    const recovered = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(recovered.cache.status).toBe('MISS');
    expect(recovered.items[0].title).toBe('恢复后的结果');
  });

  it('在途表超过上限时直接回源，不挤进表里', async () => {
    const resolvers: Array<(value: ReturnType<typeof resultOf>) => void> = [];
    mockAggregateList.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(resolve);
        })
    );
    const tasks = Array.from({ length: MAX_IN_FLIGHT }, (_, index) =>
      aggregateListCached(SOURCES, { page: index + 1 })
    );
    expect(getAggregateListCacheStats().inFlight).toBe(MAX_IN_FLIGHT);

    // 再来一个不同 key：超限 → 直接回源（不进在途表）
    mockAggregateList.mockImplementation(async () => resultOf('超限直连'));
    const extra = await aggregateListCached(SOURCES, { page: 9999 });
    expect(extra.cache.status).toBe('MISS');
    expect(extra.items[0].title).toBe('超限直连');
    expect(getAggregateListCacheStats().inFlight).toBe(MAX_IN_FLIGHT);

    for (const resolve of resolvers) resolve(resultOf());
    await Promise.all(tasks);
    expect(getAggregateListCacheStats().inFlight).toBe(0);
  });
});

describe('nocache 绕过与刷新', () => {
  it('nocache 跳过读缓存但仍回写（强制更新）', async () => {
    const first = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(first.cache.status).toBe('MISS');

    mockAggregateList.mockImplementation(async () => resultOf('刷新后的结果'));
    const forced = await aggregateListCached(SOURCES, { categoryId: 'movie' }, { noCache: true });
    expect(forced.cache.status).toBe('MISS');
    expect(forced.items[0].title).toBe('刷新后的结果');
    expect(mockAggregateList).toHaveBeenCalledTimes(2);

    // 刷新后的内容被写回缓存，后续普通请求直接命中
    const after = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(after.cache.status).toBe('HIT');
    expect(after.items[0].title).toBe('刷新后的结果');
    expect(mockAggregateList).toHaveBeenCalledTimes(2);
  });
});

describe('DISCOVER_CACHE_TTL=0 关闭缓存', () => {
  it('每次都回源、不写缓存、TTL 上报为 0', async () => {
    process.env.DISCOVER_CACHE_TTL = '0';
    const first = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    const second = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(first.cache.status).toBe('MISS');
    expect(second.cache.status).toBe('MISS');
    expect(first.cache.ttlSeconds).toBe(0);
    expect(second.cache.ttlSeconds).toBe(0);
    expect(mockAggregateList).toHaveBeenCalledTimes(2);
    expect(getAggregateListCacheStats().entries).toBe(0);
  });
});

describe('单次 TTL 覆盖（预热用）', () => {
  it('传了 ttlSeconds 就用它，且不影响普通请求的默认 TTL', async () => {
    const warm = await aggregateListCached(
      SOURCES,
      { categoryId: 'movie', page: 1 },
      { noCache: true, ttlSeconds: 1800 }
    );
    expect(warm.cache.ttlSeconds).toBe(1800);

    // 30 分钟后仍在有效期内（默认 90 秒早就过期了）
    nowMs += 1799_000;
    const hit = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 });
    expect(hit.cache.status).toBe('HIT');
    expect(hit.cache.ageSeconds).toBe(1799);
    // 普通请求上报的仍是自己的默认 TTL，不会因为预热改全局
    expect(hit.cache.ttlSeconds).toBe(DEFAULT_CACHE_TTL_SECONDS);
    expect(resolveListCacheTtlSeconds()).toBe(DEFAULT_CACHE_TTL_SECONDS);
  });

  it('预热写入超过默认 TTL 后过期（1800 秒到点即失效）', async () => {
    await aggregateListCached(SOURCES, { categoryId: 'movie' }, { noCache: true, ttlSeconds: 1800 });
    nowMs += 1_801_000;
    const expired = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(expired.cache.status).toBe('MISS');
    expect(mockAggregateList).toHaveBeenCalledTimes(2);
  });

  it('覆盖值 clamp 到 0~3600', async () => {
    const capped = await aggregateListCached(
      SOURCES,
      { categoryId: 'tv', page: 1 },
      { ttlSeconds: 99999 }
    );
    expect(capped.cache.ttlSeconds).toBe(MAX_CACHE_TTL_SECONDS);
    nowMs += 3_599_000;
    expect((await aggregateListCached(SOURCES, { categoryId: 'tv', page: 1 })).cache.status).toBe(
      'HIT'
    );
    nowMs += 2_000;
    expect((await aggregateListCached(SOURCES, { categoryId: 'tv', page: 1 })).cache.status).toBe(
      'MISS'
    );

    const negative = await aggregateListCached(
      SOURCES,
      { categoryId: 'tv', page: 2 },
      { ttlSeconds: -30 }
    );
    expect(negative.cache.ttlSeconds).toBe(0);
    expect(getAggregateListCacheStats().entries).toBe(1); // 只有 tv 第 1 页那条
  });

  it('不传 ttlSeconds 时仍用 DISCOVER_CACHE_TTL', async () => {
    process.env.DISCOVER_CACHE_TTL = '120';
    const normal = await aggregateListCached(SOURCES, { categoryId: 'movie' });
    expect(normal.cache.ttlSeconds).toBe(120);

    const overridden = await aggregateListCached(
      SOURCES,
      { categoryId: 'movie', page: 2 },
      { ttlSeconds: 30 }
    );
    expect(overridden.cache.ttlSeconds).toBe(30);
  });

  it('非法覆盖值（NaN）视为没传，回落默认', async () => {
    const result = await aggregateListCached(
      SOURCES,
      { categoryId: 'movie' },
      { ttlSeconds: Number.NaN }
    );
    expect(result.cache.ttlSeconds).toBe(DEFAULT_CACHE_TTL_SECONDS);
  });
});

describe('容量保护', () => {
  it('条目超过上限后按 FIFO 淘汰最旧的', async () => {
    for (let page = 1; page <= MAX_CACHE_ENTRIES; page += 1) {
      await aggregateListCached(SOURCES, { categoryId: 'movie', page });
    }
    expect(getAggregateListCacheStats().entries).toBe(MAX_CACHE_ENTRIES);
    expect(
      (await aggregateListCached(SOURCES, { categoryId: 'movie', page: MAX_CACHE_ENTRIES })).cache
        .status
    ).toBe('HIT');

    // 再写一条 → 挤掉最早写入的 page=1
    await aggregateListCached(SOURCES, { categoryId: 'movie', page: MAX_CACHE_ENTRIES + 1 });
    expect(getAggregateListCacheStats().entries).toBe(MAX_CACHE_ENTRIES);
    expect((await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 })).cache.status).toBe(
      'MISS'
    );
  });
});

/**
 * 软死线部分结果（C8）。
 *
 * 原来 `writeCache` 的 `effectiveTtl = Math.max(ttlMs, remaining)` 会让「慢源抖动产出的
 * 残缺列表」继承预热写入的 1800s，分类页可能 30 分钟只有残缺内容。修好后：
 * 1. partial 不覆盖已有的完整条目；
 * 2. 无旧条目时 TTL ≤ 20s；
 * 3. 绝不参与 Math.max(prev.remaining)。
 */
describe('部分结果（partial）的缓存语义', () => {
  /** 造一个「部分结果」 */
  function partialOf(title = '部分影片') {
    return { ...resultOf(title), partial: true };
  }

  it('partial 不覆盖已有的完整条目（宁可保留旧的完整内容）', async () => {
    mockAggregateList.mockImplementationOnce(async () => resultOf('完整影片'));
    const first = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 });
    // 完整结果不带 partial 字段（可选字段，TVBox/发现页零影响）
    expect(first.partial).toBeUndefined();

    // 第二次回源只拿到部分结果，且强制刷新（nocache=1 语义）
    mockAggregateList.mockImplementationOnce(async () => partialOf('部分影片'));
    const second = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 }, { noCache: true });
    expect(second.partial).toBe(true);
    expect(second.cache.partial).toBe(true);

    // 缓存里仍是完整那份（不许回源，也不许变成残缺内容）
    const hit = await aggregateListCached(SOURCES, { categoryId: 'movie', page: 1 });
    expect(hit.cache.status).toBe('HIT');
    expect(hit.items[0].title).toBe('完整影片');
    expect(hit.cache.partial).toBe(false);
  });

  it('无旧条目时 partial 只缓存 20 秒，且不继承更长的 TTL', async () => {
    mockAggregateList.mockImplementationOnce(async () => partialOf());
    // 显式传一个长 TTL（等价于预热写入 1800s）：partial 仍必须被压到 20s
    const first = await aggregateListCached(
      SOURCES,
      { categoryId: 'tv', page: 1 },
      { ttlSeconds: 1800 }
    );
    expect(first.partial).toBe(true);

    nowMs += 19_000;
    const stillHit = await aggregateListCached(SOURCES, { categoryId: 'tv', page: 1 });
    expect(stillHit.cache.status).toBe('HIT');

    nowMs += 2_000; // 累计 21s > 20s
    const expired = await aggregateListCached(SOURCES, { categoryId: 'tv', page: 1 });
    expect(expired.cache.status).toBe('MISS');
  });

  it('完整结果照旧继承更长的剩余 TTL（不影响原有行为）', async () => {
    await aggregateListCached(SOURCES, { categoryId: 'anime', page: 1 }, { ttlSeconds: 1800 });
    nowMs += 1_000;
    const refreshed = await aggregateListCached(SOURCES, { categoryId: 'anime', page: 1 }, { noCache: true });
    expect(refreshed.partial).toBeUndefined();

    nowMs += 1_700_000; // 仍在一个 1800s 窗口内
    const hit = await aggregateListCached(SOURCES, { categoryId: 'anime', page: 1 });
    expect(hit.cache.status).toBe('HIT');
  });
});
