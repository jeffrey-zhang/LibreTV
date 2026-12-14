'use client';

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { normalizeDoubanCategories } from '../douban-categories';
import { migrateSkipMarks } from '../skip-marks';
import { PERSIST_KEY, createThrottledStorage, subscribePersistChanges } from '../persist-storage';
import type { AppState, LiveSubscription, SliceArgs } from './types';
import { createSourcesSlice } from './sources-slice';
import { createLiveSlice } from './live-slice';
import { createPlayerSlice } from './player-slice';
import { createSettingsSlice } from './settings-slice';

/**
 * 全局设置（zustand + localStorage 持久化）。
 * 旧版把 10+ 个零散 localStorage key 当作跨页面状态总线，这里统一为单一 store。
 *
 * 状态按领域拆到 slices 里，本文件只负责：组合各 slice、persist 配置（含迁移）、
 * 以及跨标签页 / IndexedDB 的启动期同步。对外接口与拆分前的 store.ts 完全一致。
 */


/**
 * 节流写入的 localStorage 包装已抽至 persist-storage.ts（db.ts 的 importConfig
 * 需要在直接写盘前 flush 缓冲，而运行时依赖方向是 store → db，不能反向引用）。
 */
const persistStorage = createThrottledStorage();

/** 各 slice 拼成完整状态；字段覆盖由 AppState 的赋值检查兜底（漏一个就报错） */
function createState(...a: SliceArgs): AppState {
  const [set, get] = a;
  return {
    ...createSourcesSlice(set, get),
    ...createLiveSlice(set, get),
    ...createPlayerSlice(set, get),
    ...createSettingsSlice(set, get),
  };
}

