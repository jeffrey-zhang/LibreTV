import { fetchWithSafeRedirects } from './fetch-utils';
import { makeAbsolute } from './m3u8';
import { hasCachedSegment, isCacheableSegment, putCachedSegmentFromStream } from './segment-cache';

/**
 * 服务端预取器（加速器）。
 *
 * 之前服务端缓存是「被动」的：播放器请求哪一片，才回源取哪一片。首片仍要等采集站，
 * 采集站一抖，播放器就卡——客户端自己的预取也救不了，因为它同样要排采集站的队。
 *
 * 现在播放一开始，服务端就按 6 路并发把后面的分片先下到本地缓存里，
 * 播放器要哪片基本都能直接命中，卡顿只取决于本机磁盘而不是采集站。
 * 播放器拖动进度条时，通过它请求的那一片把播放位置告诉服务端，预取窗口跟着移动。
 */

const ENABLED = process.env.SERVER_PREFETCH !== '0';

function envInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = raw?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  const n = Number(text);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
}

/**
 * 同时下载的分片数。默认保持 6：浏览器的 6 是同域连接限制，服务端本无此约束，
 * 但当前现场先保守，不提到 8~10，避免 4 个会话叠加把采集站打爆。
 */
const CONCURRENCY = envInt(process.env.SERVER_PREFETCH_CONCURRENCY, 6, 1, 12);
/**
 * 从播放位置往后预取的片数上限。默认 100 片（原来 300 片 ≈ 600MB/会话，过于激进；
 * 用户看 5 分钟就走会浪费几百 MB 回源流量）。可用 SERVER_PREFETCH_AHEAD 覆盖。
 *
 * 本轮刻意不做：退避熔断、变体对齐（ABR 选档）、广告对齐——均属 P3 范围。
 */
const AHEAD_SEGMENTS = envInt(process.env.SERVER_PREFETCH_AHEAD, 100, 5, 5000);
/** 多久没有播放动静就停止预取（毫秒） */
const IDLE_MS = envInt(process.env.SERVER_PREFETCH_IDLE_MS, 10 * 60 * 1000, 30_000, 6 * 3600 * 1000);
/** 单个分片下载超时 */
const SEGMENT_TIMEOUT_MS = envInt(process.env.SERVER_PREFETCH_TIMEOUT_MS, 15_000, 3000, 120_000);
/** 同时存在的预取会话软顶：超过它就只淘汰「闲置」会话，保护用户正在看/暂停中的 */
const MAX_SESSIONS = 4;
/**
 * 会话硬顶（软顶的 2 倍）：到硬顶时**无条件**淘汰，保证「切台狂点」不会把并发堆到几十路。
 *
 * 为什么必须有硬顶：每个会话都会开 `SERVER_PREFETCH_CONCURRENCY`（默认 6）路并发。
 * 只保留「跳过活跃会话」这一条软规则时，上游一旦钉住不返回（慢源/被限流），所有会话
 * 都是 `running > 0` → 一个都不可淘汰 → 连续切台 10 次就有 14 个会话（实测基线+14），
 * 最坏 84 路并发打同一批源，正好是本模块注释里要避免的「把采集站打挂」。
 * 硬顶只在极端情况下生效，正常使用（≤4 个会话）完全不受影响。
 */
const MAX_SESSIONS_HARD = MAX_SESSIONS * 2;
/**
 * 淘汰会话时的「刚活动过」保护窗口：60 秒内有播放动静的会话不踢。
 * 用户暂停两分钟后回来继续看是常态，踢掉它等于让预取窗口凭空消失。
 */
const SESSION_EVICT_GRACE_MS = 60_000;

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';

/**
 * 从播放列表文本里取分片地址（相对地址按 baseUrl 解析）；master 列表返回空。
 *
 * 这是**同步的最简提取**：预取器只需要「有哪些分片」，不需要 EXTINF 时长、
 * AES-128 密钥或 BYTERANGE。完整解析（含这些）在 `m3u8-parse.ts` 的
 * `parseM3u8Playlist`，两者共用 `makeAbsolute` 做绝对化，避免同一分片在
 * 「预取侧」与「下载侧」算出两个不同的地址（那会导致缓存永远命中不上）。
 */
export function parsePlaylistSegments(text: string, baseUrl: string): string[] {
  if (!text || text.includes('#EXT-X-STREAM-INF')) return [];
  const out: string[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const absolute = makeAbsolute(line, baseUrl);
    if (absolute) out.push(absolute);
  }
  return out;
}

interface WarmSession {
  key: string;
  segments: string[];
  /** 下一个要取的片 */
  cursor: number;
  /** 播放器当前所在的片 */
  playhead: number;
  running: number;
  done: number;
  failed: number;
  lastActive: number;
  stopped: boolean;
}

