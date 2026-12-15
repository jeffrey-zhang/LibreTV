/**
 * 统一分类体系（唯一数据源）。
 *
 * 发现页（public/discover.html）与 TVBox 聚合接口（/api/tvbox/cms）此前各有一份分类定义：
 * 发现页是 14 个扁平 chip + 前端按中文名匹配，TVBox 是 35 项 + 服务端正则规则。
 * 两套语义不同，导致「同一分类两边内容不一致」。本模块把分类定义收敛成一份纯数据，
 * 两端都从它派生：改分类只改这里。
 *
 * 口径（2026-12 实测 7 个采集站）：
 * - 一级分类 9 个：movie / tv / variety / anime / short / doc / sports / bl / other；
 * - 叶子 84 个 = 83 个采集站 class 分类名 + 1 个目录型叶子（耽美精选，数据来自 public/bl-catalog.json）；
 * - TVBox 分类栏全量（`TVBOX_CLASS_LEAVES=1`）92 项 = 9 个一级 + 83 个可见叶子
 *   （hidden 的「耽美·精选」不展示）；**默认只下发 9 个一级**——电视端分类栏只能顶部
 *   一字排开、没有一级/二级折叠菜单，92 项会拉得很长（见 /api/tvbox/cms 的 classList）。
 *
 * 匹配规则：**中文名精确匹配**（LEAF_BY_TYPE_NAME）。采集站分类名已穷举实测，
 * 精确匹配零歧义——「古装片」不会命中「古装仙侠」，「短片」不会命中「短剧」，
 * 「电影解说」不会命中「电影」，正则时代的 exclude 补丁全部消失。
 * `pattern` 只作为「采集站将来新增分类名」的兜底，不参与常规匹配。
 *
 * 敏感分类（伦理片 / 里番动漫 / 擦边短剧）只打 sensitive 标记供 UI 提示，**绝不过滤**。
 */

/** 一个二级分类（叶子）。`id` 同时作为 TVBox 的 type_id */
export interface CategoryLeaf {
  /** 全局唯一 id，如 'movie_action'；TVBox 的 type_id 直接用它 */
  id: string;
  /** 展示名，通常等于采集站分类名，便于人工核对 */
  name: string;
  /** 精确匹配的采集站分类名（一般只有 1 个；同义写法可并列） */
  names: string[];
  /** 未知分类名的兜底匹配（仅当 names 未命中时按树序尝试） */
  pattern?: RegExp;
  /** 敏感分类标记：仅 UI 提示，绝不过滤 */
  sensitive?: boolean;
  /** 目录型分类：数据来自 public/<catalog>，不参与采集站 class 匹配 */
  catalog?: string;
  /** 不出现在发现页二级 chip 行（TVBox 分类栏仍保留，见 TVBOX_CLASS_LIST） */
  hidden?: boolean;
  /** 所属一级分类 id，模块加载时回填 */
  groupId: string;
}

/** 一个一级分类 */
export interface CategoryGroup {
  /** 全局唯一 id，如 'movie'；TVBox 的 type_id 直接用它 */
  id: string;
  /** 展示名，如 '电影' */
  name: string;
  children: CategoryLeaf[];
}

/** TVBox 分类栏的一项（扁平列表） */
export interface TvboxClassItem {
  id: string;
  name: string;
  groupId?: string;
}

/** 时间档（发现页「时间」行）；h=0 表示不限 */
export interface TimeFilter {
  id: string;
  name: string;
  h: number;
}

/** 目录型分类的年份档（数据自带 year，按年筛更有意义） */
export interface CatalogTimeFilter {
  id: string;
  name: string;
}

/** 分类响应结构版本：结构有破坏性变更时 +1 */
export const CATEGORY_VERSION = 3;

/** 发现页时间档 */
export const TIME_FILTERS: readonly TimeFilter[] = [
  { id: 'all', name: '全部', h: 0 },
  { id: 'day', name: '今日更新', h: 24 },
  { id: 'week', name: '近 7 天', h: 168 },
  { id: 'month', name: '近 30 天', h: 720 },
];

/** 目录型分类（耽美）的年份档 */
export const CATALOG_TIME_FILTERS: readonly CatalogTimeFilter[] = [
  { id: 'all', name: '全部' },
  { id: 'y2026', name: '2026' },
  { id: 'y2025', name: '2025' },
  { id: 'y2024', name: '2024' },
  { id: 'y2023', name: '2023' },
  { id: 'yolder', name: '更早' },
];

/** 目录型叶子的 catalog 文件名（public 目录下） */
export const BL_CATALOG_FILE = 'bl-catalog.json';

interface LeafInput {
  id: string;
  name: string;
  /** 精确匹配名；缺省为 [name] */
  names?: string[];
  pattern?: RegExp;
  sensitive?: boolean;
  catalog?: string;
  hidden?: boolean;
}

