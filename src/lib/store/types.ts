/**
 * store 的类型与常量（从 store.ts 原样搬出，字段名 / 注释语义不变）。
 * 这里只放类型、常量与纯字符串工具，不放任何运行时状态。
 */

import type { StateCreator } from 'zustand';
import type { QualityEntry, SourceConfig, LiveSourceConfig, SourceSearchOutcome } from '../types';
import type { DoubanCategory } from '../douban-categories';
import type { SkipMark, SkipSegment } from '../skip-marks';

export interface AppSettings {
  customAPIs: SourceConfig[];
  selectedKeys: string[];
  yellowFilter: boolean;
  adFilter: boolean;
  doubanEnabled: boolean;
  /** 首页推荐数据源：豆瓣热门 / Bangumi 每日放送（免 key）/ 影视热榜（60s API） */
  recommendSource: 'douban' | 'bangumi' | 'hot-list';
  /** 用户是否在设置中主动选择过推荐数据源；为 false 时部署者的 DEFAULT_RECOMMEND_SOURCE 默认值可生效 */
  recommendSourceTouched: boolean;
  /**
   * 首页豆瓣推荐的自定义栏目（栏目名 + type + tag）。
   * 空数组 = 使用内置预设标签；非空时首页按此顺序展示栏目并覆盖内置分类。
   */
  doubanCategories: DoubanCategory[];
  autoplayNext: boolean;
  /**
   * 音量放大（Web Audio 增益链，约 1.8 倍）：默认关闭。
   * 增益与 video.volume 相乘，对所有音量档位生效，会整体抬高响度，
   * 因此只作为用户显式开启的兜底，不作为出厂默认。
   */
  volumeBoost: boolean;
  /**
   * 底部细进度条：默认开启（保持既有观感，不替用户改行为）。
   * 开启时控制栏收起后画面底边常驻一条 3px 进度线；关闭后收起即完全隐藏。
   * 类名判定与同步见 lib/mini-progress-bar.ts。
   */
  miniProgressBar: boolean;
  /** 跳过片段：按归一化剧名持久化，详见 lib/skip-marks.ts */
  skipMarks: Record<string, SkipMark>;
  /**
   * 自动跳过标记的片段：片头/中段跳到片段末尾，片尾则直接结束本集。
   * 三类都是「标记区间 → 不播」，所以共用同一个开关；是否连播下一集仍由 autoplayNext 决定。
   */
  autoSkipSegments: boolean;
  imageProxyMode: 'direct' | 'proxy' | 'custom';
  /** 用户是否在设置中主动选择过封面图加载方式；为 false 时部署者的 DEFAULT_IMAGE_MODE 默认值可生效 */
  imageProxyModeTouched: boolean;
  customImageProxy: string;
}

/** 一次订阅同步导入的数量（点播 / 直播），用于列表内展示同步结果 */
export interface SubscriptionSyncCounts {
  vod: number;
  live: number;
}

/**
 * 数据源订阅：远程源列表（LibreTV-SourceList JSON 或 TVBOX 配置 JSON，由服务端自动识别），可一键同步更新。
 * 一份订阅同时下发点播源与直播源；老订阅只有点播源。订阅内容一律归一化为本站源结构，故存储层与格式无关。
 */
export interface SourceSubscription {
  url: string;
  /** 订阅列表自带名称 */
  name?: string;
  /** 上次同步成功时间 */
  lastSync?: number;
  /** 上次同步结果；undefined 表示尚未同步过 */
  lastStatus?: 'ok' | 'error';
  /** 上次同步的失败原因（lastStatus 为 error 时展示，保留到下次同步） */
  lastError?: string;
  /** 上次成功同步导入的数量统计 */
  lastCounts?: SubscriptionSyncCounts;
  /**
   * 整体开关：false 表示该订阅下的源暂不参与搜索。
   * 不改动各源自身的勾选状态、也不删除已导入的数据，因此随时可无损恢复。
   */
  enabled?: boolean;
  /**
   * 自动刷新周期（天）。undefined = 只手动同步（默认，与历史行为一致）；
   * 1-365 表示打开站点时按该周期静默刷新（详见 lib/subscription-sync.ts）。
   * 预置订阅（DEFAULT_SUBSCRIPTIONS）也读这里：用户显式设过就覆盖部署者的默认值。
   */
  refreshDays?: number;
  /** 连续同步失败次数：达到阈值后暂停自动刷新，成功一次清零 */
  failStreak?: number;
}