const sessions = new Map<string, WarmSession>();
/** 分片地址 → 会话，用于播放器请求时定位播放位置 */
const segmentIndex = new Map<string, { session: WarmSession; index: number }>();
/** 正在预取的分片 → 完成信号。播放器要同一片时等它，不要重复回源（否则同一片下两遍，互相抢带宽） */
const warming = new Map<string, Promise<void>>();

/** 某一片是否正在被预取；有则返回其完成信号 */
export function getWarmPromise(url: string): Promise<void> | undefined {
  return warming.get(url);
}

function sessionKeyOf(segments: string[]): string {
  return segments[0] + '|' + segments.length;
}

function stopSession(session: WarmSession): void {
  session.stopped = true;
  sessions.delete(session.key);
  for (const [url, entry] of segmentIndex) {
    if (entry.session === session) segmentIndex.delete(url);
  }
}

/**
 * 挑一个要淘汰的会话（软顶/硬顶双阈值）。返回 null 表示本次不淘汰。
 *
 * 两层分工：
 * - **软顶**（`MAX_SESSIONS`）：只淘汰「闲置」会话（`running === 0` 且 60s 内没动静），
 *   保护用户正在看的、以及刚暂停还没走的；全都不可淘汰就返回 null —— 宁可多留一个会话，
 *   也不要踢掉用户正在看的那条（这条规则解决的是体验）。
 * - **硬顶**（`MAX_SESSIONS_HARD`）：无条件淘汰 `lastActive` 最小的那个，哪怕它在下载、
 *   哪怕它刚活动过。硬顶解决的是**资源**：不设它的话，上游钉住时所有会话都不可淘汰，
 *   会话数与会话数×6 的上游并发会无界增长。
 *   被淘汰会话的在途 fetch 不会立刻消失（worker 卡在 await 上），但每个 fetch 都有
 *   `headerTimeoutMs`（默认 15s）兜底，所以硬顶保证「增长立刻有界、存量在一个头超时窗口内收敛」。
 */
function pickEvictionVictim(now: number): WarmSession | null {
  const all = [...sessions.values()];
  if (sessions.size >= MAX_SESSIONS_HARD) {
    const oldest = all.sort((a, b) => a.lastActive - b.lastActive)[0];
    return oldest ?? null;
  }
  if (sessions.size >= MAX_SESSIONS) {
    const evictable = all
      .filter((s) => s.running === 0 && now - s.lastActive >= SESSION_EVICT_GRACE_MS)
      .sort((a, b) => a.lastActive - b.lastActive);
    return evictable[0] ?? null;
  }
  return null;
}

/** 开一个预取会话（同一个播放列表重复调用是幂等的） */
export function startServerWarm(segments: string[]): void {
  if (!ENABLED || segments.length === 0) return;
  const key = sessionKeyOf(segments);
  const existing = sessions.get(key);
  if (existing) {
    existing.lastActive = Date.now();
    return;
  }
  // 软顶保护体验（别踢正在看的），硬顶保护资源（别把并发堆到几十路），见 pickEvictionVictim
  const victim = pickEvictionVictim(Date.now());
  if (victim) stopSession(victim);
  const session: WarmSession = {
    key,
    segments,
    // 第 0 片留给播放器即时回源：manifest 一到播放器就要 seg0，
    // 预热若也抢 seg0，播放器会命中 warm-wait 白等最多 2.5s，慢源首帧反而更慢。
    cursor: 1,
    playhead: 0,
    running: 0,
    done: 0,
    failed: 0,
    lastActive: Date.now(),
    stopped: false,
  };
  sessions.set(key, session);
  segments.forEach((url, index) => segmentIndex.set(url, { session, index }));
  void runSession(session);
}

async function fetchIntoCache(url: string): Promise<void> {
  const task = fetchOnce(url).finally(() => {
    if (warming.get(url) === task) warming.delete(url);
  });
  warming.set(url, task);
  await task;
}

async function fetchOnce(url: string): Promise<void> {
  try {
    const result = await fetchWithSafeRedirects(
      url,
      { headers: { 'User-Agent': UA, Accept: '*/*' } },
      // 只对响应头限时：预取是后台任务，慢分片应该让它慢慢下完，
      // 用整链死线会把 15s 内下不完的正常分片丢掉（与代理路径同一口径）。
      { headerTimeoutMs: SEGMENT_TIMEOUT_MS }
    );
    if (!result.res.ok || !result.res.body) return;
    // 流式写盘：内存占用与分片大小无关，24 路并发也不会堆出百 MB 峰值
    await putCachedSegmentFromStream(url, result.res.body);
  } catch { /* 单片失败不影响后续 */ }
}

