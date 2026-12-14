import { describe, expect, it } from 'vitest';
import { GET } from './route';

/**
 * /api/categories 单测：发现页的分类树来源。
 *
 * 锁住三件事：① 9 组 / 84 叶；② 含 bl 组且目录型叶子带 catalog；
 * ③ 响应体**不含** sources（源统一由 /api/sources 提供），且可被浏览器缓存 5 分钟。
 */

interface CategoriesBody {
  version: number;
  groups: Array<{
    id: string;
    name: string;
    children: Array<{
      id: string;
      name: string;
      sensitive: boolean;
      catalog: string | null;
      hidden: boolean;
    }>;
  }>;
  times: Array<{ id: string; name: string; h: number }>;
  catalogTimes: Array<{ id: string; name: string }>;
  legacyAliases: Record<string, string>;
  sources?: unknown;
}

async function readBody(): Promise<CategoriesBody> {
  const res = await GET();
  return (await res.json()) as CategoriesBody;
}

describe('GET /api/categories', () => {
  it('返回 9 个一级分类，叶子合计 84', async () => {
    const data = await readBody();
    expect(data.groups).toHaveLength(9);
    const total = data.groups.reduce((sum, group) => sum + group.children.length, 0);
    expect(total).toBe(84);
  });

  it('含耽美组，且其唯一叶子是目录型', async () => {
    const data = await readBody();
    const bl = data.groups.find((group) => group.id === 'bl');
    expect(bl).toBeTruthy();
    expect(bl!.children).toHaveLength(1);
    expect(bl!.children[0]).toMatchObject({
      id: 'bl_pick',
      catalog: 'bl-catalog.json',
      hidden: true,
    });
  });

  it('敏感分类带 sensitive 标记（只标记不过滤）', async () => {
    const data = await readBody();
    const movie = data.groups.find((group) => group.id === 'movie')!;
    const ethics = movie.children.find((child) => child.id === 'movie_ethics')!;
    expect(ethics.sensitive).toBe(true);
    const anime = data.groups.find((group) => group.id === 'anime')!;
    expect(anime.children.find((child) => child.id === 'anime_hentai')!.sensitive).toBe(true);
  });

  it('响应体不含 sources，且带 5 分钟浏览器缓存', async () => {
    const res = await GET();
    const data = (await res.json()) as CategoriesBody;
    expect(data.sources).toBeUndefined();
    expect(res.headers.get('cache-control')).toContain('max-age=300');
    expect(data.version).toBe(3);
  });

  it('带时间档与旧 id 别名（发现页据此迁移 sessionStorage）', async () => {
    const data = await readBody();
    expect(data.times.map((t) => t.h)).toEqual([0, 24, 168, 720]);
    expect(data.catalogTimes[0].id).toBe('all');
    expect(data.legacyAliases.mv).toBe('movie');
    expect(data.legacyAliases.bl).toBe('bl');
  });
});