/** 删除点播源后的撤销快照 */
export interface RemovedSourceSnapshot {
  entry: SourceConfig;
  selected: boolean;
}

/** 删除直播源后的撤销快照 */
export interface RemovedLiveSnapshot {
  entry: LiveSubscription;
  selected: boolean;
}

/** 直播源：远程 M3U 播放列表；可来自用户手动添加，也可来自统一订阅 */
export interface LiveSubscription {
  url: string;
  name?: string;
  /** 该订阅关联的 XMLTV 节目单地址 */
  epg?: string;
  /** 上次同步成功时间 */
  lastSync?: number;
  /**
   * 引用该直播源的订阅 URL 列表（多归属：同一 M3U 可被多个订阅共享引用）。
   * 空数组表示用户手动添加的源；删除某个订阅时只移除自己的归属，
   * 只要列表非空该源就保留。名称/EPG 以首次导入为准，缺失时由后续同步补齐，
   * 避免多个订阅互相覆盖。
   */
  fromSubscriptions: string[];
}

/** 直播最近观看条目（上限 20 条，按 url 去重） */
export interface LiveRecentEntry {
  url: string;
  name: string;
  logo?: string;
  group?: string;
  tvgId?: string;
  /** 来源订阅地址（用于回查 EPG） */
  epg?: string;
  /** 所属直播源地址（M3U 订阅 URL），删除订阅时按此清理；旧数据缺失则自然淘汰 */
  sourceUrl?: string;
  timestamp: number;
}

/** 测活结果有效期：6 小时内直接复用，过期后重新探测 */
export const LIVE_PROBE_TTL_MS = 6 * 60 * 60 * 1000;

/** 直播测活结果缓存条目（按流 URL 唯一标识） */
export interface LiveProbeEntry {
  ok: boolean;
  ms?: number;
  level?: 'segment' | 'manifest' | 'head';
  error?: string;
  /** 流编码（master playlist 的 CODECS 属性），用于提示 H.265 等不可解码情况 */
  codec?: string;
  /** 因超时失败（源可能只是慢），前端以琥珀色区分展示 */
  timedOut?: boolean;
  /** 分片吞吐估算（kbps）：低于阈值的源前端标记为「源限速」琥珀色 */
  kbps?: number;
  /** 测活时间戳（epoch ms），配合 TTL 判断有效性 */
  timestamp: number;
}

/** 订阅导入的源 key 前缀：sub_<hash36(url)>，实际 key 为 `${prefix}_${i}`，同步时按前缀整体替换 */
export function subKeyPrefix(url: string): string {
  let h = 5381;
  for (let i = 0; i < url.length; i++) h = ((h << 5) + h + url.charCodeAt(i)) >>> 0;
  return `sub_${h.toString(36)}`;
}

/**
 * 判断源 key 是否属于指定订阅。
 * 不能直接 startsWith(prefix)：两个不同订阅的 hash36 可能恰好互为前缀
 * （如 sub_1a 与 sub_1a2b），此时会误删/误替换另一个订阅的源。
 * key 的完整形态是 `${prefix}_${i}`，因此要求前缀后紧跟分隔符。
 */
export function keyBelongsToSubscription(key: string, prefix: string): boolean {
  return key === prefix || key.startsWith(`${prefix}_`);
}

/** 点播源自动停用阈值：连续失败/超时达到该次数即暂停该源参与搜索 */
export const SOURCE_DISABLE_THRESHOLD = 2;
/**
 * 自动停用阶梯（毫秒），按「第几次被自动停用」逐级加重：
 * 固定时长的问题是，彻底挂掉的源会每隔 30 分钟被重新试一次、每次都要白等一轮超时；
 * 而偶发的网络抖动又不该被长期惩罚，所以第 1 级保持得很轻。
 * 下标 i 对应第 i+1 次停用；超出数组长度则进入长期停用（permanent）。
 */
export const SOURCE_DISABLE_LADDER = [30 * 60 * 1000, 24 * 60 * 60 * 1000];

