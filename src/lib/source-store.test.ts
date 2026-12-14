import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_SOURCES_DEFAULT,
  SourceExistsError,
  SourceLimitError,
  SourceLockedError,
  SourceValidationError,
  addSource,
  getSources,
  getSourcesFilePath,
  getSourcesLimit,
  removeSource,
  replaceSources,
  resetSourceStoreForTest,
} from './source-store';

/**
 * 源存储层单测：种子回落 / 文件优先 / 坏文件降级 / 原子写与备份 / 并发不丢写 /
 * 上限 / 只读锁 / key 字符集。
 *
 * 每个用例把 SOURCES_FILE 指向自己的临时目录（且文件不存在），
 * 保证确定性地从 DEFAULT_SOURCES 种子起步，用例之间互不干扰。
 */

const SEED = [
  { name: '种子源A', url: 'https://seed-a.example.com/api.php/provide/vod' },
  { name: '种子源B', url: 'https://seed-b.example.com/api.php/provide/vod' },
];

let tmpDir = '';
let sourcesFile = '';

/** 读取落盘文件（断言内容用） */
async function readFileJson(): Promise<{ version?: number; updatedAt?: string; sources: unknown[] }> {
  return JSON.parse(await fs.readFile(sourcesFile, 'utf8')) as {
    version?: number;
    updatedAt?: string;
    sources: unknown[];
  };
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'libretv-sources-'));
  sourcesFile = path.join(tmpDir, 'nested', 'sources.json');
  process.env.SOURCES_FILE = sourcesFile;
  delete process.env.DATA_DIR;
  delete process.env.SOURCES_LOCKED;
  delete process.env.SOURCES_MAX;
  process.env.DEFAULT_SOURCES = JSON.stringify(SEED);
  resetSourceStoreForTest();
});

