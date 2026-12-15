import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resetAggregateListCacheForTest } from '@/lib/aggregate-cache';
import { resetSourceStoreForTest } from '@/lib/source-store';
import { GET as discoverGET } from '../../discover/list/route';
import { GET } from './route';

/**
 * TVBox 聚合接口（/api/tvbox/cms）回归测试。
 *
 * 覆盖：
 * 1. 搜索兼容：TVBox 搜索发的是 `?wd=老友记&ac=detail`（带 ac=detail、不带 ids），
 *    旧逻辑按 `ac==='detail'` 判定详情 → 返回空列表 → 电视端搜不到。修复后只认 ids。
 *    本文件用「ac=detail&wd=老友记 必须有结果」锁住该修复，防止被改回详情分支。
 * 2. 分类栏口径：默认 ac=class 只返回 9 个一级（TVBox 分类栏只能顶部一字排开，
 *    92 项会拉得很长）；`TVBOX_CLASS_LEAVES=1` 才恢复 92 项全量。
 *    一级分类 t=movie 能取到内容，二级分类 id 即使不在 class 列表里也能直接请求。
 * 3. 源来自服务端配置：浏览器新增源后，同进程下一次请求就能用上。
 * 4. 内容缓存：X-Cache HIT/MISS、ETag、If-None-Match→304、与发现页共享同一份缓存。
 *
 * 上游一律 mock fetch，无真实网络；源地址用 .example.com（DNS 解析失败即视为公网放行）。
 */

const TOKEN = 'test-tvbox-token';

let tmpDir = '';

