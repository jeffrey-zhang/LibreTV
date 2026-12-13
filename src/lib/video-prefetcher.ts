import { parseM3u8Playlist, type ParsedPlaylist } from './m3u8-parse';
import {
  buildSegmentCacheKey,
  CACHE_CONCURRENCY_MAX,
  DEFAULT_CACHE_CONCURRENCY,
  hasCachedSegment,
  loadCacheSettings,
  putCachedSegmentResilient,
  enforceQuota,
  ensurePersistentStorage,
  touchMeta,
  type CacheSettings,
} from './video-cache';

/**
 * 前向片段预取器。
 *
 * 设计要点（这是「视频暂停也继续缓存」的全部秘密）：
 *   预取循环体内**不读取任何播放状态**——不判断 paused、不判断 document.hidden、
 *   不听播放器事件。循环体只有 fetch 与 cache 写入，因此视频暂停、页面切到
 *   后台标签页时，队列仍会继续推进。
 *
 *   `setThrottled()` 是「临时让出带宽」（播放卡顿时由调用方触发），与
 *   「暂停视频就停缓存」是两件事，不要混用。
 *
 * 窗口语义：
 *   - horizonSeconds > 0：从当前播放位置向前铺 horizonSeconds 秒，另回看 30s；
 *   - horizonSeconds = 0：无限模式，铺满到片尾（配额交给字节上限 + LRU）。
 */

/**
 * 正在下载中的分片登记表：预取器与播放器的 loader 共用。
 *
 * 没有它时的浪费：播放器向缓存请求下一片时，预取器往往正在下载同一片但还没写完，
 * 这次请求只能算未命中，于是再开一个连接把同一片重下一遍；同一个分片占了两个连接，
 * 真正用于预取的连接数就被分走了。登记之后，后到的一方直接等先到的一方下载完成。
 */
const inflightSegments = new Map<string, Promise<ArrayBuffer>>();

/** 等待别人正在下载的分片的最长时间：超时后本片留到下一轮再取，避免被挂起的下载卡住 */
export const INFLIGHT_WAIT_TIMEOUT_MS = 10000;

/**
 * 各个正在运行的预取器的「插队」处理函数。播放器需要的分片既不在缓存、也没有人正在下载时，
 * 由预取器把它排到最前面并立即开始下载，同时中止最近开始的一个预取下载来腾出连接。
 */
const urgentHandlers = new Set<(url: string) => boolean>();

/**
 * 播放器请求插队下载某个分片。返回 true 表示已有预取器接手（调用方等它的在途登记即可），
 * 返回 false 表示没有预取器能接手（缓存关闭、已停止、或不在它的队列里），调用方自行下载。
 */
export function requestUrgentSegment(url: string): boolean {
  for (const handle of urgentHandlers) {
    if (handle(url)) return true;
  }
  return false;
}

/** 取得正在下载中的分片；没有则返回 undefined */
export function getInflightSegment(key: string): Promise<ArrayBuffer> | undefined {
  return inflightSegments.get(key);
}

/** 登记一个正在下载的分片；成功或失败后自动移除，另有兜底过期时间 */
export function trackInflightSegment(key: string, pending: Promise<ArrayBuffer>): Promise<ArrayBuffer> {
  inflightSegments.set(key, pending);
  const remove = (): void => {
    if (inflightSegments.get(key) === pending) inflightSegments.delete(key);
  };
  pending.then(remove, remove);
  const expire = setTimeout(remove, 30000);
  if (typeof expire.unref === 'function') expire.unref();
  return pending;
}

export type PrefetchState = 'idle' | 'parsing' | 'running' | 'done' | 'error' | 'disabled';

export interface PrefetchStats {
  state: PrefetchState;
  cached: number;
  total: number;
  bytes: number;
  message?: string;
}

