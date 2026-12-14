/**
 * 直播领域：预置直播源 / 直播订阅（M3U）/ 启用状态 / 收藏 / 最近观看 / 测活缓存。
 * 测活缓存的持久化走 IndexedDB（db.ts），因此 db 只在本文件与 hydrate 入口出现。
 */

import { clearLiveProbeResultsDb, loadLiveProbeResults, saveLiveProbeResults } from '../db';
import {
  LIVE_PROBE_TTL_MS,
  type AppState,
  type LiveProbeEntry,
  type LiveSubscription,
  type SliceArgs,
} from './types';

export type LiveSlice = Pick<
  AppState,
  | 'liveEnvSources'
  | 'liveEnvKeysSeen'
  | 'liveSubscriptions'
  | 'liveSelectedUrls'
  | 'liveFavorites'
  | 'liveRecent'
  | 'liveProbeResults'
  | 'applySubscriptionLive'
  | 'setLiveEnvSources'
  | 'addLiveSubscription'
  | 'removeLiveSubscription'
  | 'restoreLiveSubscription'
  | 'updateLiveSubscription'
  | 'markLiveSynced'
  | 'toggleLiveSelected'
  | 'toggleLiveSelectedMany'
  | 'toggleLiveFavorite'
  | 'addLiveRecent'
  | 'removeLiveRecent'
  | 'clearLiveRecent'
  | 'setLiveProbeResults'
  | 'clearLiveProbeResults'
>;

