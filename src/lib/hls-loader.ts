import type HlsType from 'hls.js';
import { stripAdGroups } from './m3u8';
import { buildSegmentCacheKey, loadCacheSettings, putCachedSegmentResilient, readCachedSegment, touchMeta } from './video-cache';
import {
  getInflightSegment,
  INFLIGHT_WAIT_TIMEOUT_MS,
  requestUrgentSegment,
  trackInflightSegment,
} from './video-prefetcher';

/**
 * hls.js loader 工厂：在同一个 loader 里组合「广告过滤」与「片段缓存命中」。
 *
 * - manifest / level：走基类网络加载；blockAd 开启时在 onSuccess 里剔除
 *   片头插入的广告段（整段移除，保留 DISCONTINUITY 时间轴标记）；
 * - fragment：cache-first——本地缓存命中直接合成响应（不回源），未命中走基类。
 *   BYTERANGE 分片（原文件切片）不缓存、直接回源。
 *
 * 关键细节：缓存命中时用预取阶段记录的**真实耗时**（costMs）合成 hls.js 的
 * loader stats——如果让加载时长为 0，ABR 会把它当成无限带宽，错误地拉高码率。
 *
 * hls.js 对每次请求都会 new 一个 loader 实例，因此实例上的 destroyed 标记
 * 生命周期安全（abort/destroy 后不再回调，防孤儿 onSuccess）。
 */