async function runSession(session: WarmSession): Promise<void> {
  const worker = async (): Promise<void> => {
    for (;;) {
      if (session.stopped) return;
      if (Date.now() - session.lastActive > IDLE_MS) {
        stopSession(session);
        return;
      }
      // 预取窗口：从播放位置往后 AHEAD_SEGMENTS 片
      const limit = Math.min(session.segments.length, session.playhead + AHEAD_SEGMENTS);
      if (session.cursor >= limit) {
        // 追上播放位置了：等播放器再往前走（noteSegmentPlayed 会推进 playhead）
        if (session.cursor >= session.segments.length) {
          stopSession(session);
          return;
        }
        await new Promise((r) => setTimeout(r, 1000));
        continue;
      }
      const index = session.cursor++;
      const url = session.segments[index];
      if (!url || !isCacheableSegment(url)) {
        continue;
      }
      // 只 stat 判断存在性（原来用 getCachedSegment 会把整片读进内存再丢掉）。
      // touch:false —— 这是「将来要播的片备好了没」，不是「用户看过这片」；
      // 若也刷 mtime，窗口内 100 个没人看过的分片都会被标成「最近使用」，LRU 语义失真。
      if (await hasCachedSegment(url, { touch: false })) {
        session.done += 1;
        continue;
      }
      session.running += 1;
      await fetchIntoCache(url);
      session.running -= 1;
      session.done += 1;
      session.lastActive = Date.now();
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

/**
 * 播放器请求了某一片：把它当作播放位置，预取窗口跟着移动。
 * 拖回前面时（cursor 已经跑远）立即回退，避免继续下已经不需要的部分。
 *
 * 返回该片是否属于某个预取会话。属于时它就是当前播放头片——播放器自己即时回源，
 * 预取从下一片开始；调用方据此跳过 warm-wait，避免慢源首片多等 2.5s。
 * 续播（从非 0 片开始）同样适用：noteSegmentPlayed 会把 cursor 推到 index+1，
 * 预热不再抢播放器正在拉的那一，也不会让它白等。
 */
export function noteSegmentPlayed(url: string): boolean {
  const entry = segmentIndex.get(url);
  if (!entry || entry.session.stopped) return false;
  const { session, index } = entry;
  session.playhead = index;
  session.lastActive = Date.now();
  // 播放头这一片由播放器自己取：预取游标至少推到下一片，避免两边同时回源同一片
  const nextCursor = index + 1;
  if (session.cursor < nextCursor) session.cursor = nextCursor;
  // 往前拖：窗口内已跑过的部分不用回退重下（多半已在缓存里），只在超出窗口时回退
  if (session.cursor > index + AHEAD_SEGMENTS) session.cursor = nextCursor;
  return true;
}

/**
 * 从一份播放列表开始预取。
 * master 列表（多码率）先取第一个变体，再按变体的分片预取——
 * 与播放器实际会选的那一路一致，预取才有效。
 */
export function warmFromPlaylist(text: string, baseUrl: string): void {
  if (!ENABLED || !text) return;
  const segments = parsePlaylistSegments(text, baseUrl);
  if (segments.length > 0) {
    startServerWarm(segments);
    return;
  }
  if (!text.includes('#EXT-X-STREAM-INF')) return;
  const variantLine = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l && !l.startsWith('#'));
  if (!variantLine) return;
  let variantUrl: string;
  try {
    variantUrl = new URL(variantLine, baseUrl).href;
  } catch {
    return;
  }
  void (async () => {
    try {
      const res = await fetchWithSafeRedirects(variantUrl, {
        headers: { 'User-Agent': UA, Accept: '*/*' },
        // 变体清单是文本（通常 < 5KB），整链 15s 死线在这里可以接受：不存在
        // 「切断慢速大文件」的问题，加看门狗反而是多一层复杂度。真正需要看门狗的是
        // 分片下载（见 fetchOnce 的 headerTimeoutMs）。
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.res.ok) return;
      const variantText = await res.res.text();
      const segs = parsePlaylistSegments(variantText, res.finalUrl);
      if (segs.length > 0) startServerWarm(segs);
    } catch { /* 预取失败不影响播放 */ }
  })();
}
export function getWarmStats(): {
  enabled: boolean;
  concurrency: number;
  sessions: number;
  detail: Array<{ total: number; playhead: number; cursor: number; done: number; running: number }>;
} {
  return {
    enabled: ENABLED,
    concurrency: CONCURRENCY,
    sessions: sessions.size,
    detail: [...sessions.values()].map((s) => ({
      total: s.segments.length,
      playhead: s.playhead,
      cursor: s.cursor,
      done: s.done,
      running: s.running,
    })),
  };
}