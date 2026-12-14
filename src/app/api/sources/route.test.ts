import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SESSION_COOKIE, signSession } from '@/lib/auth';
import { resetSourceStoreForTest } from '@/lib/source-store';
import { DELETE, GET, POST } from './route';

/**
 * /api/sources 接口单测：读接口无守卫、写接口走 guardWrite、错误码表
 * （400 参数 / 401 未登录 / 403 只读锁 / 409 重复与上限 / 404 不存在）。
 *
 * 每个用例指向自己的临时 SOURCES_FILE（文件不存在），确定性从 DEFAULT_SOURCES 种子起步。
 */

const SEED = [
  { name: '种子源A', url: 'https://seed-a.example.com/api.php/provide/vod' },
  { name: '种子源B', url: 'https://seed-b.example.com/api.php/provide/vod' },
];

interface SourcesBody {
  sources: Array<{ key: string; name: string; url: string; addedBy: string }>;
  origin: 'file' | 'env';
  writable: boolean;
  limit: number;
  updatedAt?: string | null;
}

interface PostBody {
  source?: { key: string; name: string; url: string; addedBy: string };
  warnings?: string[];
  error?: string;
}

let tmpDir = '';

function postRequest(body: unknown, cookie?: string): Request {
  return new Request('https://local.test/api/sources', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify(body),
  });
}

function deleteRequest(key: string): Request {
  return new Request(`https://local.test/api/sources?key=${encodeURIComponent(key)}`, {
    method: 'DELETE',
  });
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'libretv-sources-api-'));
  process.env.SOURCES_FILE = path.join(tmpDir, 'data', 'sources.json');
  process.env.DEFAULT_SOURCES = JSON.stringify(SEED);
  delete process.env.PASSWORD;
  delete process.env.DISABLE_AUTH;
  delete process.env.SOURCES_LOCKED;
  delete process.env.SOURCES_MAX;
  delete process.env.PROXY_SECRET;
  resetSourceStoreForTest();
});