afterEach(async () => {
  resetSourceStoreForTest();
  delete process.env.SOURCES_FILE;
  delete process.env.DEFAULT_SOURCES;
  delete process.env.SOURCES_LOCKED;
  delete process.env.SOURCES_MAX;
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('getSourcesFilePath', () => {
  it('SOURCES_FILE 优先于 DATA_DIR', () => {
    process.env.DATA_DIR = '/tmp/libretv-data-dir';
    expect(getSourcesFilePath()).toBe(path.resolve(sourcesFile));
    delete process.env.SOURCES_FILE;
    expect(getSourcesFilePath()).toBe(path.resolve('/tmp/libretv-data-dir', 'sources.json'));
    delete process.env.DATA_DIR;
    expect(getSourcesFilePath()).toBe(path.resolve('./data', 'sources.json'));
  });
});

describe('getSources 快照模型', () => {
  it('文件不存在时返回 env 种子，origin=env，种子标记 addedBy=seed', async () => {
    const view = await getSources();
    expect(view.origin).toBe('env');
    expect(view.writable).toBe(true);
    expect(view.limit).toBe(MAX_SOURCES_DEFAULT);
    expect(view.sources.map((s) => s.name)).toEqual(['种子源A', '种子源B']);
    expect(view.sources.every((s) => s.addedBy === 'seed')).toBe(true);
    expect(view.sources.map((s) => s.key)).toEqual(['env_0', 'env_1']);
  });

  it('文件存在且可解析时文件权威，origin=file', async () => {
    await fs.mkdir(path.dirname(sourcesFile), { recursive: true });
    await fs.writeFile(
      sourcesFile,
      JSON.stringify({
        version: 1,
        updatedAt: '2026-12-14T00:00:00.000Z',
        sources: [{ key: 'web_abc12345', name: '我的源', url: 'https://mine.example.com/api.php' }],
      })
    );
    const view = await getSources();
    expect(view.origin).toBe('file');
    expect(view.updatedAt).toBe('2026-12-14T00:00:00.000Z');
    expect(view.sources).toHaveLength(1);
    expect(view.sources[0]).toMatchObject({
      key: 'web_abc12345',
      name: '我的源',
      addedBy: 'seed',
    });
  });

  it('文件是坏 JSON 时回落种子且不抛错', async () => {
    await fs.mkdir(path.dirname(sourcesFile), { recursive: true });
    await fs.writeFile(sourcesFile, '{ this is not json');
    const view = await getSources();
    expect(view.origin).toBe('env');
    expect(view.sources).toHaveLength(2);
  });

  it('文件结构异常（sources 不是数组）也回落种子', async () => {
    await fs.mkdir(path.dirname(sourcesFile), { recursive: true });
    await fs.writeFile(sourcesFile, JSON.stringify({ sources: 'oops' }));
    const view = await getSources();
    expect(view.origin).toBe('env');
  });

  it('非法条目被丢弃，合法条目保留（一条坏数据不拖垮整站）', async () => {
    await fs.mkdir(path.dirname(sourcesFile), { recursive: true });
    await fs.writeFile(
      sourcesFile,
      JSON.stringify({
        sources: [
          { key: 'env_0', name: '合法源', url: 'https://ok.example.com/api.php' },
          { key: 'bad-key', name: '带横线的 key', url: 'https://bad.example.com/api.php' },
          { key: 'env_2', name: '', url: 'https://noname.example.com/api.php' },
          { key: 'env_3', name: '地址非法', url: 'ftp://nope.example.com' },
        ],
      })
    );
    const view = await getSources();
    expect(view.origin).toBe('file');
    expect(view.sources.map((s) => s.key)).toEqual(['env_0']);
  });

  it('删除文件后回滚到 env 种子', async () => {
    await addSource({ name: '临时源', url: 'https://tmp.example.com/api.php' });
    expect((await getSources()).origin).toBe('file');
    await fs.rm(sourcesFile);
    resetSourceStoreForTest();
    const view = await getSources();
    expect(view.origin).toBe('env');
    expect(view.sources).toHaveLength(2);
  });
});

describe('addSource', () => {
  it('首次写入把种子整体落盘，新源 addedBy=web，并保留 .bak', async () => {
    const added = await addSource({ name: '我的源', url: 'https://mine.example.com/api.php/' });
    expect(added.key).toMatch(/^web_[a-z0-9]+$/);
    expect(added.addedBy).toBe('web');
    expect(added.url).toBe('https://mine.example.com/api.php'); // 去尾斜杠

    const file = await readFileJson();
    expect(file.version).toBe(1);
    expect(typeof file.updatedAt).toBe('string');
    expect(file.sources).toHaveLength(3);
    expect(file.sources[0]).toMatchObject({ key: 'env_0', addedBy: 'seed' });
    expect(file.sources[2]).toMatchObject({ key: added.key, name: '我的源', addedBy: 'web' });

    // 第二次写入才会产生 .bak（第一次写之前没有旧文件）
    await addSource({ name: '我的源2', url: 'https://mine2.example.com/api.php' });
    await expect(fs.stat(`${sourcesFile}.bak`)).resolves.toBeTruthy();

    const view = await getSources();
    expect(view.origin).toBe('file');
    expect(view.sources).toHaveLength(4);
  });

  it('所有 key 都满足 [a-z0-9_]（不含 - ~ ,）', async () => {
    await addSource({ name: '源1', url: 'https://one.example.com/api.php' });
    await addSource({ name: '源2', url: 'https://two.example.com/api.php' });
    const view = await getSources();
    for (const source of view.sources) {
      expect(source.key).toMatch(/^[a-z0-9_]+$/);
      expect(source.key).not.toContain('-');
      expect(source.key).not.toContain('~');
      expect(source.key).not.toContain(',');
    }
  });

  it('并发 10 次添加不丢写', async () => {
    const jobs = Array.from({ length: 10 }, (_, i) =>
      addSource({ name: `并发源${i}`, url: `https://c${i}.example.com/api.php` })
    );
    await Promise.all(jobs);
    const file = await readFileJson();
    expect(file.sources).toHaveLength(SEED.length + 10);
    const view = await getSources();
    expect(view.sources).toHaveLength(SEED.length + 10);
    // key 不能重复
    expect(new Set(view.sources.map((s) => s.key)).size).toBe(view.sources.length);
  });

  it('同名或同 url 拒绝（409 语义）', async () => {
    await addSource({ name: '重复名', url: 'https://dup.example.com/api.php' });
    await expect(addSource({ name: '重复名', url: 'https://dup2.example.com/api.php' })).rejects.toBeInstanceOf(
      SourceExistsError
    );
    await expect(
      addSource({ name: '换个名字', url: 'https://dup.example.com/api.php' })
    ).rejects.toBeInstanceOf(SourceExistsError);
  });

  it('输入非法时抛 SourceValidationError', async () => {
    await expect(addSource({ name: '', url: 'https://x.example.com' })).rejects.toBeInstanceOf(
      SourceValidationError
    );
    await expect(addSource({ name: 'x', url: 'ftp://x.example.com' })).rejects.toBeInstanceOf(
      SourceValidationError
    );
    await expect(
      addSource({ name: 'x', url: 'https://user:pass@x.example.com/api.php' })
    ).rejects.toBeInstanceOf(SourceValidationError);
    await expect(
      addSource({ name: 'x'.repeat(41), url: 'https://x.example.com/api.php' })
    ).rejects.toBeInstanceOf(SourceValidationError);
  });

  it('超过 SOURCES_MAX 时抛 SourceLimitError', async () => {
    process.env.SOURCES_MAX = '3';
    expect(getSourcesLimit()).toBe(3);
    await addSource({ name: '第三个', url: 'https://third.example.com/api.php' });
    await expect(
      addSource({ name: '第四个', url: 'https://fourth.example.com/api.php' })
    ).rejects.toBeInstanceOf(SourceLimitError);
  });

  it('SOURCES_MAX 越界时被 clamp 到 1..100', () => {
    process.env.SOURCES_MAX = '0';
    expect(getSourcesLimit()).toBe(1);
    process.env.SOURCES_MAX = '999';
    expect(getSourcesLimit()).toBe(100);
    process.env.SOURCES_MAX = 'abc';
    expect(getSourcesLimit()).toBe(MAX_SOURCES_DEFAULT);
  });

  it('SOURCES_LOCKED=1 时只读：addSource 抛 SourceLockedError，writable=false', async () => {
    process.env.SOURCES_LOCKED = '1';
    const view = await getSources();
    expect(view.writable).toBe(false);
    await expect(
      addSource({ name: '锁定时添加', url: 'https://locked.example.com/api.php' })
    ).rejects.toBeInstanceOf(SourceLockedError);
    await expect(removeSource('env_0')).rejects.toBeInstanceOf(SourceLockedError);
  });
});

describe('removeSource', () => {
  it('删除存在的源返回 true，文件同步更新', async () => {
    const added = await addSource({ name: '待删源', url: 'https://del.example.com/api.php' });
    expect(await removeSource(added.key)).toBe(true);
    const file = await readFileJson();
    expect(file.sources).toHaveLength(2);
    expect((await getSources()).sources.some((s) => s.key === added.key)).toBe(false);
  });

  it('删除不存在的 key 返回 false', async () => {
    expect(await removeSource('web_nope0000')).toBe(false);
  });

  it('删除后不重编号：剩余源的 key 保持不变', async () => {
    const a = await addSource({ name: 'A', url: 'https://a.example.com/api.php' });
    const b = await addSource({ name: 'B', url: 'https://b.example.com/api.php' });
    await removeSource('env_0');
    const view = await getSources();
    // 只删掉了 env_0，其余三个 key 原样保留（重编号会让历史收藏与 vod_id 失效）
    expect(view.sources.map((s) => s.key)).toEqual(['env_1', a.key, b.key]);
  });
});

describe('replaceSources', () => {
  it('整体替换并落盘', async () => {
    const view = await replaceSources([

      { key: 'env_9', name: '唯一源', url: 'https://only.example.com/api.php', addedBy: 'seed' },
    ]);
    expect(view.origin).toBe('file');
    expect(view.sources).toHaveLength(1);
    const file = await readFileJson();
    expect(file.sources).toHaveLength(1);
  });
});
