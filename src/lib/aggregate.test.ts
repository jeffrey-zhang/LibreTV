import { describe, expect, it } from 'vitest';
import {
  AGGREGATED_CATEGORIES,
  MAX_CATEGORY_LEAVES,
  TVBOX_CATEGORIES,
  parseSourceClasses,
  resolveCategoryTypeIds,
  type SourceClass,
} from './aggregate';

/** 从 {typeId: typeName} 便捷构造 class 数组 */
function classes(map: Record<string, string>): SourceClass[] {
  return Object.entries(map).map(([typeId, typeName]) => ({ typeId, typeName }));
}

describe('parseSourceClasses', () => {
  it('解析标准 class 数组（type_id 为数字）', () => {
    const data = {
      class: [
        { type_id: 1, type_name: '电影' },
        { type_id: 2, type_name: '电视剧' },
      ],
    };
    expect(parseSourceClasses(data)).toEqual([
      { typeId: '1', typeName: '电影' },
      { typeId: '2', typeName: '电视剧' },
    ]);
  });

  it('兼容 typeId / typeName 别名', () => {
    expect(parseSourceClasses({ class: [{ typeId: '7', typeName: '电影' }] })).toEqual([
      { typeId: '7', typeName: '电影' },
    ]);
  });

  it('缺少 class 或非法项时安全降级', () => {
    expect(parseSourceClasses(null)).toEqual([]);
    expect(parseSourceClasses({})).toEqual([]);
    expect(parseSourceClasses({ class: 'oops' })).toEqual([]);
    expect(
      parseSourceClasses({
        class: [null, {}, { type_id: 3 }, { type_id: 4, type_name: '  ' }, { type_id: 5, type_name: '动作片' }],
      })
    ).toEqual([{ typeId: '5', typeName: '动作片' }]);
  });
});

describe('resolveCategoryTypeIds', () => {
  it('光速：电影优先取「电影片」及电影叶子分类', () => {
    const cs = classes({
      '1': '电影片', '2': '连续剧', '3': '综艺片', '4': '动漫片',
      '6': '动作片', '7': '喜剧片', '13': '国产剧', '20': '记录片',
    });
    expect(resolveCategoryTypeIds(cs, 'movie')).toEqual(['1', '6', '7']);
  });

  it('360：电影/连续剧/综艺/动漫/纪录片分别解析到正确 t', () => {
    const cs = classes({
      '1': '电影', '2': '连续剧', '3': '综艺', '4': '动漫',
      '6': '动作片', '7': '喜剧片', '13': '国产剧', '16': '欧美剧', '27': '纪录片', '29': '动画片', '38': '国产动漫',
    });
    expect(resolveCategoryTypeIds(cs, 'movie')).toEqual(['1', '6', '7']);
    expect(resolveCategoryTypeIds(cs, 'tv')).toEqual(['2', '13', '16']);
    expect(resolveCategoryTypeIds(cs, 'variety')).toEqual(['3']);
    expect(resolveCategoryTypeIds(cs, 'anime')).toEqual(['4', '29', '38']);
    expect(resolveCategoryTypeIds(cs, 'doc')).toEqual(['27']);
  });

  it('魔都：没有「电影」，用 7=电影；动漫无聚合项但有多叶子可取', () => {
    const cs = classes({
      '7': '电影', '8': '连续剧', '9': '综艺', '24': '记录片',
      '1': '国产动漫', '2': '日韩动漫', '3': '欧美动漫', '5': '动漫电影',
    });
    expect(resolveCategoryTypeIds(cs, 'movie')).toEqual(['7']);
    expect(resolveCategoryTypeIds(cs, 'anime')).toEqual(['1', '2', '3']);
    expect(resolveCategoryTypeIds(cs, 'doc')).toEqual(['24']);
  });

  it('电影要排除「动漫电影」「电影解说」「伦理片」，且「纪录片」不算「片」类', () => {
    const cs = classes({
      '1': '电影', '20': '动漫电影', '35': '电影解说', '34': '伦理片', '16': '记录片', '6': '动作片',
    });
    const ids = resolveCategoryTypeIds(cs, 'movie', 5);
    expect(ids).toContain('1');
    expect(ids).toContain('6');
    expect(ids).not.toContain('20');
    expect(ids).not.toContain('35');
    expect(ids).not.toContain('34');
    expect(ids).not.toContain('16');
  });

  it('「喜剧片」「剧情片」归电影而非电视剧', () => {
    const cs = classes({ '7': '喜剧片', '11': '剧情片', '1': '电视剧' });
    expect(resolveCategoryTypeIds(cs, 'movie', 5)).toEqual(['7', '11']);
    expect(resolveCategoryTypeIds(cs, 'tv', 5)).toEqual(['1']);
  });

  it('「记录片」「纪录片」两种写法都能识别为纪录片', () => {
    expect(resolveCategoryTypeIds(classes({ '20': '记录片' }), 'doc')).toEqual(['20']);
    expect(resolveCategoryTypeIds(classes({ '27': '纪录片' }), 'doc')).toEqual(['27']);
  });

  it('无匹配分类时返回空数组（让调用方跳过该站，绝不用错误 t）', () => {
    expect(resolveCategoryTypeIds(classes({ '1': '综艺', '2': '短剧' }), 'movie')).toEqual([]);
  });

  it('未知聚合分类返回空数组', () => {
    expect(resolveCategoryTypeIds(classes({ '1': '电影' }), 'unknown')).toEqual([]);
  });

  it('最多返回 MAX_CATEGORY_LEAVES 个', () => {
    const cs = classes({
      '1': '电影', '6': '动作片', '7': '喜剧片', '8': '爱情片', '9': '科幻片', '10': '恐怖片',
    });
    expect(resolveCategoryTypeIds(cs, 'movie')).toHaveLength(MAX_CATEGORY_LEAVES);
  });
});