/** 一次「源被自动停用」的事件，供调用方按级别提示 */
export interface SourceDisableEvent {
  key: string;
  /** 本次是第几次被自动停用（从 1 起） */
  level: number;
  /** 是否已进入长期停用（阶梯用尽，需手动恢复） */
  permanent: boolean;
  /** 本次停用时长（毫秒）；长期停用时为 undefined */
  ttlMs?: number;
}

/** 点播源健康度条目（按 sourceKey），随搜索结果滚动更新 */
export interface SourceHealthEntry {
  ok: boolean;
  ms?: number;
  error?: string;
  timedOut?: boolean;
  /** 连续失败/超时次数；成功时归零 */
  failStreak: number;
  /** 命中阈值后的停用截止时间（epoch ms）；恢复成功后清除 */
  disabledUntil?: number;
  /** 累计的自动停用等级（决定惩罚时长）；每成功一次降一级 */
  disableCount?: number;
  /** 阶梯用尽后的长期停用：不设到期时间，只能由用户手动恢复 */
  permanent?: boolean;
  timestamp: number;
}

export interface AppState extends AppSettings {
  /** 部署者通过 DEFAULT_SOURCES 环境变量预置的源（服务端下发，不持久化） */
  envSources: SourceConfig[];
  /** 已向用户展示过并自动勾选过的预置源 key（持久化：用户取消勾选后不再反复勾上） */
  envKeysSeen: string[];
  subscriptions: SourceSubscription[];
  /** —— 直播模块 —— */
  /** 部署者通过 DEFAULT_LIVE_SOURCES 预置的直播源（服务端下发，不持久化） */
  liveEnvSources: LiveSourceConfig[];
  /** 已出现过的预置直播源 key（持久化：用于「首次自动可见」去重） */
  liveEnvKeysSeen: string[];
  /** 用户直播源：手动添加的 M3U + 订阅导入的 M3U（后者带 fromSubscription） */
  liveSubscriptions: LiveSubscription[];
  /** 已启用的直播源（按订阅 URL 唯一标识，首次出现自动勾选） */
  liveSelectedUrls: string[];
  /** 收藏频道（按流 URL 唯一标识） */
  liveFavorites: string[];
  /** 最近观看频道（上限 20） */
  liveRecent: LiveRecentEntry[];
  /** 测活结果缓存（6 小时有效，跨会话持久化） */
  liveProbeResults: Record<string, LiveProbeEntry>;
  /** 点播源健康度（随搜索滚动更新，跨会话持久化） */
  sourceHealth: Record<string, SourceHealthEntry>;
  /** 画质缓存（按 `sourceKey:vodId`）：播放实测与搜索时懒探测共用一份 */
  qualityMap: Record<string, QualityEntry>;
  /** 已出现过的 env 预置订阅 URL（持久化：用户删除后不再被自动加回） */
  envSubsSeen: string[];
  addCustomApi: (api: Omit<SourceConfig, 'key'> & { key?: string }) => void;
  updateCustomApi: (key: string, patch: Partial<SourceConfig>) => void;
  /** 删除点播源；返回被删快照供撤销，key 不存在时返回 null */
  removeCustomApi: (key: string) => RemovedSourceSnapshot | null;
  /** 撤销删除；原 key 已被占用（如订阅重新同步占用）时放弃并返回 false */
  restoreCustomApi: (snapshot: RemovedSourceSnapshot) => boolean;
  toggleSourceSelected: (key: string) => void;
  setSelectedKeys: (keys: string[]) => void;
  setEnvSources: (list: SourceConfig[]) => void;
  addSubscription: (url: string, name?: string) => void;
  removeSubscription: (url: string) => void;
  /** 整体启用/停用某个订阅（停用只影响搜索时是否采用，不动各源的勾选状态） */
  setSubscriptionEnabled: (url: string, enabled: boolean) => void;
  /** 设置自动刷新周期；传 undefined 表示改为纯手动同步 */
  setSubscriptionRefreshDays: (url: string, days: number | undefined) => void;
  markSubscriptionSynced: (url: string, name?: string, counts?: SubscriptionSyncCounts) => void;
  /**
   * 记录一次同步失败（保留该订阅与已导入的源，仅更新状态供列表展示）。
   * `countFailure: false` 用于鉴权失败（401/503）——那是会话问题不是源的问题，
   * 计入连续失败会让自动刷新被误暂停。
   */
  markSubscriptionFailed: (url: string, error: string, options?: { countFailure?: boolean }) => void;
  /** 用订阅内容整体替换该订阅名下的点播源，返回新增数量 */
  applySubscriptionSources: (subUrl: string, list: Omit<SourceConfig, 'key'>[]) => number;
  /** 用订阅内容整体替换该订阅名下的直播源，返回新增数量 */
  applySubscriptionLive: (subUrl: string, list: Omit<LiveSourceConfig, 'key'>[]) => number;
  setLiveEnvSources: (list: LiveSourceConfig[]) => void;
  addLiveSubscription: (url: string, name?: string, epg?: string) => void;
  /** 删除直播源；返回被删快照供撤销，不存在时返回 null */
  removeLiveSubscription: (url: string) => RemovedLiveSnapshot | null;
  /** 撤销删除直播源（恢复条目与其启用状态） */
  restoreLiveSubscription: (snapshot: RemovedLiveSnapshot) => void;
  /** 更新直播源的名称/EPG（地址不可改：换地址等于换源，会影响启用状态与最近观看关联） */
  updateLiveSubscription: (url: string, patch: { name?: string; epg?: string }) => void;
  markLiveSynced: (url: string, name?: string, epg?: string) => void;
  toggleLiveSelected: (url: string) => void;
  /** 批量启停直播源：一次 set 完成，避免逐条 toggle 的 O(n) 次持久化 */
  toggleLiveSelectedMany: (urls: string[]) => void;
  toggleLiveFavorite: (channelUrl: string) => void;
  addLiveRecent: (entry: Omit<LiveRecentEntry, 'timestamp'>) => void;
  /** 删除单条最近观看（按流 URL） */
  removeLiveRecent: (channelUrl: string) => void;
  /** 清空最近观看 */
  clearLiveRecent: () => void;
  /** 合并写入测活结果，并顺带清理过期条目 */
  setLiveProbeResults: (entries: Record<string, LiveProbeEntry>) => void;
  clearLiveProbeResults: () => void;
  /**
   * 记录一次搜索的逐源健康度；连续失败/超时达到阈值即暂停该源参与搜索。
   * 停用时长按阶梯逐级加重（30 分钟 → 24 小时 → 长期停用），且每成功一次降一级：
   * 偶发抽风的源会自行回落，从未成功过的死源才会升到长期停用。
   * 不直接改 selectedKeys（用户勾选意图保留，且避免变更引用触发搜索重发），
   * 参与搜索与否由调用方经 isSourceDisabled 过滤。
   * 返回本次「新进入停用」的事件列表（供调用方按级别 toast 提示）。
   */
  recordSourceHealth: (outcomes: SourceSearchOutcome[]) => SourceDisableEvent[];
  /** 清除单个源的健康度记录（手动恢复入口） */
  clearSourceHealth: (key: string) => void;
  /**
   * 写入画质记录（播放实测与懒探测共用同一份缓存）。
   * 实测值优先级高于探测值：解析 m3u8 得到的只是源站声明的档位，
   * 播放时的 videoHeight 才是真实分辨率，实测一旦拿到就覆盖探测结果。
   */
  setQuality: (entries: Record<string, QualityEntry>) => void;
  /** 写入/更新一部剧的跳过片段（整体替换 segments，空数组表示清除） */
  setSkipMark: (key: string, segments: SkipSegment[]) => void;
  /** 本剧跳过总开关：关闭后保留标记但不生效 */
  setSkipMarkEnabled: (key: string, enabled: boolean) => void;
  /** 清除单部剧的跳过片段 */
  clearSkipMark: (key: string) => void;
  /** 清除全部跳过片段（设置面板的「清除全部」入口） */
  clearAllSkipMarks: () => void;
  markEnvSubsSeen: (urls: string[]) => void;
  updateSettings: (patch: Partial<Omit<AppSettings, 'customAPIs' | 'selectedKeys'>>) => void;
}

/**
 * slice 工厂的入参：zustand 的 set / get（第三项 store 不参与组合，故不传）。
 * 各 slice 只通过这些参数读写状态，跨领域一律经 get()，不持有别的 slice 的局部变量。
 */
export type SliceArgs = [
  set: Parameters<StateCreator<AppState>>[0],
  get: Parameters<StateCreator<AppState>>[1],
];
