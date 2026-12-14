import fs from 'node:fs/promises';
import { afterEach, describe, expect, it } from 'vitest';
import {
  catalogFilePath,
  filterAndPage,
  loadCatalog,
  resetCatalogCacheForTest,
  type CatalogRow,
} from './bl-catalog';

/**
 * 目录型分类加载器单测：读取 / 字段校验 / 缓存 / 降级 / 年份筛选 / 分页 / 时间倒序。
 *
 * 真实目录 public/bl-catalog.json 在仓库里，所以「读取成功」用真实文件断言；
 * 其余用例用临时目录里的合成文件（process.cwd() 无法切换，故用仓库内的临时文件名）。
 */

const tmpFiles: string[] = [];

/** 在 public/ 下写一个临时目录文件（catalogFilePath 基于 process.cwd()/public） */
async function writeTempCatalog(name: string, rows: unknown): Promise<string> {
  const file = `__test-catalog-${name}.json`;
  const target = catalogFilePath(file);
  await fs.writeFile(target, JSON.stringify(rows));
  tmpFiles.push(target);
  return file;
}

afterEach(async () => {
  resetCatalogCacheForTest();
  await Promise.all(tmpFiles.splice(0).map((file) => fs.rm(file, { force: true })));
});

describe('loadCatalog', () => {
  it('读取真实 bl-catalog.json 并做字段校验', async () => {
    const rows = await loadCatalog('bl-catalog.json');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.vodId).not.toBe('');
      expect(row.name).not.toBe('');
      expect(row.srcKey).not.toBe('');
    }
  });

  it('文件不存在时降级为空数组且不抛错', async () => {
    const rows = await loadCatalog('__definitely-missing-catalog.json');
    expect(rows).toEqual([]);
  });

  it('坏 JSON 降级为空数组', async () => {
    const file = `__test-catalog-broken-${Date.now()}.json`;
    const target = catalogFilePath(file);
    await fs.writeFile(target, '{oops');
    tmpFiles.push(target);
    const rows = await loadCatalog(file);
    expect(rows).toEqual([]);
  });

  it('缺 vodId / name / srcKey 的条目被丢弃', async () => {
    const file = await writeTempCatalog('partial', [
      { vodId: '1', name: '有源', srcKey: 'env_0' },
      { vodId: '', name: '缺 id', srcKey: 'env_0' },
      { vodId: '2', name: '', srcKey: 'env_0' },
      { vodId: '3', name: '缺源', srcKey: '' },
      'not-an-object',
    ]);
    const rows = await loadCatalog(file);
    expect(rows.map((r) => r.vodId)).toEqual(['1']);
  });

  it('命中缓存：同一文件第二次读取不再碰磁盘（删掉文件仍返回上次结果）', async () => {
    const file = await writeTempCatalog('cache', [{ vodId: '9', name: '缓存影片', srcKey: 'env_1' }]);
    expect((await loadCatalog(file)).length).toBe(1);
    const target = catalogFilePath(file);
    await fs.rm(target, { force: true });
    tmpFiles.splice(tmpFiles.indexOf(target), 1);
    expect((await loadCatalog(file)).length).toBe(1);
  });
});

describe('filterAndPage', () => {
  const rows: CatalogRow[] = [
    { vodId: '1', name: 'A', srcKey: 'env_0', year: '2025', time: '2025-05-01 10:00:00' },
    { vodId: '2', name: 'B', srcKey: 'env_1', year: '2026', time: '2026-03-09 16:07:09' },
    { vodId: '3', name: 'C', srcKey: 'env_2', year: '2020', time: '2020-01-01 00:00:00' },
    { vodId: '4', name: 'D', srcKey: 'env_3', year: undefined, time: undefined },
  ];

  it('默认按 time 倒序，缺 time 的排最后', () => {
    const page = filterAndPage(rows);
    expect(page.items.map((r) => r.vodId)).toEqual(['2', '1', '3', '4']);
    expect(page.total).toBe(4);
    expect(page.pageCount).toBe(1);
  });

  it('年份档：y2025 / 2025 / yolder / all', () => {
    expect(filterAndPage(rows, { year: 'y2025' }).items.map((r) => r.vodId)).toEqual(['1']);
    expect(filterAndPage(rows, { year: '2025' }).items.map((r) => r.vodId)).toEqual(['1']);
    expect(filterAndPage(rows, { year: 'yolder' }).items.map((r) => r.vodId)).toEqual(['3']);
    expect(filterAndPage(rows, { year: 'all' }).total).toBe(4);
  });

  it('分页：每页 2 条，第 2 页取剩下的', () => {
    const page1 = filterAndPage(rows, { page: 1, pageSize: 2 });
    expect(page1.items.map((r) => r.vodId)).toEqual(['2', '1']);
    expect(page1.pageCount).toBe(2);
    const page2 = filterAndPage(rows, { page: 2, pageSize: 2 });
    expect(page2.items.map((r) => r.vodId)).toEqual(['3', '4']);
    // 越界页返回空，但 pageCount 仍然正确（前端据此停翻页）
    const page9 = filterAndPage(rows, { page: 9, pageSize: 2 });
    expect(page9.items).toEqual([]);
    expect(page9.pageCount).toBe(2);
  });

  it('空目录：pageCount 至少为 1', () => {
    const page = filterAndPage([], { page: 1 });
    expect(page.items).toEqual([]);
    expect(page.pageCount).toBe(1);
    expect(page.total).toBe(0);
  });
});