describe('分类定义（5 大类 + 30 细分 = 35）', () => {
  it('AGGREGATED_CATEGORIES 与 TVBOX_CATEGORIES 是同一份 35 项', () => {
    expect(TVBOX_CATEGORIES).toHaveLength(35);
    // 兼容别名必须指向同一数组，避免两处定义漂移
    expect(AGGREGATED_CATEGORIES).toBe(TVBOX_CATEGORIES);
  });

  it('5 个主分类按 movie→tv→variety→anime→doc 顺序出现，名称为短名', () => {
    const ids = TVBOX_CATEGORIES.map((c) => c.id);
    const mainIds = ['movie', 'tv', 'variety', 'anime', 'doc'];
    // 主分类的相对顺序保持不变（每个大类后紧跟其细分）
    const positions = mainIds.map((id) => ids.indexOf(id));
    expect(positions.every((p) => p >= 0)).toBe(true);
    expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    // 主分类名称应为不带层级前缀的短名
    const nameOf = new Map(TVBOX_CATEGORIES.map((c) => [c.id, c.name]));
    expect(mainIds.map((id) => nameOf.get(id))).toEqual(['电影', '电视剧', '综艺', '动漫', '纪录片']);
  });

  it('分类 id 唯一、名称唯一', () => {
    const ids = TVBOX_CATEGORIES.map((c) => c.id);
    const names = TVBOX_CATEGORIES.map((c) => c.name);
    expect(new Set(ids).size).toBe(ids.length);
    expect(new Set(names).size).toBe(names.length);
  });

  it('细分分类规则已合并：movie_action 命中各站「动作片」', () => {
    const cs = classes({ '1': '电影', '6': '动作片', '7': '喜剧片' });
    // 细分分类按中文名精确匹配，只应取「动作片」而非「喜剧片」
    expect(resolveCategoryTypeIds(cs, 'movie_action')).toEqual(['6']);
  });

  it('细分分类规则已合并：tv_cn / anime_movie / variety_cn 均能解析', () => {
    const cs = classes({
      '13': '国产剧', '16': '欧美剧', '20': '动漫电影', '3': '大陆综艺', '4': '动漫',
    });
    expect(resolveCategoryTypeIds(cs, 'tv_cn')).toEqual(['13']);
    expect(resolveCategoryTypeIds(cs, 'tv_us')).toEqual(['16']);
    expect(resolveCategoryTypeIds(cs, 'anime_movie')).toEqual(['20']);
    expect(resolveCategoryTypeIds(cs, 'variety_cn')).toEqual(['3']);
  });

  it('每个分类 id 都能在规则表中找到（否则会被当成「最新」而忽略分类）', () => {
    // resolveCategoryTypeIds 对未知分类返回 []；用一个必然命中的分类名探测，
    // 主分类/细分分类都应有规则。这里用「动作片」只对 movie_action 类命中，
    // 因此改为：对每个 id 传入该分类规则一定能匹配的合成 class。
    const probes: Record<string, string> = {
      movie: '电影', tv: '电视剧', variety: '综艺', anime: '动漫', doc: '纪录片',
      movie_action: '动作片', movie_comedy: '喜剧片', movie_romance: '爱情片',
      movie_scifi: '科幻片', movie_drama: '剧情片', movie_war: '战争片',
      movie_horror: '恐怖片', movie_thriller: '惊悚片', movie_mystery: '悬疑片',
      movie_crime: '犯罪片', movie_costume: '古装片', movie_short: '短片',
      tv_cn: '国产剧', tv_us: '欧美剧', tv_hk: '香港剧', tv_kr: '韩国剧',
      tv_jp: '日本剧', tv_tw: '台湾剧', tv_th: '泰国剧', tv_overseas: '海外剧',
      tv_short: '短剧',
      variety_cn: '大陆综艺', variety_hk_tw: '港台综艺', variety_jp_kr: '日韩综艺',
      variety_west: '欧美综艺',
      anime_cn: '国产动漫', anime_jp_kr: '日韩动漫', anime_west: '欧美动漫',
      anime_hk_tw: '港台动漫', anime_movie: '动漫电影',
    };
    for (const category of TVBOX_CATEGORIES) {
      const probe = probes[category.id];
      expect(probe, `分类 ${category.id} 缺少探测样本`).toBeTruthy();
      const resolved = resolveCategoryTypeIds(classes({ '9': probe }), category.id);
      expect(resolved, `分类 ${category.id} 应解析出规则`).toEqual(['9']);
    }
  });
});