afterEach(async () => {
  resetSourceStoreForTest();
  delete process.env.SOURCES_FILE;
  delete process.env.DEFAULT_SOURCES;
  delete process.env.PASSWORD;
  delete process.env.DISABLE_AUTH;
  delete process.env.SOURCES_LOCKED;
  delete process.env.SOURCES_MAX;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('GET /api/sources', () => {
  it('无守卫：未配置密码也返回当前生效源（origin=env）', async () => {
    const res = await GET();
    expect(res.status).toBe(200);
    const data = (await res.json()) as SourcesBody;
    expect(data.origin).toBe('env');
    expect(data.writable).toBe(true);
    expect(data.limit).toBe(20);
    expect(data.sources.map((s) => s.name)).toEqual(['种子源A', '种子源B']);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  it('配置了 PASSWORD 且未登录也能读（发现页要能渲染片源行）', async () => {
    process.env.PASSWORD = 'secret';
    const res = await GET();
    expect(res.status).toBe(200);
  });
});

describe('POST /api/sources', () => {
  it('未配置密码时放行：201 且落盘，origin 变 file', async () => {
    const res = await POST(postRequest({ name: '我的源', url: 'https://mine.example.com/api.php' }));
    expect(res.status).toBe(201);
    const data = (await res.json()) as PostBody;
    expect(data.source?.key).toMatch(/^web_[a-z0-9]+$/);
    expect(data.source?.addedBy).toBe('web');
    expect(data.warnings).toEqual([]);

    const listRes = await GET();
    const list = (await listRes.json()) as SourcesBody;
    expect(list.origin).toBe('file');
    expect(list.sources).toHaveLength(3);
    expect(list.sources[0].addedBy).toBe('seed');
  });

  it('DISABLE_AUTH=1 时放行', async () => {
    process.env.DISABLE_AUTH = '1';
    process.env.PASSWORD = 'secret';
    const res = await POST(postRequest({ name: '免密源', url: 'https://noauth.example.com/api.php' }));
    expect(res.status).toBe(201);
  });

  it('配置了 PASSWORD 且无会话时返回 401', async () => {
    process.env.PASSWORD = 'secret';
    const res = await POST(postRequest({ name: '需要登录', url: 'https://auth.example.com/api.php' }));
    expect(res.status).toBe(401);
    const data = (await res.json()) as PostBody;
    expect(data.error).toBe('未登录');
  });

  it('配置了 PASSWORD 且带合法会话时返回 201', async () => {
    process.env.PASSWORD = 'secret';
    const { token } = signSession();
    const res = await POST(
      postRequest({ name: '已登录源', url: 'https://authed.example.com/api.php' }, `${SESSION_COOKIE}=${token}`)
    );
    expect(res.status).toBe(201);
  });

  it('重复源（同名 / 同 url）返回 409', async () => {
    await POST(postRequest({ name: '唯一源', url: 'https://uniq.example.com/api.php' }));
    const byName = await POST(postRequest({ name: '唯一源', url: 'https://other.example.com/api.php' }));
    expect(byName.status).toBe(409);
    expect(((await byName.json()) as PostBody).error).toContain('已存在');
    const byUrl = await POST(postRequest({ name: '另一个名字', url: 'https://uniq.example.com/api.php' }));
    expect(byUrl.status).toBe(409);
  });

  it('参数非法返回 400', async () => {
    expect((await POST(postRequest({ name: '', url: 'https://x.example.com' }))).status).toBe(400);
    expect((await POST(postRequest({ name: 'x', url: 'ftp://x.example.com' }))).status).toBe(400);
    expect((await POST(postRequest({ name: 'x', url: 'not-a-url' }))).status).toBe(400);
    const badJson = new Request('https://local.test/api/sources', { method: 'POST', body: '{oops' });
    expect((await POST(badJson)).status).toBe(400);
  });

  it('超出上限返回 409', async () => {
    process.env.SOURCES_MAX = '2';
    const res = await POST(postRequest({ name: '第三个', url: 'https://third.example.com/api.php' }));
    expect(res.status).toBe(409);
    expect(((await res.json()) as PostBody).error).toContain('上限');
  });

  it('内网地址接受但带 warning（不阻断 LAN 采集站）', async () => {
    const res = await POST(postRequest({ name: '内网源', url: 'http://127.0.0.1:8080/api.php/provide/vod' }));
    expect(res.status).toBe(201);
    const data = (await res.json()) as PostBody;
    expect(data.warnings?.join()).toContain('SOURCES_ALLOW_PRIVATE');
  });
});

describe('DELETE /api/sources', () => {
  it('删除存在的源返回 200，列表同步减少', async () => {
    const created = await POST(postRequest({ name: '待删源', url: 'https://del.example.com/api.php' }));
    const key = ((await created.json()) as PostBody).source!.key;
    const res = await DELETE(deleteRequest(key));
    expect(res.status).toBe(200);
    const list = (await (await GET()).json()) as SourcesBody;
    expect(list.sources.some((s) => s.key === key)).toBe(false);
  });

  it('删除不存在的源返回 404，缺少 key 返回 400', async () => {
    expect((await DELETE(deleteRequest('web_nope0000'))).status).toBe(404);
    const noKey = new Request('https://local.test/api/sources', { method: 'DELETE' });
    expect((await DELETE(noKey)).status).toBe(400);
  });

  it('配置了 PASSWORD 且无会话时返回 401', async () => {
    process.env.PASSWORD = 'secret';
    expect((await DELETE(deleteRequest('env_0'))).status).toBe(401);
  });
});

describe('SOURCES_LOCKED=1 只读', () => {
  it('GET 返回 writable=false，POST/DELETE 返回 403', async () => {
    process.env.SOURCES_LOCKED = '1';
    const list = (await (await GET()).json()) as SourcesBody;
    expect(list.writable).toBe(false);

    const created = await POST(postRequest({ name: '锁定源', url: 'https://locked.example.com/api.php' }));
    expect(created.status).toBe(403);
    expect(((await created.json()) as PostBody).error).toContain('SOURCES_LOCKED');

    const removed = await DELETE(deleteRequest('env_0'));
    expect(removed.status).toBe(403);
  });
});