/** 构造叶子；`names` 缺省时等于展示名（绝大多数叶子如此） */
function leaf(input: LeafInput): CategoryLeaf {
  return {
    id: input.id,
    name: input.name,
    names: input.names ?? [input.name],
    pattern: input.pattern,
    sensitive: input.sensitive,
    catalog: input.catalog,
    hidden: input.hidden,
    groupId: '',
  };
}

/**
 * 9 个一级分类 + 84 个叶子。
 *
 * 顺序固定：movie → tv → variety → anime → short → doc → sports → bl → other
 * （`bl` 排在 `other` 之前：耽美是题材聚合，不是「其他」）。
 */
export const CATEGORY_TREE: CategoryGroup[] = [
  {
    id: 'movie',
    name: '电影',
    children: [
      leaf({ id: 'movie_action', name: '动作片' }),
      leaf({ id: 'movie_comedy', name: '喜剧片' }),
      leaf({ id: 'movie_romance', name: '爱情片' }),
      leaf({ id: 'movie_scifi', name: '科幻片' }),
      leaf({ id: 'movie_horror', name: '恐怖片' }),
      leaf({ id: 'movie_drama', name: '剧情片' }),
      leaf({ id: 'movie_war', name: '战争片' }),
      leaf({ id: 'movie_thriller', name: '惊悚片' }),
      leaf({ id: 'movie_costume', name: '古装片' }),
      leaf({ id: 'movie_history', name: '历史片' }),
      leaf({ id: 'movie_mystery', name: '悬疑片' }),
      leaf({ id: 'movie_crime', name: '犯罪片' }),
      leaf({ id: 'movie_disaster', name: '灾难片' }),
      leaf({ id: 'movie_western', name: '西部片' }),
      leaf({ id: 'movie_shortfilm', name: '短片' }),
      leaf({ id: 'movie_family', name: '家庭片' }),
      leaf({ id: 'movie_family_alt', name: '家庭篇' }),
      leaf({ id: 'movie_general', name: '电影' }),
      leaf({ id: 'movie_general_alt', name: '电影片' }),
      leaf({ id: 'movie_ethics', name: '伦理片', sensitive: true }),
      leaf({ id: 'movie_trailer', name: '预告片' }),
    ],
  },
  {
    id: 'tv',
    name: '电视剧',
    children: [
      leaf({ id: 'tv_us', name: '欧美剧' }),
      leaf({ id: 'tv_cn', name: '国产剧' }),
      leaf({ id: 'tv_kr', name: '韩剧' }),
      leaf({ id: 'tv_jp', name: '日剧' }),
      leaf({ id: 'tv_tw', name: '台湾剧' }),
      leaf({ id: 'tv_hk', name: '香港剧' }),
      leaf({ id: 'tv_th', name: '泰剧' }),
      leaf({ id: 'tv_kr_alt', name: '韩国剧' }),
      leaf({ id: 'tv_jp_alt', name: '日本剧' }),
      leaf({ id: 'tv_th_alt', name: '泰国剧' }),
      leaf({ id: 'tv_overseas', name: '海外剧' }),
      leaf({ id: 'tv_sea', name: '马泰剧' }),
      leaf({ id: 'tv_macao', name: '港澳剧' }),
      leaf({ id: 'tv_mainland', name: '内地剧' }),
      leaf({ id: 'tv_mainland_alt', name: '大陆剧' }),
      leaf({ id: 'tv_serial', name: '连续剧' }),
      leaf({ id: 'tv_general', name: '电视剧' }),
    ],
  },
  {
    id: 'variety',
    name: '综艺',
    children: [
      leaf({ id: 'variety_cn', name: '大陆综艺' }),
      leaf({ id: 'variety_hktw', name: '港台综艺' }),
      leaf({ id: 'variety_jpkr', name: '日韩综艺' }),
      leaf({ id: 'variety_west', name: '欧美综艺' }),
      leaf({ id: 'variety_general', name: '综艺' }),
      leaf({ id: 'variety_general_alt', name: '综艺片' }),
    ],
  },
  {
    id: 'anime',
    name: '动漫',
    children: [
      leaf({ id: 'anime_cn', name: '国产动漫' }),
      leaf({ id: 'anime_jpkr', name: '日韩动漫' }),
      leaf({ id: 'anime_west', name: '欧美动漫' }),
      leaf({ id: 'anime_hktw', name: '港台动漫' }),
      leaf({ id: 'anime_overseas', name: '海外动漫' }),
      leaf({ id: 'anime_cn_alt', name: '中国动漫' }),
      leaf({ id: 'anime_jp', name: '日本动漫' }),
      leaf({ id: 'anime_general', name: '动漫' }),
      leaf({ id: 'anime_general_alt', name: '动漫片' }),
      leaf({ id: 'anime_tv', name: '动画片' }),
      leaf({ id: 'anime_movie', name: '动漫电影' }),
      leaf({ id: 'anime_ai', name: 'AI漫剧' }),
      leaf({ id: 'anime_hentai', name: '里番动漫', sensitive: true }),
    ],
  },
  {
    id: 'short',
    name: '短剧',
    children: [
      leaf({ id: 'short_general', name: '短剧' }),
      leaf({ id: 'short_costume', name: '古装仙侠' }),
      leaf({ id: 'short_urban', name: '现代都市' }),
      leaf({ id: 'short_revenge', name: '反转爽剧' }),
      leaf({ id: 'short_mystery', name: '脑洞悬疑' }),
      leaf({ id: 'short_timetravel', name: '穿越年代' }),
      leaf({ id: 'short_ceo', name: '言情总裁' }),
      leaf({ id: 'short_rebirth', name: '重生民国' }),
      leaf({ id: 'short_shuang', name: '爽文短剧' }),
      leaf({ id: 'short_era', name: '年代穿越' }),
      leaf({ id: 'short_female', name: '女频恋爱' }),
      leaf({ id: 'short_growth', name: '成长逆袭' }),
      leaf({ id: 'short_edge', name: '擦边短剧', sensitive: true }),
    ],
  },
  {
    id: 'doc',
    name: '纪录片',
    children: [
      leaf({ id: 'doc_general', name: '纪录片' }),
      leaf({ id: 'doc_alt', name: '记录片' }),
    ],
  },
  {
    id: 'sports',
    name: '体育',
    children: [
      leaf({ id: 'sports_football', name: '足球' }),
      leaf({ id: 'sports_basketball', name: '篮球' }),
      leaf({ id: 'sports_nba', name: 'NBA' }),
      leaf({ id: 'sports_billiards', name: '台球' }),
      leaf({ id: 'sports_tennis', name: '网球' }),
      leaf({ id: 'sports_snooker', name: '斯诺克' }),
      leaf({ id: 'sports_events', name: '体育赛事' }),
      leaf({ id: 'sports_other', name: '其他赛事' }),
      leaf({ id: 'sports_general', name: '体育' }),
    ],
  },
  {
    id: 'bl',
    name: '耽美',
    children: [
      // 目录型叶子：采集站没有「耽美」class，数据来自 public/bl-catalog.json
      // （tools/refresh-bl.py 用 38 个人工标题跨源精确搜索生成）。
      // hidden：发现页二级 chip 行不显示「精选」，只留「耽美」一个入口；取数不受影响。
      leaf({ id: 'bl_pick', name: '精选', names: [], catalog: BL_CATALOG_FILE, hidden: true }),
    ],
  },
  {
    id: 'other',
    name: '其他',
    children: [
      leaf({ id: 'other_explain', name: '电影解说' }),
      leaf({ id: 'other_unknown', name: '未分类' }),
    ],
  },
];

