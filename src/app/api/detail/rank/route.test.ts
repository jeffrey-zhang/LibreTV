import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * /api/detail/rank 路由测试。
 *
 * 只测路由自己的职责：参数校验、源过滤、无源降级、RANK_ENABLED 开关、
 * 以及「排序结果确实按清晰度输出」。上游全部打桩——真实采集站在单测里不可复现。
 */

const mocks = vi.hoisted(() => ({
  getSources: vi.fn(),
  aggregateDetail: vi.fn(),
  aggregateList: vi.fn(),
  decodeAggregatedId: vi.fn((id: string) =>
    id
      .split('~')
      .map((part) => {
        const at = part.lastIndexOf('-');
        return at > 0 ? { sourceKey: part.slice(0, at), vodId: part.slice(at + 1) } : null;
      })
      .filter((v): v is { sourceKey: string; vodId: string } => v !== null)
  ),
  fetchUpstream: vi.fn(),
}));

vi.mock('@/lib/source-store', () => ({ getSources: mocks.getSources }));
vi.mock('@/lib/aggregate', () => ({
  aggregateDetail: mocks.aggregateDetail,
  aggregateList: mocks.aggregateList,
  decodeAggregatedId: mocks.decodeAggregatedId,
}));
vi.mock('@/lib/fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/fetch-utils')>();
  return { ...actual, fetchUpstream: mocks.fetchUpstream };
});

import { GET } from './route';

function source(key: string, host: string) {
  return { key, name: `${key}站`, url: `https://${key}.${host}.example.com/api.php/provide/vod` };
}

function masterText(height: number) {
  return `#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x${height}\nindex.m3u8\n`;
}

/** 让所有探测按 URL 返回指定清晰度 */
function stubHeights(map: Record<string, number>) {
  mocks.fetchUpstream.mockImplementation(async (url: string) => {
    const height = map[url];
    if (height === undefined) return new Response('nope', { status: 404 });
    return new Response(masterText(height));
  });
}

function request(query: string): Request {
  return new Request(`http://localhost/api/detail/rank?${query}`);
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.DISABLE_AUTH = '1';
  delete process.env.RANK_ENABLED;
  process.env.RANK_PROBE_BUDGET_MS = '2000';
  process.env.RANK_MAX_CANDIDATES = '5';
});

afterEach(() => {
  delete process.env.DISABLE_AUTH;
  delete process.env.RANK_PROBE_BUDGET_MS;
  delete process.env.RANK_MAX_CANDIDATES;
});

describe('/api/detail/rank 参数校验', () => {
  it('缺 id 或 id 含非法字符返回 400', async () => {
    for (const query of ['', 'id=', 'id=a%20b', 'id=%3Cscript%3E']) {
      const res = await GET(request(query));
      expect(res.status).toBe(400);
    }
  });
});

