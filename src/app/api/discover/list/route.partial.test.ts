import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AggregateListCachedResult } from '@/lib/aggregate-cache';

/**
 * 软死线部分结果的对外可观测性（C8 第 3 点）。
 *
 * 缓存层（aggregate-cache）已经用短 TTL 处理了 partial，这里只锁「两个路由都把
 * partial 透出去」：响应头 `X-Cache-Partial: 1` + JSON `partial: true`
 * （TVBox 忽略未知字段，安全）。上游一律 mock，不产生任何网络请求。
 */
vi.mock('@/lib/aggregate-cache', () => ({ aggregateListCached: vi.fn() }));

vi.mock('@/lib/source-store', () => ({
  getSources: vi.fn(async () => ({
    sources: [{ key: 'env_0', name: '源甲', url: 'https://partial-a.example.com/api.php/provide/vod' }],
    origin: 'env',
    writable: true,
    limit: 20,
  })),
}));

import { aggregateListCached } from '@/lib/aggregate-cache';
import { GET as discoverList } from '@/app/api/discover/list/route';
import { GET as tvboxCms } from '@/app/api/tvbox/cms/route';

const mockCached = vi.mocked(aggregateListCached);

/** 造一个带/不带 partial 的聚合结果 */
function resultOf(partial: boolean): AggregateListCachedResult {
  return {
    items: [{ title: '影片甲', refs: [{ sourceKey: 'env_0', vodId: '1' }] }],
    page: 1,
    pageCount: 3,
    ...(partial ? { partial: true } : {}),
    cache: { status: 'MISS', ageSeconds: 0, ttlSeconds: 90, partial, key: 'test-key' },
  };
}

beforeEach(() => {
  process.env.DISABLE_AUTH = '1';
  mockCached.mockReset();
});

afterEach(() => {
  delete process.env.DISABLE_AUTH;
  delete process.env.PASSWORD;
  delete process.env.TVBOX_TOKEN;
});

describe('/api/discover/list · 部分结果标记', () => {
  it('partial 时带 X-Cache-Partial: 1 且 JSON 里有 partial: true', async () => {
    mockCached.mockResolvedValueOnce(resultOf(true));
    const res = await discoverList(new Request('https://local.test/api/discover/list?cat=movie&pg=1'));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cache-partial')).toBe('1');
    const body = (await res.json()) as { partial?: boolean; items: unknown[] };
    expect(body.partial).toBe(true);
    expect(body.items.length).toBeGreaterThan(0);
  });

  it('完整结果不带 X-Cache-Partial，也没有 partial 字段', async () => {
    mockCached.mockResolvedValueOnce(resultOf(false));
    const res = await discoverList(new Request('https://local.test/api/discover/list?cat=movie&pg=1'));
    expect(res.headers.get('x-cache-partial')).toBeNull();
    const body = (await res.json()) as { partial?: boolean };
    expect(body.partial).toBeUndefined();
  });
});

describe('/api/tvbox/cms · 部分结果标记', () => {
  it('partial 时带 X-Cache-Partial: 1 且 JSON 里有 partial: true（协议字段不变）', async () => {
    mockCached.mockResolvedValueOnce(resultOf(true));
    const res = await tvboxCms(new Request('https://local.test/api/tvbox/cms?ac=list&pg=1&t=movie'));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-cache-partial')).toBe('1');
    const body = (await res.json()) as { partial?: boolean; code: number; list: unknown[] };
    expect(body.partial).toBe(true);
    // TVBox 协议字段一个都不能少
    expect(body.code).toBe(1);
    expect(Array.isArray(body.list)).toBe(true);
  });

  it('完整结果不带 X-Cache-Partial', async () => {
    mockCached.mockResolvedValueOnce(resultOf(false));
    const res = await tvboxCms(new Request('https://local.test/api/tvbox/cms?ac=list&pg=1&t=movie'));
    expect(res.headers.get('x-cache-partial')).toBeNull();
    const body = (await res.json()) as { partial?: boolean };
    expect(body.partial).toBeUndefined();
  });
});
