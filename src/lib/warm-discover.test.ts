import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 「分类内容」定时预热单测。
 *
 * 锁住六件事：
 * 1. 定时器幂等（重复 start 只有一个 interval，热重载不会叠加）；
 * 2. 按配置的分类 / 页数 / 并发调用，且必带 `noCache: true`；
 * 3. 预热 TTL 显式传递（否则 30 分钟预热配 90 秒缓存等于白做）；
 * 4. 单分类失败不中断整体；
 * 5. `DISCOVER_WARM_ENABLED=0` 不启动；
 * 6. 环境变量解析与 clamp、无源时跳过。
 *
 * 上游（aggregate-cache）与源表（source-store）全部 mock，不产生真实网络/磁盘访问。
 */

vi.mock('./aggregate-cache', () => ({ aggregateListCached: vi.fn() }));
vi.mock('./source-store', () => ({ getSources: vi.fn() }));

import { aggregateListCached } from './aggregate-cache';
import { getSources } from './source-store';
import {
  DEFAULT_WARM_CONCURRENCY,
  DEFAULT_WARM_DELAY_SECONDS,
  DEFAULT_WARM_INTERVAL_SECONDS,
  DEFAULT_WARM_PAGES,
  DEFAULT_WARM_TTL_SECONDS,
  LATEST_CATEGORY_ID,
  getWarmSchedulerStats,
  resolveWarmConfig,
  startDiscoverWarmScheduler,
  stopDiscoverWarmScheduler,
  warmDiscoverCache,
} from './warm-discover';

const mockAggregate = vi.mocked(aggregateListCached);
const mockGetSources = vi.mocked(getSources);

/** 一个假源（测试里不会真的发请求） */
const SOURCES = [
  { key: 'a', name: '源A', url: 'https://a.example.com/api.php/provide/vod' },
] as unknown as Awaited<ReturnType<typeof getSources>>['sources'];

/**
 * 预热用的最小成功结果。
 * items 必须非空：预热现在按「真的拿到内容」判定成功（allSettled 下全部超时也会 resolve，
 * 只看「没抛错」会把空结果计成成功）。
 */
const OK_RESULT = {
  items: [{ title: '样例影片', refs: [] }],
  page: 1,
  pageCount: 1,
  cache: { status: 'MISS' as const, ageSeconds: 0, ttlSeconds: 1800, key: 'k' },
} as unknown as Awaited<ReturnType<typeof aggregateListCached>>;

const WARM_ENV_KEYS = [
  'DISCOVER_WARM_ENABLED',
  'DISCOVER_WARM_INTERVAL',
  'DISCOVER_WARM_TTL',
  'DISCOVER_WARM_PAGES',
  'DISCOVER_WARM_CONCURRENCY',
  'DISCOVER_WARM_CATEGORIES',
  'DISCOVER_WARM_DELAY',
] as const;

function clearWarmEnv(): void {
  for (const key of WARM_ENV_KEYS) delete process.env[key];
}

/** 取出所有调用的「业务参数 + 调用选项」，便于断言 */
function callArgs(): Array<{
  categoryId: string;
  page: number;
  noCache: boolean | undefined;
  ttlSeconds: number | undefined;
}> {
  return mockAggregate.mock.calls.map(([, options, callOptions]) => ({
    categoryId: String(options?.categoryId),
    page: Number(options?.page),
    noCache: callOptions?.noCache,
    ttlSeconds: callOptions?.ttlSeconds,
  }));
}

beforeEach(() => {
  clearWarmEnv();
  stopDiscoverWarmScheduler();
  mockAggregate.mockReset();
  mockAggregate.mockResolvedValue(OK_RESULT);
  mockGetSources.mockReset();
  mockGetSources.mockResolvedValue({
    sources: SOURCES,
    origin: 'file',
  } as unknown as Awaited<ReturnType<typeof getSources>>);
});

afterEach(() => {
  stopDiscoverWarmScheduler();
  vi.useRealTimers();
  vi.restoreAllMocks();
  clearWarmEnv();
});

