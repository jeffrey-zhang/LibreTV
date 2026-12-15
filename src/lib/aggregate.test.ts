import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AGGREGATED_CATEGORIES,
  MAX_CATEGORY_LEAVES,
  TVBOX_CATEGORIES,
  aggregateList,
  checkSourceUrlAllowed,
  parseSourceClasses,
  resolveCategoryTypeIds,
  type SourceClass,
} from './aggregate';
import type { SourceConfig } from './types';

/**
 * 聚合层单测。
 *
 * 分类解析从「35 条 include/exclude 正则」改为「categories.ts 的中文名精确匹配」，
 * 一级分类还要「展开全部叶子 + 按页轮转取 3 个」，本文件把这些新语义全部锁住：
 * 精确匹配、轮转窗口、目录型分类（耽美）、时间排序、h 透传。
 */

/** 从 {typeId: typeName} 便捷构造 class 数组 */
function classes(map: Record<string, string>): SourceClass[] {
  return Object.entries(map).map(([typeId, typeName]) => ({ typeId, typeName }));
}

/** 一个 6 个电影叶子的站（用于验证轮转窗口） */
const MOVIE_CLASSES = classes({
  '1': '动作片',
  '2': '喜剧片',
  '3': '爱情片',
  '4': '科幻片',
  '5': '恐怖片',
  '6': '剧情片',
});

function source(key: string, host: string): SourceConfig {
  return { key, name: key, url: `https://${host}.example.com/api.php/provide/vod` };
}

describe('parseSourceClasses', () => {
  it('解析标准 class 数组（type_id 为数字）', () => {
    const data = {
      class: [
        { type_id: 1, type_name: '电影' },
        { type_id: 2, type_name: '电视剧' },
      ],
    };
    expect(parseSourceClasses(data)).toEqual([
      { typeId: '1', typeName: '电影' },
      { typeId: '2', typeName: '电视剧' },
    ]);
  });

  it('兼容 typeId / typeName 别名', () => {
    expect(parseSourceClasses({ class: [{ typeId: '7', typeName: '电影' }] })).toEqual([
      { typeId: '7', typeName: '电影' },
    ]);
  });

  it('缺少 class 或非法项时安全降级', () => {
    expect(parseSourceClasses(null)).toEqual([]);
    expect(parseSourceClasses({})).toEqual([]);
    expect(parseSourceClasses({ class: 'oops' })).toEqual([]);
    expect(
      parseSourceClasses({
        class: [null, {}, { type_id: 3 }, { type_id: 4, type_name: '  ' }, { type_id: 5, type_name: '动作片' }],
      })
    ).toEqual([{ typeId: '5', typeName: '动作片' }]);
  });
});