describe('/api/detail/rank 正常返回', () => {
  it('按清晰度排序，带 X-Rank 头与 probeMs', async () => {
    const low = source('low', 'u1');
    const high = source('high', 'u1');
    mocks.getSources.mockResolvedValue({ sources: [low, high] });
    mocks.aggregateDetail.mockResolvedValue({
      info: { title: '测试片', sourceKey: low.key, sourceName: low.name },
      plays: [
        { sourceKey: low.key, sourceName: low.name, episodes: ['https://low.u1.example.com/1.m3u8'] },
        { sourceKey: high.key, sourceName: high.name, episodes: ['https://high.u1.example.com/1.m3u8'] },
      ],
    });
    stubHeights({
      'https://low.u1.example.com/1.m3u8': 480,
      'https://high.u1.example.com/1.m3u8': 1080,
    });

    const res = await GET(request('id=12345'));
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Rank')).toBe('1');
    const body = await res.json();

    expect(body.enabled).toBe(true);
    expect(typeof body.probeMs).toBe('number');
    expect(body.items.map((item: { sourceKey: string }) => item.sourceKey)).toEqual(['high', 'low']);
    expect(body.items[0].height).toBe(1080);
    expect(body.items[0].available).toBe(true);
  });

  it('sources 参数只保留指定源', async () => {
    const a = source('a', 'u2');
    const b = source('b', 'u2');
    mocks.getSources.mockResolvedValue({ sources: [a, b] });
    mocks.aggregateDetail.mockResolvedValue({
      info: { title: 'x', sourceKey: a.key, sourceName: a.name },
      plays: [{ sourceKey: a.key, sourceName: a.name, episodes: ['https://a.u2.example.com/1.m3u8'] }],
    });
    stubHeights({ 'https://a.u2.example.com/1.m3u8': 720 });

    const res = await GET(request('id=777&sources=a'));
    const body = await res.json();

    expect(mocks.aggregateDetail).toHaveBeenCalledTimes(1);
    const [, refs] = mocks.aggregateDetail.mock.calls[0];
    expect(refs).toEqual([{ sourceKey: 'a', vodId: '777' }]);
    expect(body.items).toHaveLength(1);
    expect(body.items[0].height).toBe(720);
  });

  it('带 title 时先按片名跨源搜索，用各站各自的 id 取详情', async () => {
    const a = source('a', 'u3');
    const b = source('b', 'u3');
    mocks.getSources.mockResolvedValue({ sources: [a, b] });
    mocks.aggregateList.mockResolvedValue({
      items: [
        {
          title: '庆余年',
          refs: [
            { sourceKey: 'a', vodId: '111' },
            { sourceKey: 'b', vodId: '222' },
          ],
        },
      ],
      page: 1,
      pageCount: 1,
    });
    mocks.aggregateDetail.mockResolvedValue({
      info: { title: '庆余年', sourceKey: a.key, sourceName: a.name },
      plays: [],
    });

    const res = await GET(request('id=111&title=%E5%BA%86%E4%BD%99%E5%B9%B4'));
    expect(res.status).toBe(200);
    const [, refs] = mocks.aggregateDetail.mock.calls[0];
    expect(refs).toEqual([
      { sourceKey: 'a', vodId: '111' },
      { sourceKey: 'b', vodId: '222' },
    ]);
  });

  it('聚合 id（含 ~）直接解出各源 id，不再搜索', async () => {
    const a = source('a', 'u4');
    const b = source('b', 'u4');
    mocks.getSources.mockResolvedValue({ sources: [a, b] });
    mocks.aggregateDetail.mockResolvedValue({
      info: { title: 'x', sourceKey: a.key, sourceName: a.name },
      plays: [],
    });

    await GET(request('id=a-1~b-2&title=x'));
    expect(mocks.aggregateList).not.toHaveBeenCalled();
    const [, refs] = mocks.aggregateDetail.mock.calls[0];
    expect(refs).toEqual([
      { sourceKey: 'a', vodId: '1' },
      { sourceKey: 'b', vodId: '2' },
    ]);
  });
});

describe('/api/detail/rank 降级', () => {
  it('服务端无源时返回空列表而不是报错', async () => {
    mocks.getSources.mockResolvedValue({ sources: [] });
    const res = await GET(request('id=1'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.items).toEqual([]);
    expect(body.probeMs).toBe(0);
  });

  it('RANK_ENABLED=0 时不探测、不排序，返回原始顺序', async () => {
    process.env.RANK_ENABLED = '0';
    const a = source('a', 'u5');
    const b = source('b', 'u5');
    mocks.getSources.mockResolvedValue({ sources: [a, b] });
    mocks.aggregateDetail.mockResolvedValue({
      info: { title: 'x', sourceKey: a.key, sourceName: a.name },
      plays: [
        { sourceKey: a.key, sourceName: a.name, episodes: ['https://a.u5.example.com/1.m3u8'] },
        { sourceKey: b.key, sourceName: b.name, episodes: ['https://b.u5.example.com/1.m3u8'] },
      ],
    });

    const res = await GET(request('id=9'));
    const body = await res.json();
    expect(body.enabled).toBe(false);
    expect(body.items.map((item: { sourceKey: string }) => item.sourceKey)).toEqual(['a', 'b']);
    expect(mocks.fetchUpstream).not.toHaveBeenCalled();
  });

  it('聚合详情抛错时返回 502 而不是 500', async () => {
    mocks.getSources.mockResolvedValue({ sources: [source('a', 'u6')] });
    mocks.aggregateDetail.mockRejectedValue(new Error('上游挂了'));
    const res = await GET(request('id=1'));
    expect(res.status).toBe(502);
    expect(res.headers.get('X-Rank')).toBe('1');
  });
});