export function createLiveSlice(...a: SliceArgs): LiveSlice {
  const [set, get] = a;
  return {
    liveEnvSources: [],
    liveEnvKeysSeen: [],
    liveSubscriptions: [],
    liveSelectedUrls: [],
    liveFavorites: [],
    liveRecent: [],
    liveProbeResults: {},

    applySubscriptionLive: (subUrl, list) => {
      const existing = get().liveSubscriptions;
      const byUrl = new Map(existing.map((s) => [s.url, s]));
      const nextByUrl = new Map<string, LiveSubscription>();
      const orphanUrls = new Set<string>();

      // 多归属：同一 M3U 可被多个订阅共享引用，仅追加归属而不重复导入条目；
      // 手动添加的源（无订阅归属）由用户完全掌控，订阅不接管。
      // 名称/EPG 以首次导入为准，缺失字段由后续同步补齐，避免多个订阅互相覆盖。
      for (const s of list) {
        const current = byUrl.get(s.url);
        if (!current) {
          nextByUrl.set(s.url, { url: s.url, name: s.name, epg: s.epg, fromSubscriptions: [subUrl] });
        } else if (current.fromSubscriptions.length === 0 || current.fromSubscriptions.includes(subUrl)) {
          nextByUrl.set(s.url, current);
        } else {
          nextByUrl.set(s.url, { ...current, fromSubscriptions: [...current.fromSubscriptions, subUrl] });
        }
      }
      // 不在本次列表中的条目：摘除本订阅的归属引用（远端已删即不再持有）——
      // 摘除后仍被其他订阅引用的降级为其引用；不再被任何订阅引用的订阅源随本次同步移除；
      // 手动添加的源（无订阅归属）由用户完全掌控，不受同步影响
      for (const s of existing) {
        if (nextByUrl.has(s.url)) continue;
        if (!s.fromSubscriptions.includes(subUrl)) {
          nextByUrl.set(s.url, s);
          continue;
        }
        const rest = s.fromSubscriptions.filter((u) => u !== subUrl);
        if (rest.length > 0) {
          nextByUrl.set(s.url, { ...s, fromSubscriptions: rest });
        } else {
          orphanUrls.add(s.url);
        }
      }

      // 仅首次出现的源自动启用；已存在的维持用户勾选（停用不会被同步反复勾回）
      const freshUrls = [...nextByUrl.values()].filter((s) => !byUrl.has(s.url)).map((s) => s.url);

      set({
        liveSubscriptions: [...nextByUrl.values()],
        liveSelectedUrls: [
          ...new Set([
            ...get().liveSelectedUrls.filter((u) => !orphanUrls.has(u)),
            ...freshUrls,
          ]),
        ],
        liveRecent: get().liveRecent.filter((r) => !r.sourceUrl || !orphanUrls.has(r.sourceUrl)),
      });
      // 返回本订阅实际持有的引用数（与订阅条目的「直播 N」计数口径一致）
      return [...nextByUrl.values()].filter((s) => s.fromSubscriptions.includes(subUrl)).length;
    },

    setLiveEnvSources: (list) => {
      // 预置直播源首次出现时自动启用；用户此后停用不会被反复勾回
      const seen = new Set(get().liveEnvKeysSeen);
      const freshUrls = list.filter((s) => !seen.has(s.key)).map((s) => s.url);
      set({
        liveEnvSources: list,
        liveEnvKeysSeen: [...get().liveEnvKeysSeen, ...list.map((s) => s.key)],
        liveSelectedUrls: [...get().liveSelectedUrls, ...freshUrls],
      });
    },

    addLiveSubscription: (url, name, epg) => {
      const trimmed = url.trim();
      if (!trimmed || get().liveSubscriptions.some((s) => s.url === trimmed)) return;
      set({
        // 手动添加的源无订阅归属（fromSubscriptions 为空），订阅同步不会接管
        liveSubscriptions: [
          ...get().liveSubscriptions,
          { url: trimmed, name, epg, fromSubscriptions: [] },
        ],
        // 新添加的订阅默认启用
        liveSelectedUrls: [...new Set([...get().liveSelectedUrls, trimmed])],
      });
    },

    removeLiveSubscription: (url) => {
      const entry = get().liveSubscriptions.find((s) => s.url === url);
      if (!entry) return null;
      const selected = get().liveSelectedUrls.includes(url);
      set({
        liveSubscriptions: get().liveSubscriptions.filter((s) => s.url !== url),
        liveSelectedUrls: get().liveSelectedUrls.filter((u) => u !== url),
      });
      return { entry, selected };
    },

    restoreLiveSubscription: ({ entry, selected }) => {
      if (get().liveSubscriptions.some((s) => s.url === entry.url)) return;
      set({
        liveSubscriptions: [...get().liveSubscriptions, entry],
        liveSelectedUrls: selected
          ? [...new Set([...get().liveSelectedUrls, entry.url])]
          : get().liveSelectedUrls,
      });
    },

    updateLiveSubscription: (url, patch) => {
      set({
        liveSubscriptions: get().liveSubscriptions.map((s) => (s.url === url ? { ...s, ...patch } : s)),
      });
    },

    toggleLiveSelected: (url) => {
      const cur = get().liveSelectedUrls;
      set({
        liveSelectedUrls: cur.includes(url)
          ? cur.filter((u) => u !== url)
          : [...cur, url],
      });
    },

    // 批量启停：一次 set 替代 N 次逐条 toggle（每条都会触发一次完整 persist 序列化）
    toggleLiveSelectedMany: (urls) => {
      const cur = get().liveSelectedUrls;
      let next = cur;
      for (const url of urls) {
        next = next.includes(url) ? next.filter((u) => u !== url) : [...next, url];
      }
      set({ liveSelectedUrls: next });
    },

    markLiveSynced: (url, name, epg) => {
      set({
        liveSubscriptions: get().liveSubscriptions.map((s) =>
          s.url === url
            ? // 共享源可能被多个订阅先后同步：名称/EPG 以首次导入为准，仅缺失时补齐
              { ...s, lastSync: Date.now(), name: s.name ?? name, epg: s.epg ?? epg }
            : s
        ),
      });
    },

    toggleLiveFavorite: (channelUrl) => {
      const cur = get().liveFavorites;
      set({
        liveFavorites: cur.includes(channelUrl)
          ? cur.filter((u) => u !== channelUrl)
          : [...cur, channelUrl],
      });
    },

    addLiveRecent: (entry) => {
      const rest = get().liveRecent.filter((r) => r.url !== entry.url);
      set({ liveRecent: [{ ...entry, timestamp: Date.now() }, ...rest].slice(0, 20) });
    },

    removeLiveRecent: (channelUrl) => {
      set({ liveRecent: get().liveRecent.filter((r) => r.url !== channelUrl) });
    },

    clearLiveRecent: () => set({ liveRecent: [] }),

    setLiveProbeResults: (entries) => {
      const now = Date.now();
      // 合并新结果并顺带清理过期条目；内存态是唯一读取源，IndexedDB 仅作持久化
      const next: Record<string, LiveProbeEntry> = {};
      for (const [url, e] of Object.entries(get().liveProbeResults)) {
        if (now - e.timestamp < LIVE_PROBE_TTL_MS) next[url] = e;
      }
      for (const [url, e] of Object.entries(entries)) next[url] = e;
      set({ liveProbeResults: next });
      // 只落库本批新增（按键覆盖），过期行由 hydrateLiveProbeResults 启动时清理；
      // IndexedDB 不可用（隐私模式等）时静默放弃持久化，不影响本会话使用
      saveLiveProbeResults(entries).catch(() => {});
    },

    clearLiveProbeResults: () => {
      set({ liveProbeResults: {} });
      clearLiveProbeResultsDb().catch(() => {});
    },
  };
}

