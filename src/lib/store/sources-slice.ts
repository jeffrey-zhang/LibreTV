/**
 * 点播源领域：自定义源 / 预置源 / 订阅（含同步状态）/ 源健康度与自动停用阶梯。
 * 只搬运 store.ts 里的原始逻辑，跨领域读写一律走 get() / set()。
 */

import type { SourceConfig } from '../types';
import {
  SOURCE_DISABLE_LADDER,
  SOURCE_DISABLE_THRESHOLD,
  keyBelongsToSubscription,
  subKeyPrefix,
  type AppState,
  type SliceArgs,
  type SourceDisableEvent,
  type SourceHealthEntry,
} from './types';

export type SourcesSlice = Pick<
  AppState,
  | 'customAPIs'
  | 'selectedKeys'
  | 'envSources'
  | 'envKeysSeen'
  | 'subscriptions'
  | 'envSubsSeen'
  | 'sourceHealth'
  | 'addCustomApi'
  | 'updateCustomApi'
  | 'removeCustomApi'
  | 'restoreCustomApi'
  | 'toggleSourceSelected'
  | 'setSelectedKeys'
  | 'setEnvSources'
  | 'addSubscription'
  | 'removeSubscription'
  | 'setSubscriptionEnabled'
  | 'setSubscriptionRefreshDays'
  | 'markSubscriptionSynced'
  | 'markSubscriptionFailed'
  | 'applySubscriptionSources'
  | 'recordSourceHealth'
  | 'clearSourceHealth'
  | 'markEnvSubsSeen'
>;

function nextCustomKey(apiList: SourceConfig[]): string {
  let i = 0;
  const used = new Set(apiList.map((a) => a.key));
  while (used.has(`custom_${i}`)) i++;
  return `custom_${i}`;
}

