import { describe, expect, it } from 'vitest';
import {
  CATALOG_TIME_FILTERS,
  CATEGORY_TREE,
  CATEGORY_VERSION,
  LEAF_BY_ID,
  LEAF_BY_TYPE_NAME,
  LEAF_COUNT,
  LEGACY_CATEGORY_ALIASES,
  TIME_FILTERS,
  TVBOX_CLASS_LIST,
  catalogOf,
  isGroupId,
  isLeafId,
  leavesOf,
  resolveLegacyCategoryId,
} from './categories';

/**
 * 分类定义单测。
 *
 * 分类表是「发现页 + TVBox」共用的唯一数据源，写错一个名字会让某个分类在采集站上
 * 静默匹配不到（页面空白），所以这里把数量口径、分组明细、敏感标记、派生索引
 * 全部锁死。数量口径：9 个一级 + 84 个叶子（1 个 hidden）= TVBox 分类栏 92 项。
 */

describe('CATEGORY_TREE 数量口径', () => {
  it('9 个一级分类，顺序固定且 bl 在 other 之前', () => {
    expect(CATEGORY_TREE).toHaveLength(9);
    expect(CATEGORY_TREE.map((g) => g.id)).toEqual([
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
  });

  it('叶子总数 84（83 个采集站分类 + 1 个目录型）', () => {
    const total = CATEGORY_TREE.reduce((sum, group) => sum + group.children.length, 0);
    expect(total).toBe(84);
    expect(LEAF_COUNT).toBe(84);
  });

  it('各组叶子数与实测清单一致', () => {
    const counts = Object.fromEntries(CATEGORY_TREE.map((g) => [g.id, g.children.length]));
    expect(counts).toEqual({
      movie: 21,
      tv: 17,
      variety: 6,
      anime: 13,
      short: 13,
      doc: 2,
      sports: 9,
      bl: 1,
      other: 2,
    });
  });

  it('每组至少 1 个子项，id 全局唯一，展示名唯一', () => {
    const ids: string[] = [];
    for (const group of CATEGORY_TREE) {
      expect(group.children.length).toBeGreaterThan(0);
      ids.push(group.id);
      for (const child of group.children) ids.push(child.id);
    }
    expect(new Set(ids).size).toBe(ids.length);
    const names = TVBOX_CLASS_LIST.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('每个叶子的 groupId 被回填成所属一级', () => {
    for (const group of CATEGORY_TREE) {
      for (const child of group.children) expect(child.groupId).toBe(group.id);
    }
  });
});

describe('TVBOX_CLASS_LIST', () => {
  it('92 项 = 9 个一级 + 83 个可见叶子（hidden 不进分类栏）', () => {
    expect(TVBOX_CLASS_LIST).toHaveLength(92);
  });

  it('一级置顶，其后紧跟自己的叶子，叶子名带「一级·」前缀', () => {
    expect(TVBOX_CLASS_LIST[0]).toMatchObject({ id: 'movie', name: '电影' });
    expect(TVBOX_CLASS_LIST[1]).toMatchObject({ id: 'movie_action', name: '电影·动作片' });
    expect(TVBOX_CLASS_LIST[21]).toMatchObject({ id: 'movie_trailer', name: '电影·预告片' });
    expect(TVBOX_CLASS_LIST[22]).toMatchObject({ id: 'tv', name: '电视剧' });
  });

  it('耽美与其他的位置：bl 索引小于 other 索引，且都含一级项', () => {
    const indexOf = (id: string) => TVBOX_CLASS_LIST.findIndex((c) => c.id === id);
    expect(indexOf('bl')).toBeGreaterThan(-1);
    expect(indexOf('other')).toBeGreaterThan(-1);
    expect(indexOf('bl')).toBeLessThan(indexOf('other'));
    expect(TVBOX_CLASS_LIST[indexOf('bl')].name).toBe('耽美');
    expect(TVBOX_CLASS_LIST[indexOf('other')].name).toBe('其他');
  });

  it('hidden 的目录型叶子不进分类栏：只有「耽美」，没有「耽美·精选」', () => {
    const ids = TVBOX_CLASS_LIST.map((c) => c.id);
    const names = TVBOX_CLASS_LIST.map((c) => c.name);
    expect(ids).not.toContain('bl_pick');
    expect(names).not.toContain('耽美·精选');
    // 9 个一级 + 84 个叶子 - 1 个 hidden = 92
    expect(TVBOX_CLASS_LIST).toHaveLength(9 + 84 - 1);
    // 叶子本身仍在树里（取数不受影响）
    expect(LEAF_BY_ID.get('bl_pick')?.hidden).toBe(true);
  });

  it('敏感分类照常出现在分类栏（只标记不过滤）', () => {
    const ids = TVBOX_CLASS_LIST.map((c) => c.id);
    expect(ids).toContain('movie_ethics');
    expect(ids).toContain('anime_hentai');
    expect(ids).toContain('short_edge');
  });
});

describe('LEAF_BY_TYPE_NAME 精确匹配索引', () => {
  it('敏感标记与归属正确', () => {
    expect(LEAF_BY_TYPE_NAME.get('伦理片')?.sensitive).toBe(true);
    expect(LEAF_BY_TYPE_NAME.get('里番动漫')?.groupId).toBe('anime');
    expect(LEAF_BY_TYPE_NAME.get('擦边短剧')?.sensitive).toBe(true);
  });

  it('「电影解说」归其他、「动漫电影」归动漫（旧正则时代的歧义已消除）', () => {
    expect(LEAF_BY_TYPE_NAME.get('电影解说')?.groupId).toBe('other');
    expect(LEAF_BY_TYPE_NAME.get('动漫电影')?.groupId).toBe('anime');
  });

  it('「家庭片」「家庭篇」「预告片」三个易漏分类都在电影下', () => {
    expect(LEAF_BY_TYPE_NAME.get('家庭片')?.groupId).toBe('movie');
    expect(LEAF_BY_TYPE_NAME.get('家庭篇')?.groupId).toBe('movie');
    expect(LEAF_BY_TYPE_NAME.get('预告片')?.groupId).toBe('movie');
  });

  it('「港台剧」已不存在（7 站实测无此分类名），拆成台湾剧 + 香港剧', () => {
    expect(LEAF_BY_TYPE_NAME.has('港台剧')).toBe(false);
    expect(LEAF_BY_TYPE_NAME.get('台湾剧')?.id).toBe('tv_tw');
    expect(LEAF_BY_TYPE_NAME.get('香港剧')?.id).toBe('tv_hk');
  });

  it('索引 key 数量等于所有叶子的 names 之和（无重复声明）', () => {
    const expected = CATEGORY_TREE.reduce(
      (sum, group) => sum + group.children.reduce((n, child) => n + child.names.length, 0),
      0
    );
    expect(LEAF_BY_TYPE_NAME.size).toBe(expected);
  });
});

describe('leavesOf / isGroupId / isLeafId', () => {
  it('一级返回其全部叶子，叶子返回自身，未知返回空', () => {
    expect(leavesOf('movie')).toHaveLength(21);
    expect(leavesOf('movie_action')).toEqual([LEAF_BY_ID.get('movie_action')]);
    expect(leavesOf('nope')).toEqual([]);
  });

  it('耽美组只有 1 个目录型叶子，catalog 指向 bl-catalog.json', () => {
    expect(leavesOf('bl')).toHaveLength(1);
    expect(LEAF_BY_ID.get('bl_pick')?.catalog).toBe('bl-catalog.json');
    expect(catalogOf('bl')).toBe('bl-catalog.json');
    expect(catalogOf('bl_pick')).toBe('bl-catalog.json');
    expect(catalogOf('movie')).toBeUndefined();
  });

  it('目录型叶子不参与采集站 class 匹配（names 为空）', () => {
    expect(LEAF_BY_ID.get('bl_pick')?.names).toEqual([]);
  });

  it('isGroupId / isLeafId 区分一级与二级', () => {
    expect(isGroupId('movie')).toBe(true);
    expect(isGroupId('movie_action')).toBe(false);
    expect(isLeafId('movie_action')).toBe(true);
    expect(isLeafId('movie')).toBe(false);
    expect(isLeafId('nope')).toBe(false);
  });
});

describe('LEGACY_CATEGORY_ALIASES 旧分类迁移', () => {
  it('常见旧 id 迁移到新 id', () => {
    expect(resolveLegacyCategoryId('mv')).toBe('movie');
    expect(resolveLegacyCategoryId('bl')).toBe('bl');
    expect(resolveLegacyCategoryId('us')).toBe('tv_us');
    expect(resolveLegacyCategoryId('scifi')).toBe('movie_scifi');
    expect(resolveLegacyCategoryId('show')).toBe('variety');
  });

  it('未知 id 原样返回', () => {
    expect(resolveLegacyCategoryId('movie_action')).toBe('movie_action');
    expect(resolveLegacyCategoryId('nope')).toBe('nope');
    expect(resolveLegacyCategoryId('')).toBe('');
  });

  it('所有别名目标都是合法分类 id（避免迁移到不存在的分类）', () => {
    for (const [from, to] of Object.entries(LEGACY_CATEGORY_ALIASES)) {
      expect(isGroupId(to) || isLeafId(to), `${from} → ${to} 目标不存在`).toBe(true);
    }
  });
});

describe('时间档常量', () => {
  it('发现页时间档 4 档，h 值符合接口白名单', () => {
    expect(TIME_FILTERS.map((t) => t.h)).toEqual([0, 24, 168, 720]);
  });

  it('目录年份档 6 档，首项为全部', () => {
    expect(CATALOG_TIME_FILTERS).toHaveLength(6);
    expect(CATALOG_TIME_FILTERS[0].id).toBe('all');
  });

  it('结构版本号存在', () => {
    expect(CATEGORY_VERSION).toBe(3);
  });
});