describe('分类清单（9 组 / 84 叶 = 92 项）', () => {
  it('AGGREGATED_CATEGORIES 与 TVBOX_CATEGORIES 是同一份 92 项', () => {
    expect(AGGREGATED_CATEGORIES).toHaveLength(92);
    expect(AGGREGATED_CATEGORIES).toBe(TVBOX_CATEGORIES);
  });

  it('9 个一级按 movie→…→other 顺序出现，名称为短名', () => {
    const ids = AGGREGATED_CATEGORIES.map((c) => c.id);
    const mainIds = ['movie', 'tv', 'variety', 'anime', 'short', 'doc', 'sports', 'bl', 'other'];
    const positions = mainIds.map((id) => ids.indexOf(id));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    const nameOf = new Map(AGGREGATED_CATEGORIES.map((c) => [c.id, c.name]));
    expect(mainIds.map((id) => nameOf.get(id))).toEqual([
      '电影',
      '电视剧',
      '综艺',
      '动漫',
      '短剧',
      '纪录片',
      '体育',
      '耽美',
      '其他',
    ]);
  });

  it('分类 id 与展示名唯一', () => {
    const ids = AGGREGATED_CATEGORIES.map((c) => c.id);
    const names = AGGREGATED_CATEGORIES.map((c) => c.name);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('resolveCategoryTypeIds：二级分类精确匹配', () => {
  it('movie_action 只命中「动作片」', () => {
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, 'movie_action')).toEqual(['1']);
  });

  it('站内没有该分类时返回空数组（调用方跳过该站，绝不用错误 t）', () => {
    expect(resolveCategoryTypeIds(classes({ '1': '综艺', '2': '短剧' }), 'movie_action')).toEqual([]);
  });

  it('精确名不会串味：古装片 ≠ 古装仙侠、短片 ≠ 短剧、电影解说 ≠ 电影', () => {
    const cs = classes({ '1': '古装仙侠', '2': '短片', '3': '电影解说', '4': '古装片' });
    expect(resolveCategoryTypeIds(cs, 'movie_costume')).toEqual(['4']);
    expect(resolveCategoryTypeIds(cs, 'movie_shortfilm')).toEqual(['2']);
    expect(resolveCategoryTypeIds(cs, 'movie_general')).toEqual([]);
    expect(resolveCategoryTypeIds(cs, 'other_explain')).toEqual(['3']);
  });

  it('敏感分类照常解析（只标记不过滤）', () => {
    const cs = classes({ '1': '伦理片', '2': '里番动漫', '3': '擦边短剧' });
    expect(resolveCategoryTypeIds(cs, 'movie_ethics')).toEqual(['1']);
    expect(resolveCategoryTypeIds(cs, 'anime_hentai')).toEqual(['2']);
    expect(resolveCategoryTypeIds(cs, 'short_edge')).toEqual(['3']);
  });

  it('同义写法（家庭片 / 家庭篇）各自独立命中', () => {
    const cs = classes({ '1': '家庭片', '2': '家庭篇' });
    expect(resolveCategoryTypeIds(cs, 'movie_family')).toEqual(['1']);
    expect(resolveCategoryTypeIds(cs, 'movie_family_alt')).toEqual(['2']);
  });
});

describe('resolveCategoryTypeIds：一级分类轮转窗口', () => {
  it('第一页取前 3 个叶子，第二页取接下来 3 个，第三页回卷', () => {
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, 'movie', { page: 1 })).toEqual(['1', '2', '3']);
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, 'movie', { page: 2 })).toEqual(['4', '5', '6']);
    // 6 个叶子、窗口 3：第 3 页 start = 6 % 6 = 0，回到开头
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, 'movie', { page: 3 })).toEqual(['1', '2', '3']);
  });

  it('叶子数不足窗口时全量返回', () => {
    const cs = classes({ '1': '纪录片', '2': '记录片' });
    expect(resolveCategoryTypeIds(cs, 'doc')).toEqual(['1', '2']);
  });

  it('每个站最多返回 MAX_CATEGORY_LEAVES 个', () => {
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, 'movie')).toHaveLength(MAX_CATEGORY_LEAVES);
  });

  it('「短剧」父分类为空也能通过其叶子取到内容（回归 D3）', () => {
    // 采集站常见形态：有「短剧」这个父分类但返回 0 条，内容都在叶子分类里
    const cs = classes({
      '31': '短剧',
      '41': '古装仙侠',
      '42': '现代都市',
      '43': '反转爽剧',
    });
    const page1 = resolveCategoryTypeIds(cs, 'short', { page: 1 });
    expect(page1).toContain('41');
    expect(page1).toHaveLength(3);
    // 「短剧」父分类本身仍然会被命中，但它只是众多叶子之一，不会独占整页
    const all = resolveCategoryTypeIds(cs, 'short', { page: 1, max: 10 });
    expect(all).toEqual(['31', '41', '42', '43']);
  });

  it('跨叶子去重：两个叶子命中同一个 type_id 只取一次', () => {
    // 「电影」与「电影片」都只有一条 class 时不会重复
    const cs = classes({ '7': '电影' });
    expect(resolveCategoryTypeIds(cs, 'movie', { page: 1, max: 10 })).toEqual(['7']);
  });

  it('未知分类返回空数组', () => {
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, 'unknown')).toEqual([]);
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, '')).toEqual([]);
  });
});