// —— 运行时回填 groupId（叶子不知道自己属于哪个一级，树里写会重复维护） ——
for (const group of CATEGORY_TREE) {
  for (const child of group.children) child.groupId = group.id;
}

/** 叶子 id → 叶子 */
export const LEAF_BY_ID: ReadonlyMap<string, CategoryLeaf> = new Map(
  CATEGORY_TREE.flatMap((group) => group.children.map((child) => [child.id, child] as const))
);

/** 一级 id → 一级 */
export const GROUP_BY_ID: ReadonlyMap<string, CategoryGroup> = new Map(
  CATEGORY_TREE.map((group) => [group.id, group] as const)
);

/**
 * 采集站分类中文名 → 叶子（精确匹配的唯一入口）。
 * 同一分类名被两个叶子声明时保留树序第一个并告警——宁可漏一个叶子，也不能让匹配随机。
 */
export const LEAF_BY_TYPE_NAME: ReadonlyMap<string, CategoryLeaf> = (() => {
  const map = new Map<string, CategoryLeaf>();
  for (const group of CATEGORY_TREE) {
    for (const child of group.children) {
      for (const name of child.names) {
        const key = name.trim();
        if (!key) continue;
        const existing = map.get(key);
        if (existing && existing.id !== child.id) {
          console.warn(
            `[LibreTV] 分类名「${key}」被 ${existing.id} 与 ${child.id} 同时声明，已保留前者`
          );
          continue;
        }
        map.set(key, child);
      }
    }
  }
  return map;
})();

