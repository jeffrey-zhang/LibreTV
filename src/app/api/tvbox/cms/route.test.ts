import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GET } from './route';

/**
 * TVBox 聚合接口（/api/tvbox/cms）回归测试。
 *
 * 覆盖两次现场修复：
 * 1. 搜索兼容：TVBox 搜索发的是 `?wd=老友记&ac=detail`（带 ac=detail、不带 ids），
 *    旧逻辑按 `ac==='detail'` 判定详情 → 返回空列表 → 电视端搜不到。修复后只认 ids。
 *    本文件用「ac=detail&wd=老友记 必须有结果」锁住该修复，防止被改回详情分支。
 * 2. 分类扩展：ac=class 返回 35 个分类；细分分类 t=movie_action 能正常取数。
 *
 * 上游一律 mock fetch，无真实网络；源地址用 .example.com（DNS 解析失败即视为公网放行）。
 */

const TOKEN = 'test-tvbox-token';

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
          { vod_id: 1, vod_name: name, type_name: '动作片' },
          { vod_id: 2, vod_name: `${name}外传`, type_name: '动作片' },
        ],
      });
    }

    return new Response('not found', { status: 404 });
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

/** 设置 DEFAULT_SOURCES（单一源，key=env_0），url 用 .example.com 以通过 SSRF 校验 */
function setSources(url: string): void {
  process.env.DEFAULT_SOURCES = JSON.stringify([{ name: '测试源', url }]);
}

function makeRequest(query: string): Request {
  const qs = query ? `&${query}` : '';
  return new Request(`https://local.test/api/tvbox/cms?t=${encodeURIComponent(TOKEN)}${qs}`);
}

beforeEach(() => {
  // 守卫用 t 参数口令：设置 TVBOX_TOKEN 后 ?t=<TOKEN> 即放行
  process.env.TVBOX_TOKEN = TOKEN;
  setSources('https://cms-tvbox.example.com/api.php');
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.DEFAULT_SOURCES;
  delete process.env.TVBOX_TOKEN;
});

describe('GET /api/tvbox/cms', () => {
  it('ac=class 返回 35 个分类（5 大类 + 30 细分）', async () => {
    installFetchMock();
    const res = await GET(makeRequest('ac=class'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      code: number;
      class: Array<{ type_id: string; type_name: string }>;
      list?: unknown;
    };
    expect(data.code).toBe(1);
    expect(data.class).toHaveLength(35);
    expect(data.class[0]).toEqual({ type_id: 'movie', type_name: '电影' });
    // 纯分类响应不应携带 list
    expect(data.list).toBeUndefined();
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

  it('ac=list&t=movie_action&pg=1 细分分类有结果', async () => {
    installFetchMock();
    const res = await GET(makeRequest('ac=list&t=movie_action&pg=1'));
    expect(res.status).toBe(200);
    const data = (await res.json()) as { code: number; list: Array<{ vod_name: string }> };
    expect(data.code).toBe(1);
    expect(data.list.length).toBeGreaterThan(0);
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
});