interface LoaderOptions {
  blockAd?: boolean;
  /** 当前集标识；提供时播放器自己下载的分片也会写入本地缓存 */
  episodeKey?: string;
  /** 缓存命中探针（设置面板展示命中率用），可缺省 */
  onProbe?: (hit: boolean) => void;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type HlsLoaderCtor = new (config: any) => any;

export function createHlsLoader(
  HlsCtor: typeof HlsType,
  options: LoaderOptions = {}
): HlsLoaderCtor {
  const { blockAd = false, onProbe, episodeKey } = options;

  return class CacheFirstHlsLoader extends (HlsCtor.DefaultConfig.loader as HlsLoaderCtor) {
    private destroyed = false;
    /** 自己发起的下载的结算函数。abort / destroy 时必须拒绝它，否则等待这一片的预取器或播放器会被一直挂住 */
    private settle: { resolve: (data: ArrayBuffer) => void; reject: (err: unknown) => void } | null = null;
    /** 片段缓存写入参数；缓存关闭或没有剧集标识时为 null（只读不写） */
    private cacheWrite: { episodeKey: string; settings: ReturnType<typeof loadCacheSettings> } | null = null;
    /** 基类（hls.js 默认）的加载函数，构造时绑定 */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private baseLoad: (context: any, config: any, callbacks: any) => void = () => {};

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    constructor(config: any) {
      super(config);
      const load = this.load.bind(this);
      this.baseLoad = load;
      const settings = loadCacheSettings();
      this.cacheWrite = settings.enabled && episodeKey ? { episodeKey, settings } : null;

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      this.load = (context: any, config: any, callbacks: any) => {
        const isPlaylist = context.type === 'manifest' || context.type === 'level';

        // —— 播放列表：网络加载 + 可选广告过滤 ——
        if (isPlaylist) {
           
          if (blockAd) {
             
            const onSuccess = callbacks.onSuccess;
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            callbacks.onSuccess = function (response: any, stats: any, ctx: any, networkDetails: any) {
              if (response.data && typeof response.data === 'string') {
                response.data = stripAdGroups(response.data);
              }
              onSuccess(response, stats, ctx, networkDetails);
            };
          }
          load(context, config, callbacks);
          return;
        }

        // —— BYTERANGE 分片：整文件切片，无法独立缓存，直接回源 ——
        if (context.rangeStart || context.rangeEnd) {
          load(context, config, callbacks);
          return;
        }

        // —— 片段：cache-first ——
        const key = buildSegmentCacheKey(context.url);
        readCachedSegment(key).then((hit) => {
          if (this.destroyed) return;
          if (hit) {
            void touchMeta(key);
            onProbe?.(true);
            this.serveFromMemory(context, callbacks, hit.data, hit.costMs);
            return;
          }
          onProbe?.(false);

          // 预取器正在下载同一片：等它下载完成，不再另开连接把同一片重下一遍
          const inflight = getInflightSegment(key);
          if (inflight) {
            // 保险：对方的下载如果异常挂起，超时后自己回源，不能被一直挂住
            const guarded = Promise.race([
              inflight,
              new Promise<ArrayBuffer>((_resolve, reject) => {
                setTimeout(() => reject(new Error('等待在途分片超时')), INFLIGHT_WAIT_TIMEOUT_MS);
              }),
            ]);
            guarded.then(
              (data) => {
                if (this.destroyed) return;
                onProbe?.(true);
                this.serveFromMemory(context, callbacks, data, 0);
              },
              () => {
                // 对方的下载失败或超时：自己回源
                if (!this.destroyed) this.loadFromNetwork(context, config, callbacks, key);
              }
            );
            return;
          }
          // 既不在缓存、也没人在下载：先请预取器插队下载（它会腾出一条连接），自己不另开请求。
          // 这样 6 路并发占满浏览器连接上限时，播放器的请求也不会排队等连接。
          if (requestUrgentSegment(context.url)) {
            this.waitForUrgent(key, context, config, callbacks);
            return;
          }
          this.loadFromNetwork(context, config, callbacks, key);
        });
      };
    }

    /** 用内存里的分片数据直接回调 hls.js（缓存命中，或等到了别人下载的结果） */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private serveFromMemory(context: any, callbacks: any, data: ArrayBuffer, costMs: number): void {
      // 用真实（或估计）耗时合成 stats：若让加载时长为 0，ABR 会把它当成无限带宽而错误拉高码率
      const cost = Math.max(1, costMs || 150);
      const now = performance.now();
      Object.assign(this.stats, {
        loading: { start: now - cost, first: now - cost + 1, end: now },
        total: data.byteLength,
        loaded: data.byteLength,
      });
      callbacks.onSuccess({ url: context.url, data }, this.stats, context, undefined);
    }

    /**
     * 等预取器插队下载的分片：先等它登记为「在途」，再等它的下载结果。
     * 任何一步失败（超时、被中止、预取器停止）都退回自己下载。
     * 注意：等待期间没有网络请求在 hls.js 手里，hls.js 的首字节超时不会触发。
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private waitForUrgent(key: string, context: any, config: any, callbacks: any): void {
      const deadline = performance.now() + 3000;
      const poll = (): void => {
        if (this.destroyed) return;
        const pending = getInflightSegment(key);
        if (pending) {
          pending.then(
            (data) => {
              if (this.destroyed) return;
              onProbe?.(true);
              this.serveFromMemory(context, callbacks, data, 0);
            },
            () => {
              if (!this.destroyed) this.loadFromNetwork(context, config, callbacks, key);
            }
          );
          return;
        }
        if (performance.now() > deadline) {
          this.loadFromNetwork(context, config, callbacks, key);
          return;
        }
        setTimeout(poll, 100);
      };
      poll();
    }

    /**
     * 回源加载一个分片。片段缓存开启时做两件事：
     * 1. 把这次下载登记为「在途」，预取器遇到同一片时会等它，不再重复下载；
     * 2. 下载成功后把分片写入本地缓存，预取器之后可以直接跳过。
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    private loadFromNetwork: (context: any, config: any, callbacks: any, key: string) => void =
      (context, config, callbacks, key) => {
        const cache = this.cacheWrite;
        this.settle = null;
        if (cache) {
          const pending = new Promise<ArrayBuffer>((resolve, reject) => {
            this.settle = { resolve, reject };
          });
          trackInflightSegment(key, pending);
          // 失败由下面的网络回调处理；这里只避免出现未被处理的 Promise 拒绝
          pending.catch(() => {});
        }

        const { onSuccess, onError, onTimeout } = callbacks;
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        callbacks.onSuccess = (response: any, stats: any, ctx: any, networkDetails: any) => {
          if (this.destroyed) {
            this.rejectPending();
            return;
          }
          const data = response && response.data;
          if (cache && data && typeof data.byteLength === 'number' && data.byteLength > 0) {
            // hls.js 稍后会把这份 buffer 移交（transfer）给转码 worker，之后就不能再读，先复制一份
            const copy = data.slice(0);
            const end = stats?.loading?.end ?? performance.now();
            const start = stats?.loading?.start ?? end;
            void putCachedSegmentResilient(key, copy, {
              episodeKey: cache.episodeKey,
              index: typeof context.sn === 'number' ? context.sn : 0,
              costMs: Math.max(1, Math.round(end - start)),
              settings: cache.settings,
            });
            this.takeSettle()?.resolve(copy);
          }
          onSuccess(response, stats, ctx, networkDetails);
        };
        const fail = (): void => this.rejectPending();
        callbacks.onError = (...args: unknown[]) => {
          fail();
          onError(...args);
        };
        callbacks.onTimeout = (...args: unknown[]) => {
          fail();
          onTimeout(...args);
        };
        // hls.js 主动取消这次加载（拖动、切换码率等）：同样必须结算，否则登记项会变成「永远等不到」的死项
        if (typeof callbacks.onAbort === 'function') {
          const onAbort = callbacks.onAbort;
          callbacks.onAbort = (...args: unknown[]) => {
            fail();
            onAbort(...args);
          };
        }
        this.baseLoad(context, config, callbacks);
      };
    /** 取出并清空结算函数 */
    private takeSettle(): { resolve: (data: ArrayBuffer) => void; reject: (err: unknown) => void } | null {
      const settle = this.settle;
      this.settle = null;
      return settle;
    }

    /** 这次下载没有完成（失败、超时或被取消）：拒绝等待它的那一方 */
    private rejectPending(): void {
      this.takeSettle()?.reject(new Error('fragment load aborted'));
    }

    abort(): void {
      this.destroyed = true;
      this.rejectPending();
      super.abort();
    }

    destroy(): void {
      this.destroyed = true;
      this.rejectPending();
      super.destroy?.();
    }
  };
}