export interface PrefetchOptions {
  /** 当前集 m3u8 地址（与播放器 loadSource 一致，直接直连或代理改写形式均可） */
  m3u8Url: string;
  currentTime: number;
  /** 剧集标识 `${source}:${vodId}:${episodeIndex}`（LRU 按集淘汰的分组键） */
  episodeKey: string;
  /** 覆盖 CacheSettings.horizonSeconds；0 = 无限铺满（暂停黄金窗口使用） */
  horizonSeconds?: number;
  lookBehindSeconds?: number;
  concurrency?: number;
  onProgress?: (stats: PrefetchStats) => void;
}

interface RunDescriptor {
  m3u8Url: string;
  episodeKey: string;
  horizonSeconds: number;
}

/** 前向余量：正在跑的窗口距播放位置还有 60s 以上时，ensure 不重建 */
const FORWARD_MARGIN_SECONDS = 60;
/** parsing 期间视为「锚点未变」的容差：恢复进度等场景下 seek 目标与读到的播放头会差一点 */
const ANCHOR_EPSILON_SECONDS = 1;
const LOOK_BEHIND_SECONDS_DEFAULT = 30;
/** 时长缺失时的兜底窗口（分片数） */
const FALLBACK_MAX_SEGMENTS = 200;
const PROGRESS_EMIT_INTERVAL_MS = 250;
const EVICT_INTERVAL_MS = 15_000;

/** 纯函数：按累计时长定位时间点对应的分片下标（第一个「累计结束 ≥ t」的分片） */
export function indexAtTime(durations: number[], time: number): number {
  let acc = 0;
  for (let i = 0; i < durations.length; i++) {
    acc += durations[i];
    if (acc >= time) return i;
  }
  return Math.max(0, durations.length - 1);
}

/**
 * 纯函数：计算预取窗口 [fromIdx, toIdx)（左闭右开）。
 * horizonSeconds = 0 表示无限（铺到片尾）；时长全缺失时按 FALLBACK_MAX_SEGMENTS 兜底。
 */
export function computeWindow(
  durations: number[],
  currentTime: number,
  horizonSeconds: number,
  lookBehindSeconds = LOOK_BEHIND_SECONDS_DEFAULT
): { fromIdx: number; toIdx: number } {
  const total = durations.reduce((s, d) => s + d, 0);
  const cur = Math.max(0, Math.min(currentTime, total));
  const fromIdx = indexAtTime(durations, Math.max(0, cur - lookBehindSeconds));
  // 时长数据不可信（全 0，累计时长恒为 0）时按数量兜底，避免无限窗口
  if (total === 0) {
    return { fromIdx, toIdx: Math.min(durations.length, fromIdx + FALLBACK_MAX_SEGMENTS) };
  }
  if (horizonSeconds <= 0) return { fromIdx, toIdx: durations.length };
  const toTime = Math.min(total, cur + horizonSeconds);
  const toIdx = Math.min(durations.length, indexAtTime(durations, toTime) + 1);
  return { fromIdx, toIdx };
}

export function shouldPrefetch(): boolean {
  const conn = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (!conn) return true;
  if (conn.saveData) return false;
  if (conn.effectiveType && /^(slow-)?2g$/.test(conn.effectiveType)) return false;
  return true;
}

export class VideoPrefetcher {
  private generation = 0;
  private abort = new AbortController();
  private throttled = false;
  private waiters: Array<() => void> = [];
  private stats: PrefetchStats = { state: 'idle', cached: 0, total: 0, bytes: 0 };
  private onProgress?: (stats: PrefetchStats) => void;
  private lastEmit = 0;

