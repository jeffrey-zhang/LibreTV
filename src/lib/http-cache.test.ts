import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildCacheControl,
  buildCacheHeaders,
  computeEtag,
  etagMatches,
  jsonResponseWithCache,
  resolveCacheVisibility,
} from './http-cache';

/**
 * HTTP 缓存头工具单测。
 *
 * 锁住：Cache-Control 的 TTL 映射（含 no-store 降级）、public/private 可见性判定、
 * ETag 内容指纹、If-None-Match 的各种写法（多值 / 弱校验 / 通配）、304 无 body。
 */

describe('buildCacheControl', () => {
  it('TTL > 0 时给出 public + max-age + stale-while-revalidate(2×TTL)', () => {
    expect(buildCacheControl(90)).toBe('public, max-age=90, stale-while-revalidate=180');
    expect(buildCacheControl(1)).toBe('public, max-age=1, stale-while-revalidate=2');
  });

  it('visibility=private 时换成 private（口令保护的接口）', () => {
    expect(buildCacheControl(90, 'private')).toBe(
      'private, max-age=90, stale-while-revalidate=180'
    );
  });

  it('TTL <= 0 时退化为 no-store（缓存关闭，可见性无意义）', () => {
    expect(buildCacheControl(0)).toBe('no-store');
    expect(buildCacheControl(-1)).toBe('no-store');
    expect(buildCacheControl(Number.NaN)).toBe('no-store');
    expect(buildCacheControl(0, 'private')).toBe('no-store');
  });

  it('小数 TTL 取整', () => {
    expect(buildCacheControl(90.7)).toBe('public, max-age=90, stale-while-revalidate=180');
  });
});

describe('computeEtag', () => {
  it('是带引号的强 ETag', () => {
    expect(computeEtag('{"a":1}')).toMatch(/^"[0-9a-f]{16}"$/);
  });

  it('同内容同 ETag，不同内容不同 ETag', () => {
    expect(computeEtag('{"a":1}')).toBe(computeEtag('{"a":1}'));
    expect(computeEtag('{"a":1}')).not.toBe(computeEtag('{"a":2}'));
  });
});

describe('etagMatches', () => {
  const etag = computeEtag('{"a":1}');

  it('精确匹配', () => {
    expect(etagMatches(etag, etag)).toBe(true);
  });

  it('弱校验前缀 W/ 视为匹配', () => {
    expect(etagMatches(`W/${etag}`, etag)).toBe(true);
  });

  it('多值列表里任一匹配即命中', () => {
    expect(etagMatches(`"deadbeefdeadbeef", ${etag}`, etag)).toBe(true);
    expect(etagMatches('"deadbeefdeadbeef", "cafebabecafebabe"', etag)).toBe(false);
  });

  it('通配 * 命中', () => {
    expect(etagMatches('*', etag)).toBe(true);
  });

  it('缺失 / 空串不命中', () => {
    expect(etagMatches(null, etag)).toBe(false);
    expect(etagMatches(undefined, etag)).toBe(false);
    expect(etagMatches('', etag)).toBe(false);
    expect(etagMatches('   ', etag)).toBe(false);
  });
});

describe('buildCacheHeaders', () => {
  it('MISS 只有 X-Cache，不带 Age', () => {
    const headers = buildCacheHeaders({ ttlSeconds: 90, status: 'MISS' });
    expect(headers['Cache-Control']).toBe('public, max-age=90, stale-while-revalidate=180');
    expect(headers['X-Cache']).toBe('MISS');
    expect(headers['X-Cache-Age']).toBeUndefined();
    // 公开数据不需要 Vary
    expect(headers.Vary).toBeUndefined();
  });

  it('HIT 带 X-Cache-Age', () => {
    const headers = buildCacheHeaders({ ttlSeconds: 90, status: 'HIT', ageSeconds: 12 });
    expect(headers['X-Cache']).toBe('HIT');
    expect(headers['X-Cache-Age']).toBe('12');
  });

  it('关闭缓存时 Cache-Control 为 no-store', () => {
    const headers = buildCacheHeaders({ ttlSeconds: 0, status: 'MISS' });
    expect(headers['Cache-Control']).toBe('no-store');
  });

  it('private 时自动补 Vary: Cookie（响应随凭据变化）', () => {
    const headers = buildCacheHeaders({ ttlSeconds: 90, status: 'MISS', visibility: 'private' });
    expect(headers['Cache-Control']).toBe('private, max-age=90, stale-while-revalidate=180');
    expect(headers.Vary).toBe('Cookie');
  });

  it('可自定义 Vary', () => {
    const headers = buildCacheHeaders({
      ttlSeconds: 90,
      status: 'MISS',
      visibility: 'private',
      vary: 'Cookie, Accept-Encoding',
    });
    expect(headers.Vary).toBe('Cookie, Accept-Encoding');
  });
});