describe('resolveCategoryTypeIds：目录型分类', () => {
  it('bl 与 bl_pick 都返回空数组（不走采集站 class）', () => {
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, 'bl')).toEqual([]);
    expect(resolveCategoryTypeIds(MOVIE_CLASSES, 'bl_pick')).toEqual([]);
  });
});

/** 安装 mock fetch：按 URL 分发 class / 列表 / 搜索 / 详情 */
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
          { type_id: 5, type_name: '恐怖片' },
          { type_id: 6, type_name: '剧情片' },
        ],
      });
    }
    if (url.includes('ac=videolist')) {
      const t = /[?&]t=(\d+)/.exec(url)?.[1];
      const wd = /[?&]wd=([^&]*)/.exec(url)?.[1];
      const name = t ? `分类${t}影片` : wd ? decodeURIComponent(wd) : '最新影片';
      return json({
        code: 1,
        pagecount: 3,
        list: [
          { vod_id: `${t || 'x'}1`, vod_name: name, vod_time: '2026-03-09 16:07:09', type_name: '动作片' },
          { vod_id: `${t || 'x'}2`, vod_name: `${name}外传`, vod_time: '2026-03-01 10:00:00' },
        ],
      });
    }
    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.SOURCES_ALLOW_PRIVATE;
});