/** 便于按 URL 分发的 mock 上游 */
function installFetchMock(): ReturnType<typeof vi.fn> {
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = String(input);
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    // class 列表（fetchSourceClasses 用 ac=list）
    if (url.includes('ac=list')) {
      return json({
        code: 1,
        class: [
          { type_id: 1, type_name: '电影' },
          { type_id: 6, type_name: '动作片' },
          { type_id: 13, type_name: '国产剧' },
          { type_id: 20, type_name: '古装仙侠' },
        ],
      });
    }

    // 详情：带 ids
    if (url.includes('ac=videolist') && url.includes('ids=')) {
      return json({
        code: 1,
        list: [
          {
            vod_id: 123,
            vod_name: '老友记',
            type_name: '欧美剧',
            vod_play_url: '第1集$https://cdn.example.com/a.m3u8#第2集$https://cdn.example.com/b.m3u8',
          },
        ],
      });
    }

    // 搜索 / 分类 / 最新：带 wd 或 t 或都不带，统一返回列表
    if (url.includes('ac=videolist')) {
      const search = url.includes('wd=');
      const category = url.includes('t=');
      const name = search ? '老友记' : category ? '动作片影片' : '最新影片';
      return json({
        code: 1,
        pagecount: 1,
        list: [
          { vod_id: 1, vod_name: name, type_name: '动作片', vod_time: '2026-03-09 16:07:09' },
          { vod_id: 2, vod_name: `${name}外传`, type_name: '动作片', vod_time: '2026-03-01 10:00:00' },
        ],
      });
    }

    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** 设置 DEFAULT_SOURCES（单源，key=env_0），url 用 .example.com 以通过 SSRF 校验 */
function setSources(url: string): void {
  process.env.DEFAULT_SOURCES = JSON.stringify([{ name: '测试源', url }]);
}

function makeRequest(query: string): Request {
  const qs = query ? `&${query}` : '';
  return new Request(`https://local.test/api/tvbox/cms?t=${encodeURIComponent(TOKEN)}${qs}`);
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'libretv-tvbox-'));
  // 指向一个不存在的文件：确定性地从 DEFAULT_SOURCES 种子起步（与改造前行为一致）
  process.env.SOURCES_FILE = path.join(tmpDir, 'sources.json');
  // 守卫用 t 参数口令：设置 TVBOX_TOKEN 后 ?t=<TOKEN> 即放行
  process.env.TVBOX_TOKEN = TOKEN;
  setSources('https://cms-tvbox.example.com/api.php');
  delete process.env.TVBOX_CLASS_LEAVES;
  delete process.env.SOURCES_LOCKED;
  delete process.env.DISCOVER_CACHE_TTL;
  delete process.env.PASSWORD;
  delete process.env.DISABLE_AUTH;
  // 默认关闭择优探测：本文件的用例都不测排序，关掉可避免详情分支去拉 m3u8（省几秒）。
  // 需要测排序的用例在自身内部删掉这个开关（见文件末尾的「详情分支按择优排序」）。
  process.env.RANK_ENABLED = '0';
  process.env.RANK_PROBE_BUDGET_MS = '1000';
  // 内容缓存是模块级单例：每个用例从干净状态起步
  resetAggregateListCacheForTest();
  resetSourceStoreForTest();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  resetSourceStoreForTest();
  resetAggregateListCacheForTest();
  delete process.env.SOURCES_FILE;
  delete process.env.DEFAULT_SOURCES;
  delete process.env.TVBOX_TOKEN;
  delete process.env.TVBOX_CLASS_LEAVES;
  delete process.env.DISCOVER_CACHE_TTL;
  delete process.env.PASSWORD;
  delete process.env.DISABLE_AUTH;
  delete process.env.RANK_ENABLED;
  delete process.env.RANK_PROBE_BUDGET_MS;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('GET /api/tvbox/cms', () => {
  it('ac=class 默认只返回 9 个一级分类（电视端分类栏一行放得下）', async () => {
    installFetchMock();
    const res = await GET(makeRequest('ac=class'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      code: number;
      class: Array<{ type_id: string; type_name: string }>;
      list?: unknown;
    };
    expect(data.code).toBe(1);
    expect(data.class).toHaveLength(9);
    expect(data.class.map((c) => c.type_id)).toEqual([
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
    expect(data.class[0]).toEqual({ type_id: 'movie', type_name: '电影' });
    // 二级分类（叶子）默认不下发：TVBox 没有一级/二级折叠菜单
    expect(data.class.some((c) => c.type_id === 'movie_action')).toBe(false);
    // 纯分类响应不应携带 list
    expect(data.list).toBeUndefined();
  });

  it('TVBOX_CLASS_LEAVES=1 时恢复 92 项全量（9 一级 + 83 可见叶），含耽美但不含「耽美·精选」', async () => {
    process.env.TVBOX_CLASS_LEAVES = '1';
    installFetchMock();
    const res = await GET(makeRequest('ac=class'));
    const data = (await res.json()) as {
      code: number;
      class: Array<{ type_id: string; type_name: string }>;
      list?: unknown;
    };
    expect(data.code).toBe(1);
    expect(data.class).toHaveLength(92);
    expect(data.class[0]).toEqual({ type_id: 'movie', type_name: '电影' });
    expect(data.class[1]).toEqual({ type_id: 'movie_action', type_name: '电影·动作片' });
    expect(data.class).toContainEqual({ type_id: 'bl', type_name: '耽美' });
    expect(data.class.map((c) => c.type_name)).not.toContain('耽美·精选');
    // 纯分类响应不应携带 list
    expect(data.list).toBeUndefined();
  });

  it.each(['0', '', 'true', 'yes', ' 1', '2'])(
    'TVBOX_CLASS_LEAVES=%j 等非字面量 1 的取值回落默认 9 项（门禁是 === "1"，不是 !== "0"）',
    async (value) => {
      process.env.TVBOX_CLASS_LEAVES = value;
      installFetchMock();
      const res = await GET(makeRequest('ac=class'));
      const data = (await res.json()) as {
        class: Array<{ type_id: string }>;
        total: number;
      };
      expect(data.class).toHaveLength(9);
      expect(data.total).toBe(9);
    }
  );

  it('列表响应的 class 字段默认也是 9 个一级，TVBOX_CLASS_LEAVES=1 时 92 项', async () => {
    installFetchMock();
    const res = await GET(makeRequest('ac=list&t=movie&pg=1'));
    const data = (await res.json()) as {
      code: number;
      class: Array<{ type_id: string; type_name: string }>;
      list: Array<{ vod_name: string }>;
    };
    expect(data.code).toBe(1);
    expect(data.class).toHaveLength(9);
    expect(data.class.map((c) => c.type_id)).toEqual([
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
    expect(data.list.length).toBeGreaterThan(0);

    // 同一进程内切换开关（不重启）即恢复全量：classList() 每次请求都读 env
    process.env.TVBOX_CLASS_LEAVES = '1';
    const full = await GET(makeRequest('ac=list&t=tv&pg=1'));
    const fullData = (await full.json()) as {
      class: Array<{ type_id: string; type_name: string }>;
    };
    expect(fullData.class).toHaveLength(92);
  });

  it('ac=detail&wd=老友记 走搜索分支（核心修复：必须有结果，不能返回空）', async () => {
    const fetchSpy = installFetchMock();
    // 这是现场 TVBox 真实发出的搜索请求形态：带 ac=detail、不带 ids
    const res = await GET(makeRequest('ac=detail&wd=老友记'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      code: number;
      list: Array<{ vod_name: string }>;
      class?: unknown[];
    };
    expect(data.code).toBe(1);
    // 修复前会进详情分支返回空列表；这里必须非空
    expect(data.list.length).toBeGreaterThan(0);
    expect(data.list[0].vod_name).toContain('老友记');
    // 搜索请求应携带 wd，且不应被当成详情（不发 ids）
    const calledUrls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(calledUrls.some((u) => u.includes('wd=') && !u.includes('ids='))).toBe(true);
    expect(calledUrls.some((u) => u.includes('ids='))).toBe(false);
  });

  it('ac=list&t=movie_action&pg=1 二级分类有结果（即使该 id 不在默认 class 列表里）', async () => {
    installFetchMock();
    const res = await GET(makeRequest('ac=list&t=movie_action&pg=1'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      code: number;
      list: Array<{ vod_name: string }>;
      class: Array<{ type_id: string }>;
    };
    expect(data.code).toBe(1);
    // 分类栏默认不下发叶子，但直接按叶子 id 请求仍然能取到内容（老配置/直达链接不失效）
    expect(data.class.some((c) => c.type_id === 'movie_action')).toBe(false);
    expect(data.list.length).toBeGreaterThan(0);
  });

  it('ac=list&t=movie&pg=1 一级分类有结果（展开叶子后取数）', async () => {
    const fetchSpy = installFetchMock();
    const res = await GET(makeRequest('ac=list&t=movie&pg=1'));
    const data = (await res.json()) as { code: number; list: Array<{ vod_name: string }> };
    expect(data.code).toBe(1);
    expect(data.list.length).toBeGreaterThan(0);
    // 必须真的带上了分类 t（而不是退化成「最新」）
    const calledUrls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(calledUrls.some((u) => u.includes('ac=videolist') && /[?&]t=\d/.test(u))).toBe(true);
  });

  it('t=bl 走目录型分类，返回耽美目录数据', async () => {
    const fetchSpy = installFetchMock();
    const res = await GET(makeRequest('ac=list&t=bl&pg=1'));
    const data = (await res.json()) as { code: number; list: Array<{ vod_name: string }> };
    expect(data.code).toBe(1);
    expect(data.list.length).toBeGreaterThan(0);
    // 目录型不查采集站
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('ac=detail&ids=<真实id> 返回非空 vod_play_url 与 vod_play_from', async () => {
    installFetchMock();
    // env_0 是单源时的 sourceKey；id 编码格式为 `sourceKey-vodId`
    const res = await GET(makeRequest('ac=detail&ids=env_0-123'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      code: number;
      list: Array<{ vod_play_from: string; vod_play_url: string }>;
    };
    expect(data.code).toBe(1);
    expect(data.list).toHaveLength(1);
    expect(data.list[0].vod_play_from).not.toBe('');
    expect(data.list[0].vod_play_url).not.toBe('');
  });

  it('ac=detail 无 ids、无 wd 时落到「最新」列表而非空详情', async () => {
    installFetchMock();
    const res = await GET(makeRequest('ac=detail'));
    const data = (await res.json()) as { code: number; list: Array<{ vod_name: string }> };
    expect(data.code).toBe(1);
    expect(data.list.length).toBeGreaterThan(0);
  });

  it('h 参数透传到上游', async () => {
    const fetchSpy = installFetchMock();
    await GET(makeRequest('ac=list&t=movie_action&h=24'));
    const calledUrls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(calledUrls.some((u) => u.includes('h=24'))).toBe(true);
  });

  it('浏览器新增源后无需重启：下一次分类请求就会用到新源', async () => {
    const { addSource } = await import('@/lib/source-store');
    const added = await addSource({ name: '新加的源', url: 'https://newly-added.example.com/api.php' });
    const fetchSpy = installFetchMock();
    await GET(makeRequest('ac=list&t=movie_action&pg=1'));
    const calledUrls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(calledUrls.some((u) => u.includes('newly-added.example.com'))).toBe(true);
    // 新源的 key 会出现在聚合后的 vod_id 里
    const res = await GET(makeRequest('ac=list&t=movie_action&pg=1'));
    const data = (await res.json()) as { list: Array<{ vod_id: string }> };
    expect(data.list.some((item) => item.vod_id.includes(added.key))).toBe(true);
  });
});

describe('GET /api/tvbox/cms 详情分支按择优排序', () => {
  /** 双源 + 按源域名返回不同清晰度的 m3u8（不碰真实网络） */
  function installRankingMock(heights: Record<string, number>) {
    const fn = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const json = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (url.includes('ac=videolist') && url.includes('ids=')) {
        // 每个源返回自己域名下的分集地址，探测结果才能分别落到各自源上
        const host = new URL(url).hostname;
        return json({
          code: 1,
          list: [
            {
              vod_id: 123,
              vod_name: '测试片',
              vod_play_url: `第1集$https://cdn.example.com/${host}/1.m3u8`,
            },
          ],
        });
      }
      if (url.endsWith('.m3u8')) {
        // 源域名放在路径里（cdn 域名是共用的），据此区分不同源的清晰度
        const key = new URL(url).pathname.split('/').filter(Boolean)[0];
        const height = heights[key];
        if (!height) return new Response('nope', { status: 404 });
        return new Response(
          `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x${height}\nindex.m3u8\n`
        );
      }
      return new Response('not found', { status: 404 });
    });
    vi.stubGlobal('fetch', fn);
    return fn;
  }

  const TWO_SOURCES = JSON.stringify([
    { name: 'A源', url: 'https://a-rank.example.com/api.php' },
    { name: 'B源', url: 'https://b-rank.example.com/api.php' },
  ]);

  it('vod_play_from 第一项是最高清晰度的源，且 $$$ / # / 第N集$ 格式不变', async () => {
    process.env.DEFAULT_SOURCES = TWO_SOURCES;
    delete process.env.RANK_ENABLED;
    installRankingMock({ 'a-rank.example.com': 480, 'b-rank.example.com': 1080 });

    const res = await GET(makeRequest('ac=detail&ids=env_0-123~env_1-123'));
    const data = (await res.json()) as {
      list: Array<{ vod_play_from: string; vod_play_url: string }>;
    };
    const vod = data.list[0];

    expect(vod.vod_play_from.split('$$$')).toEqual(['B源', 'A源']);
    const lines = vod.vod_play_url.split('$$$');
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^第1集\$https:\/\/local\.test\/api\/tvbox\/play\?u=/);
    // 不可用源仍在线路列表里（这里是两条都可用，只锁数量与格式）
    expect(lines[1]).toContain('a-rank.example.com');
  });

  it('RANK_ENABLED=0 时保持详情原始顺序且不探测', async () => {
    process.env.DEFAULT_SOURCES = TWO_SOURCES;
    process.env.RANK_ENABLED = '0';
    const fetchSpy = installRankingMock({ 'a-rank.example.com': 480, 'b-rank.example.com': 1080 });

    const res = await GET(makeRequest('ac=detail&ids=env_0-123~env_1-123'));
    const data = (await res.json()) as { list: Array<{ vod_play_from: string }> };

    expect(data.list[0].vod_play_from.split('$$$')).toEqual(['A源', 'B源']);
    const calledUrls = fetchSpy.mock.calls.map((call) => String(call[0]));
    expect(calledUrls.some((url) => url.endsWith('.m3u8'))).toBe(false);
  });
});

describe('GET /api/tvbox/cms 内容缓存', () => {
  it('分类请求第一次 MISS，第二次 HIT 且不再打上游', async () => {
    const fetchSpy = installFetchMock();
    const first = await GET(makeRequest('ac=list&t=movie&pg=1'));
    expect(first.status).toBe(200);
    expect(first.headers.get('x-cache')).toBe('MISS');
    expect(first.headers.get('cache-control')).toBe(
      'public, max-age=90, stale-while-revalidate=180'
    );
    expect(first.headers.get('etag')).toMatch(/^"[0-9a-f]{16}"$/);
    const callsAfterFirst = fetchSpy.mock.calls.length;

    const second = await GET(makeRequest('ac=list&t=movie&pg=1'));
    expect(second.headers.get('x-cache')).toBe('HIT');
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
    expect(await second.json()).toEqual(await first.json());
  });

  it('If-None-Match 匹配 → 304 且无 body', async () => {
    installFetchMock();
    const first = await GET(makeRequest('ac=list&t=movie&pg=1'));
    const etag = first.headers.get('etag') as string;
    expect(etag).toBeTruthy();

    const second = await GET(
      new Request(
        `https://local.test/api/tvbox/cms?t=${encodeURIComponent(TOKEN)}&ac=list&t=movie&pg=1`,
        { headers: { 'if-none-match': etag } }
      )
    );
    expect(second.status).toBe(304);
    expect(await second.text()).toBe('');
  });

  it('与发现页共享同一份缓存：发现页先取，TVBox 直接 HIT', async () => {
    const fetchSpy = installFetchMock();
    // 发现页：/api/discover/list?cat=movie&pg=1
    const discover = await discoverGET(new Request('https://local.test/api/discover/list?cat=movie&pg=1'));
    expect(discover.headers.get('x-cache')).toBe('MISS');
    const callsAfterDiscover = fetchSpy.mock.calls.length;

    // TVBox：同分类同页 → 必须命中同一份（一个上游请求都不发）
    const cms = await GET(makeRequest('ac=list&t=movie&pg=1'));
    expect(cms.headers.get('x-cache')).toBe('HIT');
    expect(fetchSpy.mock.calls.length).toBe(callsAfterDiscover);

    // 内容也一致（同样的条目顺序与标题）
    const discoverBody = (await discover.json()) as { items: Array<{ name: string }> };
    const cmsBody = (await cms.json()) as { list: Array<{ vod_name: string }> };
    expect(cmsBody.list.map((item) => item.vod_name)).toEqual(
      discoverBody.items.map((item) => item.name)
    );
  });

  it('?nocache=1 强制回源（MISS）', async () => {
    const fetchSpy = installFetchMock();
    await GET(makeRequest('ac=list&t=movie&pg=1'));
    const callsAfterFirst = fetchSpy.mock.calls.length;
    const forced = await GET(makeRequest('ac=list&t=movie&pg=1&nocache=1'));
    expect(forced.headers.get('x-cache')).toBe('MISS');
    expect(fetchSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('搜索请求同样走缓存（同 wd 第二次命中）', async () => {
    const fetchSpy = installFetchMock();
    await GET(makeRequest('ac=detail&wd=老友记'));
    const callsAfterFirst = fetchSpy.mock.calls.length;
    const second = await GET(makeRequest('ac=detail&wd=老友记'));
    expect(second.headers.get('x-cache')).toBe('HIT');
    expect(fetchSpy.mock.calls.length).toBe(callsAfterFirst);
  });

  it('详情请求不缓存（保持实时）', async () => {
    installFetchMock();
    const first = await GET(makeRequest('ac=detail&ids=env_0-123'));
    expect(first.headers.get('x-cache')).toBeNull();
    expect(first.headers.get('cache-control')).toBeNull();
  });

  it('ac=class 分类清单是静态常量，不参与内容缓存', async () => {
    installFetchMock();
    const res = await GET(makeRequest('ac=class'));
    expect(res.headers.get('x-cache')).toBeNull();
  });

  it('配了口令且未关鉴权时用 private + Vary: Cookie（共享缓存不得跨客户端复用）', async () => {
    process.env.PASSWORD = 'secret-pw';
    delete process.env.TVBOX_TOKEN;
    installFetchMock();
    const res = await GET(
      new Request('https://local.test/api/tvbox/cms?t=secret-pw&ac=list&t=movie&pg=1')
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe(
      'private, max-age=90, stale-while-revalidate=180'
    );
    expect(res.headers.get('vary')).toBe('Cookie');
  });

  it('DISABLE_AUTH=1（免密形态）时仍是 public', async () => {
    process.env.PASSWORD = 'secret-pw';
    process.env.DISABLE_AUTH = '1';
    installFetchMock();
    const res = await GET(makeRequest('ac=list&t=movie&pg=1'));
    expect(res.headers.get('cache-control')).toBe(
      'public, max-age=90, stale-while-revalidate=180'
    );
    expect(res.headers.get('vary')).toBeNull();
  });
});