/**
 * TVBox 分类栏**全量**（92 项 = 9 个一级 + 83 个可见叶子）。
 *
 * ⚠️ 这是「全量清单」，默认并不全部下发：`/api/tvbox/cms` 的 `classList()` 默认
 * 只取 `id === groupId` 的 9 个一级（TVBox 分类栏只能顶部一字排开、没有一级/二级
 * 折叠菜单，92 项会拉成很长一行）；只有 `TVBOX_CLASS_LEAVES=1` 才返回这里的全部 92 项。
 * 过滤在路由里做，本常量保持全量，别在这里裁——发现页与 `aggregateList` 的分类展开
 * 都依赖完整的叶子定义。
 *
 * TVBox 的分类栏是扁平列表，没有层级，所以把一级置顶、其后紧跟自己的叶子，
 * 叶子名带「一级·」前缀（如「电影·动作片」），电视端视觉上成组。
 * 一级分类本身必须保留：点它能看到该类全部内容（服务端按页轮转展开其下叶子）。
 *
 * `hidden` 的叶子不进分类栏：耽美组唯一的「精选」是目录型内部叶子，
 * 电视端只该看到「耽美」一个入口，而不是「耽美」+「耽美·精选」。
 * 取数不受影响——`t=bl` 仍按目录返回内容，`t=bl_pick` 也照样能用。
 */
export const TVBOX_CLASS_LIST: readonly TvboxClassItem[] = CATEGORY_TREE.flatMap((group) => [
  { id: group.id, name: group.name, groupId: group.id },
  ...group.children
    .filter((child) => !child.hidden)
    .map((child) => ({
      id: child.id,
      name: `${group.name}·${child.name}`,
      groupId: group.id,
    })),
]);

/**
 * 旧发现页分类 id → 新分类 id。
 *
 * 旧页面把选择存在 sessionStorage，老用户回来时可能还是 `{"cat":"mv"}`；
 * 启动时用它迁移，迁移不了就回落「全部」。
 * 注意 `hktw`（旧「港台剧」chip）：7 站实测没有「港台剧」这个分类名，
 * 已拆成「台湾剧」+「香港剧」，因此整体映射到一级 `tv`（两台内容都能看到）。
 */
export const LEGACY_CATEGORY_ALIASES: Record<string, string> = {
  us: 'tv_us',
  cn: 'tv_cn',
  kr: 'tv_kr',
  jp: 'tv_jp',
  hktw: 'tv',
  th: 'tv_th',
  mv: 'movie',
  scifi: 'movie_scifi',
  show: 'variety',
  anime: 'anime',
  doc: 'doc',
  short: 'short',
  bl: 'bl',
};

/** 是否一级分类 id */
export function isGroupId(id: string): boolean {
  return GROUP_BY_ID.has(id);
}

/** 是否叶子 id */
export function isLeafId(id: string): boolean {
  return LEAF_BY_ID.has(id);
}

/**
 * 把分类 id 展开成叶子集合：
 * - 一级 → 其下所有叶子（树序）；
 * - 叶子 → 自身；
 * - 未知 → 空数组（调用方应跳过，绝不拿错误的分类去查）。
 */
export function leavesOf(categoryId: string): CategoryLeaf[] {
  const group = GROUP_BY_ID.get(categoryId);
  if (group) return [...group.children];
  const leafItem = LEAF_BY_ID.get(categoryId);
  return leafItem ? [leafItem] : [];
}

/** 旧分类 id 迁移：已知别名转新 id，其余原样返回 */
export function resolveLegacyCategoryId(id: string): string {
  const key = String(id || '').trim();
  if (!key) return key;
  return LEGACY_CATEGORY_ALIASES[key] ?? key;
}

/** 取叶子/一级上声明的目录型 catalog 文件名（一级取其下第一个目录型叶子） */
export function catalogOf(categoryId: string): string | undefined {
  const leafItem = LEAF_BY_ID.get(categoryId);
  if (leafItem) return leafItem.catalog;
  const group = GROUP_BY_ID.get(categoryId);
  if (!group) return undefined;
  return group.children.find((child) => Boolean(child.catalog))?.catalog;
}

/** 叶子总数（84） */
export const LEAF_COUNT = LEAF_BY_ID.size;

// —— 模块加载自检：id 唯一、每组至少 1 个子项 ——
// 分类表是手写的常量，写错一个 id 会让 TVBox 的 t 参数静默失效，因此在加载时就告警。
(() => {
  const seen = new Set<string>();
  for (const group of CATEGORY_TREE) {
    if (seen.has(group.id)) console.warn(`[LibreTV] 分类 id 重复：${group.id}`);
    seen.add(group.id);
    if (group.children.length === 0) console.warn(`[LibreTV] 一级分类 ${group.id} 没有任何叶子`);
    for (const child of group.children) {
      if (seen.has(child.id)) console.warn(`[LibreTV] 分类 id 重复：${child.id}`);
      seen.add(child.id);
    }
  }
})();