describe('配置解析', () => {
  it('缺省值：30 分钟一轮、TTL 30 分钟、1 页、并发 2、延迟 10 秒、latest + 全部 9 个一级分类', () => {
    const config = resolveWarmConfig({});
    expect(config.enabled).toBe(true);
    expect(config.intervalSeconds).toBe(DEFAULT_WARM_INTERVAL_SECONDS);
    expect(config.ttlSeconds).toBe(DEFAULT_WARM_TTL_SECONDS);
    expect(config.pages).toBe(DEFAULT_WARM_PAGES);
    expect(config.concurrency).toBe(DEFAULT_WARM_CONCURRENCY);
    expect(config.delaySeconds).toBe(DEFAULT_WARM_DELAY_SECONDS);
    // latest 必须在最前面：它是发现页首屏默认视图，此前不在预热范围，首屏永远 MISS
    expect(config.categories).toEqual([
      'latest',
      'movie',
      'tv',
      'variety',
      'anime',
      'short',
      'doc',
      'sports',
      'bl',
      'other',
    ]);
    expect(config.categories).toHaveLength(10);
  });

  it('非法/越界值 clamp 到合法区间', () => {
    const config = resolveWarmConfig({
      DISCOVER_WARM_INTERVAL: '10',
      DISCOVER_WARM_TTL: '5',
      DISCOVER_WARM_PAGES: '99',
      DISCOVER_WARM_CONCURRENCY: '9',
      DISCOVER_WARM_DELAY: '999',
    });
    expect(config.intervalSeconds).toBe(300);
    expect(config.ttlSeconds).toBe(60);
    expect(config.pages).toBe(5);
    expect(config.concurrency).toBe(4);
    expect(config.delaySeconds).toBe(300);

    const upper = resolveWarmConfig({
      DISCOVER_WARM_INTERVAL: '999999',
      DISCOVER_WARM_TTL: '999999',
      DISCOVER_WARM_PAGES: '0',
      DISCOVER_WARM_CONCURRENCY: '0',
    });
    expect(upper.intervalSeconds).toBe(86_400);
    expect(upper.ttlSeconds).toBe(3600);
    expect(upper.pages).toBe(1);
    expect(upper.concurrency).toBe(1);
  });

  it('分类白名单：支持叶子、去重、未知 id 忽略；全未知时回落默认（latest + 9 个一级）', () => {
    expect(resolveWarmConfig({ DISCOVER_WARM_CATEGORIES: 'movie, tv,movie, movie_action' }).categories).toEqual([
      'movie',
      'tv',
      'movie_action',
    ]);
    expect(resolveWarmConfig({ DISCOVER_WARM_CATEGORIES: '不存在的分类' }).categories).toHaveLength(10);
    expect(resolveWarmConfig({ DISCOVER_WARM_CATEGORIES: '不存在的分类' }).categories[0]).toBe('latest');
  });

  it('分类白名单接受 latest（首屏默认视图不是真实分类，必须单独放行）', () => {
    expect(resolveWarmConfig({ DISCOVER_WARM_CATEGORIES: 'latest,movie' }).categories).toEqual([
      'latest',
      'movie',
    ]);
    // 只有 latest 也是合法配置
    expect(resolveWarmConfig({ DISCOVER_WARM_CATEGORIES: 'latest' }).categories).toEqual(['latest']);
  });

  it('DISCOVER_WARM_ENABLED=0 / false / off 视为关闭', () => {
    for (const value of ['0', 'false', 'OFF']) {
      expect(resolveWarmConfig({ DISCOVER_WARM_ENABLED: value }).enabled).toBe(false);
    }
    expect(resolveWarmConfig({ DISCOVER_WARM_ENABLED: '1' }).enabled).toBe(true);
  });
});

describe('定时器', () => {
  it('重复 start 只创建一个 interval（热重载/重复 register 幂等）', () => {
    vi.useFakeTimers();
    process.env.DISCOVER_WARM_DELAY = '300';
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    expect(startDiscoverWarmScheduler()).toBe(true);
    expect(startDiscoverWarmScheduler()).toBe(false);
    expect(startDiscoverWarmScheduler()).toBe(false);

    expect(setIntervalSpy).toHaveBeenCalledTimes(1);
    expect(setIntervalSpy.mock.calls[0][1]).toBe(DEFAULT_WARM_INTERVAL_SECONDS * 1000);
  });

  it('启动延迟到期后执行首轮，之后按间隔重复', async () => {
    vi.useFakeTimers();
    process.env.DISCOVER_WARM_DELAY = '10';
    process.env.DISCOVER_WARM_INTERVAL = '600';
    process.env.DISCOVER_WARM_CATEGORIES = 'movie';
    process.env.DISCOVER_WARM_PAGES = '1';

    startDiscoverWarmScheduler();
    expect(mockAggregate).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10_000);
    expect(mockAggregate).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(600_000);
    expect(mockAggregate).toHaveBeenCalledTimes(2);
  });

  it('DISCOVER_WARM_ENABLED=0 不启动、不预热', async () => {
    vi.useFakeTimers();
    process.env.DISCOVER_WARM_ENABLED = '0';
    process.env.DISCOVER_WARM_DELAY = '0';
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');

    expect(startDiscoverWarmScheduler()).toBe(false);
    expect(setIntervalSpy).not.toHaveBeenCalled();
    expect(getWarmSchedulerStats().enabled).toBe(false);

    await vi.advanceTimersByTimeAsync(24 * 3600 * 1000);
    expect(mockAggregate).not.toHaveBeenCalled();
  });
});