  /** 幂等入口：窗口已覆盖请求时不重建，否则中止当前运行并重开 */
  ensure(options: PrefetchOptions): void {
    const settings = loadCacheSettings();
    if (!settings.enabled || !shouldPrefetch()) {
      this.setState({ state: 'disabled', cached: 0, total: 0, bytes: 0 });
      return;
    }
    const horizon = options.horizonSeconds ?? settings.horizonSeconds;
    const descriptor: RunDescriptor = { m3u8Url: options.m3u8Url, episodeKey: options.episodeKey, horizonSeconds: horizon };

    // 幂等判断：先确认是同一个运行（同集、同清单、同窗口长度），再看窗口罩不罩得住新锚点。
    // - parsing：窗口还没算出来，无从判断覆盖——只在锚点基本没变时复用，省掉「刚起跑
    //   就被第二次 ensure abort」那次白扔的拉取与解析；锚点变了必须重建，否则会一直
    //   把窗口算在旧位置上，直到队列耗尽才有机会纠正；
    // - running：窗口已知，按**本次传入**的播放头判断前向余量。这里不能用
    //   this.currentTime——它只在 run() 里赋过一次值，播放头跑出去后仍按建窗时的
    //   位置判定，会一路误判「还够用」而不再重建。
    const sameRun =
      !!this.descriptor &&
      this.descriptor.m3u8Url === descriptor.m3u8Url &&
      this.descriptor.episodeKey === descriptor.episodeKey &&
      this.descriptor.horizonSeconds === descriptor.horizonSeconds;
    if (sameRun) {
      if (
        this.stats.state === 'parsing' &&
        Math.abs(options.currentTime - this.currentTime) < ANCHOR_EPSILON_SECONDS
      ) {
        return;
      }
      if (
        this.stats.state === 'running' &&
        options.currentTime + FORWARD_MARGIN_SECONDS < this.windowToTime &&
        options.currentTime >= this.windowFromTime
      ) {
        return;
      }
    }

    void this.run(options, settings, descriptor);
  }

  stop(): void {
    this.generation += 1;
    this.abort.abort();
    this.releaseWaiters();
    this.setState({ state: 'idle', cached: 0, total: 0, bytes: 0 });
  }

  /** 播放卡顿（video:waiting）时临时让出带宽；playing / 暂停黄金窗口时解除 */
  setThrottled(value: boolean): void {
    this.throttled = value;
    if (!value) this.releaseWaiters();
  }

  getStats(): PrefetchStats {
    return this.stats;
  }

  // —— 内部运行时状态 ——
  private descriptor?: RunDescriptor;
  private currentTime = 0;
  private windowFromTime = 0;
  private windowToTime = 0;

  private setState(next: PrefetchStats): void {
    this.stats = next;
    const now = Date.now();
    if (now - this.lastEmit >= PROGRESS_EMIT_INTERVAL_MS || next.state !== 'running') {
      this.lastEmit = now;
      this.onProgress?.(next);
    }
  }

  /** 唤醒所有因节流而挂起的 worker；stop / 新 run 也要唤醒，避免旧世代永久悬挂 */
  private releaseWaiters(): void {
    const waiters = this.waiters.splice(0);
    for (const resolve of waiters) resolve();
  }

  private waitForResume(generation: number): Promise<void> {
    if (!this.throttled || generation !== this.generation) return Promise.resolve();
    return new Promise((resolve) => {
      this.waiters.push(resolve);
    });
  }