export const useAppStore = create<AppState>()(
  persist(
    (set, get) => createState(set, get),
    {
      name: PERSIST_KEY,
      // 节流写入：搜索 / 测活等高频 set 不再每次都整份序列化写盘
      storage: createJSONStorage(() => persistStorage),
      // v1：直播源新增归属字段、最近观看新增 sourceUrl。
      // v2：直播源归属改为多引用（fromSubscription 单值 → fromSubscriptions 数组）。
      // v3：新增片头片尾标记与自动跳过开关（旧快照缺字段时补默认值）。
      // v4：片头/片尾双标记泛化为跳过片段 segments（opening/middle/ending）。
      // v5：标记新增本剧总开关 enabled。
      // v6：自动跳过由「片头 / 中段」合并为单一开关。
      // v7：片尾结束也并入同一开关（不再单独提供 autoSkipOutro）。
      // v8：订阅新增 refreshDays / failStreak——两者都缺省即「纯手动 + 无失败记录」，
      //     与旧行为完全一致，因此无需改写存量数据，仅借版本号让 migrate 跑一遍。
      // v9：首页推荐新增自定义栏目列表；老快照补空数组，继续使用内置分类。
      // 此前未声明 version 的存量数据会被视为 v0 并走 migrate 补齐。
      version: 9,
      migrate: (persisted, version) => {
        const state = { ...((persisted ?? {}) as Partial<AppState>) };
        if (!Array.isArray(state.liveRecent)) state.liveRecent = [];
        if (!Array.isArray(state.liveSubscriptions)) state.liveSubscriptions = [];

        // v3 的片头/片尾双标记 → v4 的 segments（纯函数，脏数据在内部丢弃）
        state.skipMarks = migrateSkipMarks(
          (state as unknown as { skipMarks?: unknown }).skipMarks
        );

        // 「自动跳过」只有一个开关，覆盖片头/中段/片尾（都是「标记区间 → 不播」）。
        // v3 autoSkipIntro / v4 autoSkipSegments / v5 autoSkipOpening / v5-v6 autoSkipOutro 统一归一：
        // 以「跳过」开关为准，其次才看旧的分项开关，都没有时按默认开启。
        const legacy = state as unknown as {
          autoSkipIntro?: unknown;
          autoSkipSegments?: unknown;
          autoSkipOpening?: unknown;
          autoSkipMiddle?: unknown;
          autoSkipOutro?: unknown;
        };
        if (typeof legacy.autoSkipSegments !== 'boolean') {
          state.autoSkipSegments =
            typeof legacy.autoSkipOpening === 'boolean'
              ? legacy.autoSkipOpening
              : typeof legacy.autoSkipIntro === 'boolean'
                ? legacy.autoSkipIntro
                : typeof legacy.autoSkipOutro === 'boolean'
                  ? legacy.autoSkipOutro
                  : true;
        }

        // 迁移完成后清掉旧字段，避免内存里同时存在两套语义
        for (const stale of ['autoSkipIntro', 'autoSkipOpening', 'autoSkipMiddle', 'autoSkipOutro']) {
          delete (state as unknown as Record<string, unknown>)[stale];
        }

        if (version < 2) {
          state.liveSubscriptions = state.liveSubscriptions.map((s) => {
            const legacy = s as LiveSubscription & { fromSubscription?: unknown };
            const fromSubscriptions = Array.isArray(legacy.fromSubscriptions)
              ? legacy.fromSubscriptions
              : typeof legacy.fromSubscription === 'string' && legacy.fromSubscription
                ? [legacy.fromSubscription]
                : [];
            // 显式构造以剔除旧的单值字段，避免新旧字段并存
            return {
              url: legacy.url,
              name: legacy.name,
              epg: legacy.epg,
              lastSync: legacy.lastSync,
              fromSubscriptions,
            };
          });
        }
        if (version < 9) {
          state.doubanCategories = normalizeDoubanCategories(state.doubanCategories);
        }
        return state as AppState;
      },
      // envSources 由服务端每次下发，不进 localStorage；
      // liveProbeResults 体积大且写入频繁，持久化走 IndexedDB（db.ts liveProbe 表），不进 localStorage
      partialize: (s) => ({
        customAPIs: s.customAPIs,
        selectedKeys: s.selectedKeys,
        envKeysSeen: s.envKeysSeen,
        subscriptions: s.subscriptions,
        liveEnvKeysSeen: s.liveEnvKeysSeen,
        liveSubscriptions: s.liveSubscriptions,
        liveSelectedUrls: s.liveSelectedUrls,
        liveFavorites: s.liveFavorites,
        liveRecent: s.liveRecent,
        sourceHealth: s.sourceHealth,
        qualityMap: s.qualityMap,
        envSubsSeen: s.envSubsSeen,
        yellowFilter: s.yellowFilter,
        adFilter: s.adFilter,
        doubanEnabled: s.doubanEnabled,
        recommendSource: s.recommendSource,
        recommendSourceTouched: s.recommendSourceTouched,
        doubanCategories: s.doubanCategories,
        autoplayNext: s.autoplayNext,
        volumeBoost: s.volumeBoost,
        miniProgressBar: s.miniProgressBar,
        skipMarks: s.skipMarks,
        autoSkipSegments: s.autoSkipSegments,
        imageProxyMode: s.imageProxyMode,
        imageProxyModeTouched: s.imageProxyModeTouched,
        customImageProxy: s.customImageProxy,
      }),
      // 同步 storage 会在模块加载时立即 rehydrate（早于 React hydration），
      // 一旦首屏渲染依赖持久化状态就会与 SSR 输出不一致。
      // 改为由 Providers 在挂载后手动 rehydrate。
      skipHydration: true,
    }
  )
);

const syncPersistSnapshot = (state: AppState) => {
  const { partialize, version } = useAppStore.persist.getOptions();
  if (partialize) persistStorage.syncSnapshot(partialize(state) as Record<string, unknown>, version);
};
syncPersistSnapshot(useAppStore.getState());
useAppStore.persist.onFinishHydration(syncPersistSnapshot);

// rehydrate 直接替换内存中的持久化字段，不会触发 persist 的 setItem。
// 首次恢复仍由 Providers 在挂载后执行，避免 SSR hydration 不一致。
subscribePersistChanges(() => {
  if (useAppStore.persist.hasHydrated()) void useAppStore.persist.rehydrate();
});