describe('预热执行', () => {
  it('按配置的分类与页数调用，且带 noCache 与预热 TTL', async () => {
    process.env.DISCOVER_WARM_CATEGORIES = 'movie,tv';
    process.env.DISCOVER_WARM_PAGES = '2';
    process.env.DISCOVER_WARM_CONCURRENCY = '1';

    const stats = await warmDiscoverCache();

    expect(mockAggregate).toHaveBeenCalledTimes(4);
    expect(callArgs()).toEqual([
      { categoryId: 'movie', page: 1, noCache: true, ttlSeconds: DEFAULT_WARM_TTL_SECONDS },
      { categoryId: 'movie', page: 2, noCache: true, ttlSeconds: DEFAULT_WARM_TTL_SECONDS },
      { categoryId: 'tv', page: 1, noCache: true, ttlSeconds: DEFAULT_WARM_TTL_SECONDS },
      { categoryId: 'tv', page: 2, noCache: true, ttlSeconds: DEFAULT_WARM_TTL_SECONDS },
    ]);
    expect(stats.lastSuccess).toBe(4);
    expect(stats.lastFailed).toBe(0);
    expect(stats.lastTotal).toBe(4);
    expect(stats.runs).toBe(1);
    expect(stats.lastRunAt).not.toBeNull();
    expect(stats.lastFinishedAt).not.toBeNull();
  });

  it('预热 latest 时不传 categoryId（key 才会折叠成 latest，与首屏请求完全一致）', async () => {
    process.env.DISCOVER_WARM_CATEGORIES = LATEST_CATEGORY_ID;

    const stats = await warmDiscoverCache();

    expect(mockAggregate).toHaveBeenCalledTimes(1);
    const [, options, callOptions] = mockAggregate.mock.calls[0];
    // 关键：不能出现 categoryId 字段（哪怕值是 'latest' 也不行——aggregate-cache 会把它
    // 判成未知分类再折叠，虽然 key 一样，但语义上不该依赖那个兜底）
    expect(options).not.toHaveProperty('categoryId');
    expect(options?.page).toBe(1);
    expect(options?.background).toBe(true);
    expect(callOptions?.noCache).toBe(true);
    expect(callOptions?.ttlSeconds).toBe(DEFAULT_WARM_TTL_SECONDS);
    expect(stats.lastTotal).toBe(1);
    expect(stats.lastSuccess).toBe(1);
  });

  it('默认配置一轮预热 10 个目标（latest + 9 个一级），lastTotal 为 10', async () => {
    const stats = await warmDiscoverCache();

    expect(mockAggregate).toHaveBeenCalledTimes(10);
    expect(stats.lastTotal).toBe(10);
    expect(stats.lastSuccess).toBe(10);
    // 第一个目标是 latest，且不带 categoryId
    expect(mockAggregate.mock.calls[0][1]).not.toHaveProperty('categoryId');
    // 其余 9 个都带真实分类 id
    const withCategory = mockAggregate.mock.calls
      .slice(1)
      .map(([, options]) => String(options?.categoryId));
    expect(withCategory).toEqual([
      'movie',
      'tv',
      'variety',
      'anime',
      'short',
      'doc',
      'sports',
      'bl',
      'other',
    ]);
  });

  it('DISCOVER_WARM_TTL 覆盖传递到 aggregateListCached', async () => {    process.env.DISCOVER_WARM_TTL = '600';
    process.env.DISCOVER_WARM_CATEGORIES = 'movie';
    process.env.DISCOVER_WARM_PAGES = '1';

    await warmDiscoverCache();

    expect(callArgs()).toEqual([
      { categoryId: 'movie', page: 1, noCache: true, ttlSeconds: 600 },
    ]);
    expect(getWarmSchedulerStats().ttlSeconds).toBe(600);
  });

  it('单个分类失败不中断整体，失败数被记录', async () => {
    process.env.DISCOVER_WARM_CATEGORIES = 'movie,tv';
    process.env.DISCOVER_WARM_PAGES = '2';
    process.env.DISCOVER_WARM_CONCURRENCY = '1';

    mockAggregate.mockImplementation(async (_sources, options) => {
      if (options?.categoryId === 'movie') throw new Error('上游超时');
      return OK_RESULT;
    });

    const stats = await warmDiscoverCache();

    expect(mockAggregate).toHaveBeenCalledTimes(4);
    expect(stats.lastSuccess).toBe(2);
    expect(stats.lastFailed).toBe(2);
    expect(stats.lastErrors).toHaveLength(2);
    expect(stats.lastErrors[0]).toContain('movie#1');
    expect(stats.lastErrors[0]).toContain('上游超时');
  });

  it('无源时跳过，不调用上游', async () => {
    mockGetSources.mockResolvedValue({
      sources: [],
      origin: 'file',
    } as unknown as Awaited<ReturnType<typeof getSources>>);

    const stats = await warmDiscoverCache();

    expect(mockAggregate).not.toHaveBeenCalled();
    expect(stats.lastSkippedReason).toBe('no-sources');
    expect(stats.runs).toBe(1);
  });

  it('并发上限生效（分类并发数不超过配置值）', async () => {
    process.env.DISCOVER_WARM_CATEGORIES = 'movie,tv,variety,anime';
    process.env.DISCOVER_WARM_PAGES = '1';
    process.env.DISCOVER_WARM_CONCURRENCY = '2';

    let active = 0;
    let peak = 0;
    mockAggregate.mockImplementation(async () => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      active -= 1;
      return OK_RESULT;
    });

    await warmDiscoverCache();

    expect(mockAggregate).toHaveBeenCalledTimes(4);
    expect(peak).toBeLessThanOrEqual(2);
  });
});