describe('resolveCacheVisibility', () => {
  const saved = {
    password: process.env.PASSWORD,
    disabled: process.env.DISABLE_AUTH,
  };

  beforeEach(() => {
    delete process.env.PASSWORD;
    delete process.env.DISABLE_AUTH;
  });

  afterEach(() => {
    if (saved.password === undefined) delete process.env.PASSWORD;
    else process.env.PASSWORD = saved.password;
    if (saved.disabled === undefined) delete process.env.DISABLE_AUTH;
    else process.env.DISABLE_AUTH = saved.disabled;
  });

  it('裸部署（无口令）→ public，允许 CDN 缓存', () => {
    expect(resolveCacheVisibility()).toBe('public');
  });

  it('配了口令且未关鉴权 → private，共享缓存不得复用', () => {
    process.env.PASSWORD = 'secret';
    expect(resolveCacheVisibility()).toBe('private');
  });

  it('DISABLE_AUTH=1（免密形态）→ public，即使残留 PASSWORD', () => {
    process.env.PASSWORD = 'secret';
    process.env.DISABLE_AUTH = '1';
    expect(resolveCacheVisibility()).toBe('public');
  });
});

describe('jsonResponseWithCache', () => {
  it('200 时返回 JSON body + ETag + 缓存头', async () => {
    const req = new Request('https://local.test/api/discover/list?cat=movie');
    const res = jsonResponseWithCache(req, { items: [], total: 0 }, { ttlSeconds: 90, status: 'MISS' });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/json');
    expect(res.headers.get('x-cache')).toBe('MISS');
    expect(res.headers.get('cache-control')).toContain('max-age=90');
    expect(res.headers.get('etag')).toMatch(/^"[0-9a-f]{16}"$/);
    expect(await res.json()).toEqual({ items: [], total: 0 });
  });

  it('If-None-Match 命中时返回 304 且无 body', async () => {
    const payload = { items: [], total: 0 };
    const first = jsonResponseWithCache(
      new Request('https://local.test/x'),
      payload,
      { ttlSeconds: 90, status: 'HIT' }
    );
    const etag = first.headers.get('etag') as string;
    expect(etag).toBeTruthy();

    const second = jsonResponseWithCache(
      new Request('https://local.test/x', { headers: { 'if-none-match': etag } }),
      payload,
      { ttlSeconds: 90, status: 'HIT', ageSeconds: 5 }
    );
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
    expect(second.headers.get('x-cache')).toBe('HIT');
    expect(await second.text()).toBe('');
  });

  it('内容变化后 If-None-Match 不再命中', async () => {
    const first = jsonResponseWithCache(new Request('https://local.test/x'), { n: 1 }, {
      ttlSeconds: 90,
      status: 'MISS',
    });
    const etag = first.headers.get('etag') as string;
    const second = jsonResponseWithCache(
      new Request('https://local.test/x', { headers: { 'if-none-match': etag } }),
      { n: 2 },
      { ttlSeconds: 90, status: 'MISS' }
    );
    expect(second.status).toBe(200);
  });

  it('TTL=0 时不发 ETag（no-store 下条件请求无意义）', () => {
    const res = jsonResponseWithCache(new Request('https://local.test/x'), { n: 1 }, {
      ttlSeconds: 0,
      status: 'MISS',
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toBeNull();
    expect(res.headers.get('cache-control')).toBe('no-store');
  });
});
