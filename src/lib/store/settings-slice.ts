/**
 * 设置领域：过滤开关、推荐源、豆瓣栏目、连播 / 音量 / 进度条、跳过开关、封面图加载方式。
 * 只承载「标量设置项」，数据集合（源、订阅、画质、标记）各自在自己的 slice 里。
 */

import type { AppState, SliceArgs } from './types';

export type SettingsSlice = Pick<
  AppState,
  | 'yellowFilter'
  | 'adFilter'
  | 'doubanEnabled'
  | 'recommendSource'
  | 'recommendSourceTouched'
  | 'doubanCategories'
  | 'autoplayNext'
  | 'volumeBoost'
  | 'miniProgressBar'
  | 'autoSkipSegments'
  | 'imageProxyMode'
  | 'imageProxyModeTouched'
  | 'customImageProxy'
  | 'updateSettings'
>;

export function createSettingsSlice(...a: SliceArgs): SettingsSlice {
  const [set, get] = a;
  return {
    yellowFilter: true,
    adFilter: true,
    doubanEnabled: true,
    recommendSource: 'hot-list',
    recommendSourceTouched: false,
    doubanCategories: [],
    autoplayNext: true,
    // 音量放大默认关闭：开启后对所有音量档位整体抬高约 1.8 倍，交给用户显式选择
    volumeBoost: false,
    // 细进度条默认开启：这是多年既有行为，新增的只是「可以关掉」的入口
    miniProgressBar: true,
    // 自动跳过默认开启，但只有用户真正标记过片段才生效
    autoSkipSegments: true,
    // 直连优先：豆瓣封面有公共镜像 + 内置代理两级兜底（见 buildImageCandidates），
    // 默认省服务器流量；老用户保持已持久化的选择不受影响。
    // 部署者可用 DEFAULT_IMAGE_MODE=proxy 下发内置代理优先（最稳定，吃服务器流量）
    imageProxyMode: 'direct',
    imageProxyModeTouched: false,
    customImageProxy: '',

    updateSettings: (patch) => {
      // 用户主动修改推荐数据源 / 封面图加载方式时打上「已选择」标记：此后部署者的
      // DEFAULT_RECOMMEND_SOURCE / DEFAULT_IMAGE_MODE 默认值不再覆盖该用户的选择
      const touched = 'recommendSource' in patch;
      const imageTouched = 'imageProxyMode' in patch;
      // 打开成人内容过滤时，同步取消勾选所有成人源，避免两者并存
      if (patch.yellowFilter === true) {
        const adultKeys = new Set(
          [...get().customAPIs, ...get().envSources]
            .filter((s) => s.isAdult)
            .map((s) => s.key)
        );
        set({
          ...patch,
          ...(touched ? { recommendSourceTouched: true } : null),
          ...(imageTouched ? { imageProxyModeTouched: true } : null),
          selectedKeys: get().selectedKeys.filter((k) => !adultKeys.has(k)),
        });
        return;
      }
      set({
        ...patch,
        ...(touched ? { recommendSourceTouched: true } : null),
        ...(imageTouched ? { imageProxyModeTouched: true } : null),
      });
    },
  };
}
