/**
 * 播放相关领域：画质缓存（qualityMap）与跳过片段标记（片头/中段/片尾）。
 * 历史 / 播放进度在 db.ts（IndexedDB）里，不经过本 store。
 */

import { mergeQualityEntries } from '../quality';
import type { AppState, SliceArgs } from './types';

export type PlayerSlice = Pick<
  AppState,
  | 'qualityMap'
  | 'skipMarks'
  | 'setQuality'
  | 'setSkipMark'
  | 'setSkipMarkEnabled'
  | 'clearSkipMark'
  | 'clearAllSkipMarks'
>;

export function createPlayerSlice(...a: SliceArgs): PlayerSlice {
  const [set, get] = a;
  return {
    qualityMap: {},
    skipMarks: {},

    setQuality: (entries) => {
      // 合并与淘汰规则见 mergeQualityEntries（纯函数，单独覆盖了优先级与 TTL 的单测）
      set({ qualityMap: mergeQualityEntries(get().qualityMap, entries) });
    },

    setSkipMark: (key, segments) => {
      const marks = get().skipMarks;
      // 空片段列表整条删除，持久化快照里不留空壳条目
      if (!segments || segments.length === 0) {
        if (!marks[key]) return;
        const rest = { ...marks };
        delete rest[key];
        set({ skipMarks: rest });
        return;
      }
      set({
        skipMarks: {
          ...marks,
          [key]: {
            segments,
            // 改片段不重置本剧总开关：用户可能只是修一条标错的边界
            enabled: marks[key]?.enabled ?? true,
            updatedAt: Date.now(),
          },
        },
      });
    },

    setSkipMarkEnabled: (key, enabled) => {
      const marks = get().skipMarks;
      const mark = marks[key];
      if (!mark || mark.enabled === enabled) return;
      set({ skipMarks: { ...marks, [key]: { ...mark, enabled, updatedAt: Date.now() } } });
    },

    clearSkipMark: (key) => {
      if (!get().skipMarks[key]) return;
      const rest = { ...get().skipMarks };
      delete rest[key];
      set({ skipMarks: rest });
    },

    clearAllSkipMarks: () => set({ skipMarks: {} }),
  };
}
