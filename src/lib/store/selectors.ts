/**
 * 纯函数选择器 + 少量「直接读内存态」的读取器。
 * 纯函数部分只依赖传入的 state 片段，可在组件外自由使用；
 * readQuality / readQualities 走 useAppStore.getState()，避免订阅整个 map 造成全量重渲染。
 */

import type { LiveSourceConfig, QualityEntry, SourceConfig } from '../types';
import { isQualityEntryFresh, qualityKey } from '../quality';
import { keyBelongsToSubscription, subKeyPrefix, type AppState } from './types';
import { useAppStore } from './instance';

/** 全部可用直播源（预置 + 用户订阅）合并视图 */
export function allLiveSources(state: Pick<AppState, 'liveEnvSources' | 'liveSubscriptions'>): LiveSourceConfig[] {
  return [...state.liveEnvSources, ...state.liveSubscriptions.map((s) => ({ key: `sub_${s.url}`, name: s.name || s.url, url: s.url, epg: s.epg }))];
}

/** 获取指定 key 的源配置；找不到时支持从 URL 参数兜底构造 */
export function resolveSource(
  store: Pick<AppState, 'customAPIs' | 'envSources'>,
  key: string,
  fallback?: { url?: string; detail?: string; name?: string }
): SourceConfig | undefined {
  const found = store.customAPIs.find((a) => a.key === key) ?? store.envSources.find((a) => a.key === key);
  if (found) return found;
  if (fallback?.url) {
    return {
      key,
      name: fallback.name || '自定义源',
      url: fallback.url,
      detail: fallback.detail,
    };
  }
  return undefined;
}

/**
 * 源当前是否处于自动停用期（连续超时/失败触发）。
 * 临时停用到期后此判断自然翻转为 false，即「到期自动恢复参与搜索」的懒实现；
 * 长期停用（阶梯用尽）没有到期时间，只有手动恢复（clearSourceHealth）才能解除。
 */
export function isSourceDisabled(
  state: Pick<AppState, 'sourceHealth'>,
  key: string,
  now = Date.now()
): boolean {
  const e = state.sourceHealth[key];
  if (!e) return false;
  return e.permanent === true || (!!e.disabledUntil && e.disabledUntil > now);
}

/**
 * 读取某「源 + 影片」的画质记录（直接查内存态，不订阅 store）。
 * 结果列表一次可能有十几张卡片 × 十几个来源，订阅整个 map 会让每次探测
 * 结果都触发所有卡片重渲染，因此只在展开面板 / 探测回调时用 getState 读。
 */
export function readQuality(sourceKey: string, vodId: string): QualityEntry | undefined {
  const entry = useAppStore.getState().qualityMap[qualityKey(sourceKey, vodId)];
  // 过期条目按「没有结论」处理：持久化回来后 TTL 只在写入时清理过，
  // 直接返回会让旧画质一直显示，且因为被认为已有结论而永远不重探
  return entry && isQualityEntryFresh(entry) ? entry : undefined;
}

/** 批量读取：一次拿多个「源 + 影片」的画质，避免逐个 getState */
export function readQualities(pairs: Array<{ sourceKey: string; vodId: string }>): Record<string, QualityEntry> {
  const map = useAppStore.getState().qualityMap;
  const out: Record<string, QualityEntry> = {};
  for (const p of pairs) {
    const key = qualityKey(p.sourceKey, p.vodId);
    const entry = map[key];
    if (entry && isQualityEntryFresh(entry)) out[key] = entry;
  }
  return out;
}

/**
 * 源是否来自一个被用户整体停用的订阅。
 * 与 isSourceDisabled 分开判断：一个是用户主动关的、一个是系统按连续失败关的，
 * 提示文案与恢复方式都不同，混在一起用户就看不懂源为什么不生效了。
 */
export function isInDisabledSubscription(
  state: Pick<AppState, 'subscriptions'>,
  key: string
): boolean {
  return state.subscriptions.some(
    (s) => s.enabled === false && keyBelongsToSubscription(key, subKeyPrefix(s.url))
  );
}