export function createSourcesSlice(...a: SliceArgs): SourcesSlice {
  const [set, get] = a;
  return {
    customAPIs: [],
    envSources: [],
    envKeysSeen: [],
    subscriptions: [],
    sourceHealth: {},
    envSubsSeen: [],
    selectedKeys: [],

    addCustomApi: (api) => {
      const list = get().customAPIs;
      const entry: SourceConfig = { ...api, key: api.key || nextCustomKey(list) };
      // 成人内容过滤开启时，成人源默认不勾选（用户可在关闭过滤后手动勾选）
      const selectable = !(entry.isAdult && get().yellowFilter);
      set({
        customAPIs: [...list, entry],
        selectedKeys: selectable ? [...get().selectedKeys, entry.key] : get().selectedKeys,
      });
    },

    updateCustomApi: (key, patch) => {
      // 源被标记为成人内容且过滤开启时，同步取消勾选
      const drop = patch.isAdult === true && get().yellowFilter;
      set({
        customAPIs: get().customAPIs.map((a) => (a.key === key ? { ...a, ...patch } : a)),
        selectedKeys: drop ? get().selectedKeys.filter((k) => k !== key) : get().selectedKeys,
      });
    },

    removeCustomApi: (key) => {
      const entry = get().customAPIs.find((a) => a.key === key);
      if (!entry) return null;
      const selected = get().selectedKeys.includes(key);
      set({
        customAPIs: get().customAPIs.filter((a) => a.key !== key),
        selectedKeys: get().selectedKeys.filter((k) => k !== key),
      });
      return { entry, selected };
    },

    restoreCustomApi: ({ entry, selected }) => {
      // key 已被重新占用（如订阅重新同步生成了同 key 的源）时放弃撤销，避免出现重复条目
      if (get().customAPIs.some((a) => a.key === entry.key)) return false;
      set({
        customAPIs: [...get().customAPIs, entry],
        selectedKeys: selected ? [...get().selectedKeys, entry.key] : get().selectedKeys,
      });
      return true;
    },

    toggleSourceSelected: (key) => {
      const cur = get().selectedKeys;
      if (cur.includes(key)) {
        set({ selectedKeys: cur.filter((k) => k !== key) });
        return;
      }
      // 成人内容过滤开启时不允许勾选成人源
      const src = [...get().customAPIs, ...get().envSources].find((a) => a.key === key);
      if (src?.isAdult && get().yellowFilter) return;
      set({ selectedKeys: [...cur, key] });
    },

    setSelectedKeys: (keys) => set({ selectedKeys: keys }),

    setEnvSources: (list) => {
      // 预置源首次出现时自动勾选（开箱即搜）；用户此后取消勾选不会被反复勾回
      const seen = new Set(get().envKeysSeen);
      const freshKeys = list.map((s) => s.key).filter((k) => !seen.has(k));
      // 成人内容过滤开启时，成人预置源不自动勾选
      const toSelect = freshKeys.filter((k) => {
        const src = list.find((s) => s.key === k);
        return !src?.isAdult || !get().yellowFilter;
      });
      set({
        envSources: list,
        envKeysSeen: [...get().envKeysSeen, ...freshKeys],
        selectedKeys: [...get().selectedKeys, ...toSelect],
      });
    },

    addSubscription: (url, name) => {
      if (get().subscriptions.some((s) => s.url === url)) return;
      set({ subscriptions: [...get().subscriptions, { url, name }] });
    },

    removeSubscription: (url) => {
      const prefix = subKeyPrefix(url);
      // 多归属：删除订阅只移除自己的引用；仍被其他订阅共享的直播源保留，
      // 仅当没有任何订阅再引用时才移除条目（连同启用状态与最近观看，收藏始终保留）
      const removedLive = get().liveSubscriptions
        .filter((s) => s.fromSubscriptions.includes(url))
        .map((s) => {
          const rest = s.fromSubscriptions.filter((u) => u !== url);
          return { entry: s, orphan: rest.length === 0, rest };
        });
      const orphanUrls = new Set(removedLive.filter((r) => r.orphan).map((r) => r.entry.url));
      set({
        subscriptions: get().subscriptions.filter((s) => s.url !== url),
        customAPIs: get().customAPIs.filter((a) => !keyBelongsToSubscription(a.key, prefix)),
        selectedKeys: get().selectedKeys.filter((k) => !keyBelongsToSubscription(k, prefix)),
        liveSubscriptions: removedLive
          .filter((r) => !r.orphan)
          .map((r) => ({ ...r.entry, fromSubscriptions: r.rest })),
        liveSelectedUrls: get().liveSelectedUrls.filter((u) => !orphanUrls.has(u)),
        // 收藏的频道是用户主动留下的，删除订阅时保留；其余残留状态一并清理
        liveRecent: get().liveRecent.filter((r) => !r.sourceUrl || !orphanUrls.has(r.sourceUrl)),
      });
    },

    markSubscriptionSynced: (url, name, counts) => {
      set({
        subscriptions: get().subscriptions.map((s) =>
          s.url === url
            ? {
                ...s,
                lastSync: Date.now(),
                name: name ?? s.name,
                lastStatus: 'ok',
                lastError: undefined,
                lastCounts: counts ?? s.lastCounts,
                // 成功即清零：自动刷新被暂停的订阅会随之恢复
                failStreak: 0,
              }
            : s
        ),
      });
    },

    setSubscriptionEnabled: (url, enabled) => {
      set({
        subscriptions: get().subscriptions.map((s) => (s.url === url ? { ...s, enabled } : s)),
      });
    },

    setSubscriptionRefreshDays: (url, days) => {
      set({
        subscriptions: get().subscriptions.map((s) =>
          s.url === url ? { ...s, refreshDays: days } : s
        ),
      });
    },

    markSubscriptionFailed: (url, error, options) => {
      // 失败不清空已导入的源（旧数据保留），仅记录状态供列表展示
      const countFailure = options?.countFailure !== false;
      set({
        subscriptions: get().subscriptions.map((s) =>
          s.url === url
            ? {
                ...s,
                lastStatus: 'error',
                lastError: error,
                failStreak: countFailure ? (s.failStreak ?? 0) + 1 : s.failStreak,
              }
            : s
        ),
      });
    },

    applySubscriptionSources: (subUrl, list) => {
      const prefix = subKeyPrefix(subUrl);
      // 与订阅源 URL 相同的手动添加源视为重复，避免同步后出现双份
      const subUrls = new Set(list.map((s) => s.url.replace(/\/+$/, '')));
      const keptCustom = get().customAPIs.filter(
        (a) => !keyBelongsToSubscription(a.key, prefix) && !subUrls.has(a.url.replace(/\/+$/, ''))
      );
      const prevOwned = get().customAPIs.filter((a) => keyBelongsToSubscription(a.key, prefix));
      // key 按序号重生成，勾选状态需按 url 对齐保留；用户停用的源不会被同步反复勾回
      const prevSelectedUrls = new Set(
        prevOwned
          .filter((a) => get().selectedKeys.includes(a.key))
          .map((a) => a.url.replace(/\/+$/, ''))
      );
      const prevUrlSet = new Set(prevOwned.map((a) => a.url.replace(/\/+$/, '')));
      const incoming: SourceConfig[] = list.map((s, i) => ({
        ...s,
        key: `${prefix}_${i}`,
      }));
      // 新源自动勾选（成人过滤开启时跳过成人源），已有源维持原勾选状态
      const toSelect = incoming
        .filter((s) => {
          const u = s.url.replace(/\/+$/, '');
          return prevUrlSet.has(u) ? prevSelectedUrls.has(u) : !s.isAdult || !get().yellowFilter;
        })
        .map((s) => s.key);
      set({
        customAPIs: [...keptCustom, ...incoming],
        selectedKeys: [...get().selectedKeys.filter((k) => !keyBelongsToSubscription(k, prefix)), ...toSelect],
      });
      return incoming.length;
    },

    recordSourceHealth: (outcomes) => {
      if (outcomes.length === 0) return [];
      const now = Date.now();
      const health: Record<string, SourceHealthEntry> = {};
      // 顺带清理陈旧条目：超过 7 天没再参与过搜索的源，其惩罚等级一并作废
      for (const [key, e] of Object.entries(get().sourceHealth)) {
        if (now - e.timestamp < 7 * 24 * 60 * 60 * 1000) health[key] = e;
      }
      const events: SourceDisableEvent[] = [];
      for (const o of outcomes) {
        const prev = health[o.sourceKey];
        // 停用期已过 → 上一次的连续失败已被「停用 + 恢复」打断，重新从 1 开始累计
        const interrupted = !!prev?.disabledUntil && prev.disabledUntil <= now;
        const failStreak = o.ok ? 0 : interrupted ? 1 : (prev?.failStreak ?? 0) + 1;
        // 成功一次即降一级（而非清零）：偶发抽风的源会自己降回来，
        // 从未成功过的死源才会一路升到长期停用
        const disableCount = o.ok
          ? Math.max(0, (prev?.disableCount ?? 0) - 1)
          : (prev?.disableCount ?? 0);
        // entry 覆盖旧记录：成功时停用标记随之消失（立即恢复）
        const entry: SourceHealthEntry = {
          ok: o.ok,
          ms: o.ms,
          error: o.error,
          timedOut: o.timedOut,
          failStreak,
          disableCount,
          timestamp: now,
        };
        if (!o.ok && failStreak >= SOURCE_DISABLE_THRESHOLD) {
          const alreadyDisabled = prev?.permanent === true || (prev?.disabledUntil ?? 0) > now;
          if (alreadyDisabled) {
            // 已在停用期内（正常不会参与搜索，此处仅作防御）：保持原等级与截止时间
            entry.disableCount = prev?.disableCount ?? disableCount;
            entry.disabledUntil = prev?.disabledUntil;
            entry.permanent = prev?.permanent;
          } else {
            // 第 N 次被停用 → 取阶梯第 N 级；阶梯用尽则进入长期停用
            const nextLevel = disableCount + 1;
            const ttlMs: number | undefined = SOURCE_DISABLE_LADDER[nextLevel - 1];
            entry.disableCount = nextLevel;
            if (ttlMs === undefined) {
              entry.permanent = true;
            } else {
              entry.disabledUntil = now + ttlMs;
            }
            events.push({ key: o.sourceKey, level: nextLevel, permanent: ttlMs === undefined, ttlMs });
          }
        }
        health[o.sourceKey] = entry;
      }
      set({ sourceHealth: health });
      return events;
    },

    clearSourceHealth: (key) => {
      const next = { ...get().sourceHealth };
      delete next[key];
      set({ sourceHealth: next });
    },

    markEnvSubsSeen: (urls) => {
      const seen = new Set(get().envSubsSeen);
      for (const u of urls) seen.add(u);
      set({ envSubsSeen: [...seen] });
    },
  };
}