  private async run(options: PrefetchOptions, settings: CacheSettings, descriptor: RunDescriptor): Promise<void> {
    const generation = ++this.generation;
    this.abort.abort();
    this.releaseWaiters();
    this.abort = new AbortController();
    this.onProgress = options.onProgress;
    this.descriptor = descriptor;
    this.currentTime = options.currentTime;
    this.setState({ state: 'parsing', cached: 0, total: 0, bytes: 0 });

    void ensurePersistentStorage();

    let parsed: ParsedPlaylist;
    try {
      parsed = await parseM3u8Playlist(options.m3u8Url);
    } catch (err) {
      if (generation !== this.generation) return;
      this.setState({
        state: 'error',
        cached: 0,
        total: 0,
        bytes: 0,
        message: err instanceof Error ? err.message : 'm3u8 解析失败',
      });
      return;
    }
    if (generation !== this.generation) return;
    if (parsed.byterange) {
      this.setState({ state: 'error', cached: 0, total: 0, bytes: 0, message: '该集使用 BYTERANGE 分片，不支持本地缓存' });
      return;
    }

    const durations = parsed.segments.map((s) => s.duration);
    const horizon = descriptor.horizonSeconds;
    const { fromIdx, toIdx } = computeWindow(durations, options.currentTime, horizon, options.lookBehindSeconds);
    this.windowFromTime = durations.slice(0, fromIdx).reduce((s, d) => s + d, 0);
    this.windowToTime = durations.slice(0, toIdx).reduce((s, d) => s + d, 0);
    this.currentTime = options.currentTime;

    // 队列：先从播放位置向前（播放器马上要用的排在最前），再由近及远回看。
    // 不能从窗口起点开始排：窗口起点在播放位置往回 30 秒，那样每次起播或 seek 后的第一轮
    // 并发都会耗在播放位置后面的分片上，播放器真正需要的下一片只能自己另开连接下载。
    const curIdx = Math.min(toIdx, indexAtTime(durations, options.currentTime));
    const queue: Array<{ url: string; index: number }> = [];
    for (let i = curIdx; i < toIdx; i++) queue.push({ url: parsed.segments[i].url, index: i + 1 });
    for (let i = Math.max(0, curIdx - 1); i >= 0; i--) {
      const behindStart = durations.slice(0, i).reduce((s, d) => s + d, 0);
      if (options.currentTime - behindStart > (options.lookBehindSeconds ?? 30)) break;
      queue.push({ url: parsed.segments[i].url, index: i + 1 });
    }
    // 去重（回看与前向窗口重叠的片段）
    const seen = new Set<string>();
    const taskQueue = queue.filter((t) => {
      const key = buildSegmentCacheKey(t.url);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });

    // 「插队」机制：6 路并发会占满浏览器对同一站点的连接上限，播放器自己的请求就得排队等连接；
    // hls.js 10 秒收不到首字节会取消并重试，网络慢时表现为长时间卡住。所以播放器缺哪一片，
    // 就让预取器把这一片排到最前面立即下载，并中止最近开始的一个预取下载来腾出连接。
    type PrefetchTask = { url: string; index: number };
    const urgentTasks: PrefetchTask[] = [];
    // 正在下载的分片及其控制器。中止时要能把它放回队列，否则已经下了一半的分片就白下了
    const downloading: Array<{ controller: AbortController; task: PrefetchTask }> = [];
    const abortActive = (): void => {
      downloading.splice(0).forEach((item) => item.controller.abort());
    };
    this.abort.signal.addEventListener('abort', abortActive);
    const handleUrgent = (url: string): boolean => {
      if (generation !== this.generation) return false;
      const idx = taskQueue.findIndex((task) => task.url === url);
      // 只接自己队列里的分片（下一集的预取器不接手）；已经处理过的也不接，由播放器自己下载
      if (idx < cursor) return false;
      const task = taskQueue[idx];
      taskQueue.splice(idx, 1);
      urgentTasks.unshift(task);
      // 腾一条连接：中止最近开始的一个下载，并把它放回队列（之后由空出来的工作线程重下），
      // 否则这一片的数据白下、缓存里还会留个洞。
      const victim = downloading.pop();
      if (victim) {
        victim.controller.abort();
        taskQueue.push(victim.task);
      }
      return true;
    };
    urgentHandlers.add(handleUrgent);

    this.setState({ state: 'running', cached: 0, total: taskQueue.length, bytes: 0 });
    let cursor = 0;
    let cached = 0;
    let bytes = 0;
    let lastEvict = Date.now();
    // 并发数可在设置中调整（默认 6，即上限）。浏览器对同一站点最多同时建立 6 个连接，
    // 播放器需要的分片直接等预取器的下载结果，一般不需要另占连接。
    const concurrency = Math.min(
      options.concurrency ?? settings.concurrency ?? DEFAULT_CACHE_CONCURRENCY,
      CACHE_CONCURRENCY_MAX
    );

    const worker = async (): Promise<void> => {
      for (;;) {
        if (generation !== this.generation) return;
        // 插队任务（播放器正等着）不受「卡顿时让出带宽」的暂停影响，立即处理
        let task = urgentTasks.shift();
        if (!task) {
          if (cursor >= taskQueue.length) return;
          await this.waitForResume(generation);
          if (generation !== this.generation) return;
          if (cursor >= taskQueue.length) return;
          task = taskQueue[cursor++];
        }
        if (!task) return;
        const key = buildSegmentCacheKey(task.url);
        // 窗口重建 / seek / 暂停（horizon=0）都会把早已缓存过的分片重新排进队列。
        // 命中直接跳过网络；touchMeta 刷新 LRU，避免「命中越多越容易被淘汰」。
        if (await hasCachedSegment(key)) {
          void touchMeta(key);
          cached += 1;
          this.setState({ state: 'running', cached, total: taskQueue.length, bytes });
          continue;
        }
        const started = performance.now();
        try {
          // 播放器正在下载同一片时直接等它的结果，不再重复下载
          let pending = getInflightSegment(key);
          if (!pending) {
            const controller = new AbortController();
            const entry = { controller, task };
            downloading.push(entry);
            pending = trackInflightSegment(
              key,
              fetch(task.url, { signal: controller.signal, headers: { Accept: '*/*' } })
                .then((res) => {
                  if (!res.ok) throw new Error('HTTP ' + res.status);
                  return res.arrayBuffer();
                })
                .finally(() => {
                  const at = downloading.indexOf(entry);
                  if (at >= 0) downloading.splice(at, 1);
                })
            );
          } else {
            // 等的是别人的下载：加一层超时，对方挂起时放弃等待（本片留到下一轮再取）
            pending = Promise.race([
              pending,
              new Promise<ArrayBuffer>((_resolve, reject) => {
                setTimeout(() => reject(new Error('等待在途分片超时')), INFLIGHT_WAIT_TIMEOUT_MS);
              }),
            ]);
          }
          const buffer = await pending;
          if (generation !== this.generation) return;
          const costMs = performance.now() - started;
          const result = await putCachedSegmentResilient(key, buffer, {
            episodeKey: options.episodeKey,
            index: task.index,
            costMs,
            settings,
          });
          if (result === 'ok') {
            cached += 1;
            bytes += buffer.byteLength;
            this.setState({ state: 'running', cached, total: taskQueue.length, bytes });
          } else if (result === 'quota') {
            this.setState({ state: 'done', cached, total: taskQueue.length, bytes, message: '存储空间已满，已停止预取' });
            this.generation += 1; // 终止其他 worker
            return;
          }
        } catch {
          // 单分片失败不中断队列（网络抖动/源限流），播放侧有自己的重试
          if (generation !== this.generation) return;
        }
        // 周期性触发 LRU 淘汰（写放大与配额的双保险）
        if (Date.now() - lastEvict > EVICT_INTERVAL_MS) {
          lastEvict = Date.now();
          void enforceQuota(settings);
        }
      }
    };

    try {
      await Promise.all(Array.from({ length: concurrency }, worker));
    } finally {
      urgentHandlers.delete(handleUrgent);
      this.abort.signal.removeEventListener('abort', abortActive);
    }
    if (generation !== this.generation) return;
    this.setState({
      state: 'done',
      cached,
      total: taskQueue.length,
      bytes,
      message: cached < taskQueue.length ? '部分分片未缓存（源不可达或存储受限）' : undefined,
    });
  }
}

/** 全站单例：当前集的预取器 */
let currentPrefetcher: VideoPrefetcher | undefined;
export function getVideoPrefetcher(): VideoPrefetcher {
  currentPrefetcher ??= new VideoPrefetcher();
  return currentPrefetcher;
}

/** 独立单例：下一集预热（避免打断当前集的预取队列） */
let nextEpisodePrefetcher: VideoPrefetcher | undefined;
export function getNextEpisodePrefetcher(): VideoPrefetcher {
  nextEpisodePrefetcher ??= new VideoPrefetcher();
  return nextEpisodePrefetcher;
}