describe('aggregateList', () => {
  it('一级分类：按页轮转取叶子，两页内容不重复', async () => {
    installFetchMock();
    const sources = [source('env_0', 'agg-movie')];
    const page1 = await aggregateList(sources, { categoryId: 'movie', page: 1 });
    const page2 = await aggregateList(sources, { categoryId: 'movie', page: 2 });
    expect(page1.items.length).toBeGreaterThan(0);
    expect(page2.items.length).toBeGreaterThan(0);
    const names1 = new Set(page1.items.map((i) => i.title));
    const names2 = page2.items.map((i) => i.title);
    expect(names2.some((name) => names1.has(name))).toBe(false);
  });

  it('分类请求携带上游 t 与 pg，并按 vod_time 倒序', async () => {
    const fetchSpy = installFetchMock();
    const sources = [source('env_0', 'agg-sort')];
    const result = await aggregateList(sources, { categoryId: 'movie_action', page: 1 });
    const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(urls.some((u) => u.includes('ac=videolist') && u.includes('t=1') && u.includes('pg=1'))).toBe(true);
    // 2026-03-09 的那条排在 2026-03-01 之前
    expect(result.items[0].time).toBe('2026-03-09 16:07:09');
    expect(result.items[0].time! >= result.items[1].time!).toBe(true);
  });

  it('h 参数透传到上游查询串', async () => {
    const fetchSpy = installFetchMock();
    const sources = [source('env_0', 'agg-hours')];
    await aggregateList(sources, { categoryId: 'movie_action', page: 1, h: 24 });
    const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(urls.some((u) => u.includes('h=24'))).toBe(true);
  });

  it('搜索：原样转发 wd，不做本地过滤', async () => {
    const fetchSpy = installFetchMock();
    const sources = [source('env_0', 'agg-search')];
    const result = await aggregateList(sources, { wd: '老友记', page: 1 });
    const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(urls.some((u) => u.includes('wd=') && !u.includes('ids='))).toBe(true);
    expect(result.items.length).toBeGreaterThan(0);
  });

  it('无分类无搜索：取各站最新', async () => {
    installFetchMock();
    const sources = [source('env_0', 'agg-latest')];
    const result = await aggregateList(sources, { page: 1 });
    expect(result.items.length).toBeGreaterThan(0);
  });

  it('目录型分类 bl：读 bl-catalog.json 分页返回，refs 可直接播放', async () => {
    // 目录分支不访问网络
    const fetchSpy = installFetchMock();
    const result = await aggregateList([source('env_0', 'agg-bl')], { categoryId: 'bl', page: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(result.items.length).toBeGreaterThan(0);
    expect(result.page).toBe(1);
    expect(result.pageCount).toBeGreaterThanOrEqual(1);
    const first = result.items[0];
    expect(first.refs).toHaveLength(1);
    expect(first.refs[0].sourceKey).not.toBe('');
    expect(first.refs[0].vodId).not.toBe('');
    // 目录条目按 time 倒序
    const times = result.items.map((i) => i.time || '');
    expect([...times].sort((a, b) => b.localeCompare(a))).toEqual(times);
  });

  it('目录型分类 bl_pick 与 bl 等价', async () => {
    const byGroup = await aggregateList([], { categoryId: 'bl', page: 1 });
    const byLeaf = await aggregateList([], { categoryId: 'bl_pick', page: 1 });
    expect(byLeaf.items.map((i) => i.title)).toEqual(byGroup.items.map((i) => i.title));
  });

  it('目录型年份筛选只保留该年', async () => {
    const all = await aggregateList([], { categoryId: 'bl', page: 1 });
    const year = all.items.find((i) => i.year)?.year;
    expect(year).toBeTruthy();
    const filtered = await aggregateList([], { categoryId: 'bl', page: 1, year });
    expect(filtered.items.length).toBeGreaterThan(0);
    expect(filtered.items.every((i) => i.year === year)).toBe(true);
  });

  it('未知分类视为最新，不会把非法 t 透传给采集站', async () => {
    const fetchSpy = installFetchMock();
    await aggregateList([source('env_0', 'agg-unknown')], { categoryId: 'nope', page: 1 });
    const urls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(urls.some((u) => u.includes('t=nope'))).toBe(false);
  });
});

describe('checkSourceUrlAllowed', () => {
  it('默认走严格口径：内网地址被拒绝', async () => {
    const verdict = await checkSourceUrlAllowed('http://127.0.0.1:8080/api.php');
    expect(verdict.ok).toBe(false);
  });

  it('SOURCES_ALLOW_PRIVATE=1 时只校验协议，放行内网', async () => {
    process.env.SOURCES_ALLOW_PRIVATE = '1';
    expect((await checkSourceUrlAllowed('http://192.168.1.9:8080/api.php')).ok).toBe(true);
    expect((await checkSourceUrlAllowed('ftp://192.168.1.9/api.php')).ok).toBe(false);
    expect((await checkSourceUrlAllowed('not-a-url')).ok).toBe(false);
  });
});

/**
 * 软死线部分结果（C8）。
 *
 * `SOFT_DEADLINE_MS` 是模块加载时求值的常量，所以这里必须 `vi.resetModules()` 后
 * 重新 import 才能改到它——不能在测试里改 env 了事（那样改了也不生效）。
 *
 * 场景：2 个快源（各返回 3 个叶子 × 2 条 = 6 条，合计 12 条 ≥ MIN_EARLY_ITEMS）
 * + 1 个永不返回的慢源。软死线到点时快源内容已够，`all` 仍未完成 → partial === true。
 */
describe('aggregateList · 软死线部分结果', () => {
  afterEach(() => {
    delete process.env.AGGREGATE_SOFT_DEADLINE_MS;
    vi.resetModules();
    vi.unstubAllGlobals();
  });

  /**
   * 快源立刻返回；慢源在 `slowMs` 后返回。
   *
   * `slowMs` 不传（默认）时慢源**永不 resolve**，用于「所有源都及时完成」那条用例
   * ——那里慢源不参与，行为等价。
   */
  function installDeadlineMock(slowMs?: number): void {
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('dl-slow')) {
          // 软死线到点时仍未完成；信号中止这里不模拟，结果本来就没人读
          if (slowMs === undefined) return new Promise<Response>(() => {});
          return new Promise<Response>((resolve) => {
            setTimeout(
              () => resolve(json({ code: 1, pagecount: 1, list: [] })),
              slowMs
            );
          });
        }
        if (url.includes('ac=list')) {
          return Promise.resolve(
            json({
              code: 1,
              class: [
                { type_id: 1, type_name: '动作片' },
                { type_id: 2, type_name: '喜剧片' },
                { type_id: 3, type_name: '爱情片' },
                { type_id: 4, type_name: '科幻片' },
                { type_id: 5, type_name: '恐怖片' },
                { type_id: 6, type_name: '剧情片' },
              ],
            })
          );
        }
        // 每个叶子 2 条 → 每站 3 个叶子 × 2 = 6 条；标题带上站点前缀避免跨站合并
        const host = /\/\/([^./]+)\./.exec(url)?.[1] ?? 'x';
        const t = /[?&]t=(\d+)/.exec(url)?.[1] ?? '0';
        return Promise.resolve(
          json({
            code: 1,
            pagecount: 3,
            list: [
              { vod_id: `${t}1`, vod_name: `${host}-分类${t}甲`, vod_time: '2026-03-09 16:07:09' },
              { vod_id: `${t}2`, vod_name: `${host}-分类${t}乙`, vod_time: '2026-03-01 10:00:00' },
            ],
          })
        );
      })
    );
  }

  it('软死线到点且源慢 → partial === true', async () => {
    // 软死线不能贴着「快源跑完」的时间设，否则这条用例会因为宿主机抖动而假失败。
    //
    // 为什么是 1000ms 而不是 150ms：快源虽然是 mock（纯 promise），但在 72 个测试文件
    // 并跑时实测要 44~149ms 才能攒够 MIN_EARLY_ITEMS=12 条——原来的 150ms 死线与这个
    // 区间几乎重合，于是死线先到、此时 collectedItems 还是 0，aggregateList 会走
    // 「到点但内容太少 → await all」那条分支；而这里的慢源是**永不 resolve** 的
    // `new Promise(() => {})`，`await all` 于是永远不返回，用例以「Test timed out in
    // 5000ms」收场（实测整文件跑 10 次挂 1 次、单跑 25 次全过）。
    // 生产环境不存在这个悬挂：每个源的 fetch 都带 timeoutMs（见 aggregate.ts 的
    // fetchUpstream 调用），`all` 一定会 settle。所以这是用例的时间余量问题，不是产品缺陷。
    //
    // 1000ms 相对实测上界（149ms）留了约 6.7 倍余量；慢源改成「4s 后 resolve」而不是
    // 永不 resolve，这样万一死线还是被抢跑了，得到的是「partial 应为 true 实为
    // undefined」的明确断言失败（约 4s），而不是一个看不出原因的 5s 超时。
    const SOFT_DEADLINE_MS = 1000;
    const SLOW_SOURCE_MS = 4000;
    process.env.AGGREGATE_SOFT_DEADLINE_MS = String(SOFT_DEADLINE_MS);
    installDeadlineMock(SLOW_SOURCE_MS);
    vi.resetModules();
    const fresh = await import('./aggregate');
    const sources = [
      source('env_0', 'dl-fast1'),
      source('env_1', 'dl-fast2'),
      source('env_2', 'dl-slow'),
    ];

    const result = await fresh.aggregateList(sources, { categoryId: 'movie', page: 1 });
    expect(result.partial).toBe(true);
    // 快源的内容必须已经在结果里（部分结果而不是空结果）
    expect(result.items.length).toBeGreaterThanOrEqual(12);
    expect(result.items.some((item) => item.title.startsWith('dl-fast1'))).toBe(true);
  }, 20_000);

  it('所有源都及时完成时 partial 省略（不影响正常路径）', async () => {
    process.env.AGGREGATE_SOFT_DEADLINE_MS = '5000';
    installDeadlineMock();
    vi.resetModules();
    const fresh = await import('./aggregate');

    const result = await fresh.aggregateList([source('env_0', 'dl-fast3')], {
      categoryId: 'movie',
      page: 1,
    });
    expect(result.partial).toBeUndefined();
    expect(result.items.length).toBeGreaterThan(0);
  });
});
