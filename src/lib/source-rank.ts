import type { AggregatedPlay } from './aggregate';
import { fetchUpstream } from './fetch-utils';
import { qualityCacheKey, readQualityCache, writeQualityCache } from './quality-cache';
import { parseBestHeight, probeHeaders, readTextPrefix } from './quality-probe';
import type { RankedSource, SourceConfig } from './types';

export type { RankedSource } from './types';

/**
 * 多源测速择优：给一组来源排序，供「自动选最优源」与「自动 fallback」使用。
 *
 * 排序规则（严格按此，不引入权重魔数）：
 * 1. 清晰度第一：height 降序（1080 > 720 > 480 > 未知）；
 * 2. 同清晰度看速度：首字节时间 ttfbMs 升序；
 * 3. 未知清晰度排在已知之后；不可用（探测失败/超时）永远排最后；
 * 4. 同分保持原始顺序（稳定排序）。
 *
 * 探测刻意做得很轻：只对每个源的**第一集 m3u8** 发一次请求，记首字节耗时并解析
 * `#EXT-X-STREAM-INF`。不下载分片、不解析 SPS——那是 `/api/quality` 的深度探测，
 * 单条要 3~5 跳，放进「点开影片就排序」的主链路上必然拖慢起播。
 */

/** 单条轻量探测的默认超时：m3u8 通常 < 1KB，6s 足够跨一次冷启动 */
const DEFAULT_PROBE_TIMEOUT_MS = 6000;

/** 探测预算默认值：预算内没探完的源标记「未探测」但仍可用，不能因为慢就排除 */
const DEFAULT_PROBE_BUDGET_MS = 3000;

/** 探测并发：与 /api/quality 的 CONCURRENCY 一致，避免同一采集站被瞬时打满限流 */
const PROBE_CONCURRENCY = 3;

/** m3u8 只读头部：master playlist 通常 < 1KB，媒体列表也只需档位信息 */
const M3U8_MAX_BYTES = 64 * 1024;

/** 速度分的上限跨度：ttfb 越小分越高，超过该值不再继续扣分（避免负分影响比较） */
const SPEED_SPAN = 500_000;

/** 不可用源的基准分：低于任何可用源（可用源最低为 0） */
const UNAVAILABLE_BASE = -1_000_000_000;

export interface RankOptions {
  /** 单条探测超时（毫秒），默认 6000 */
  timeoutMs?: number;
  /** 探测总预算（毫秒），默认 3000；超预算未探完的源标记未探测但仍可用 */
  probeBudget?: number;
  /** 最多探测多少个源（其余按「未探测」参与排序），默认不限制 */
  maxCandidates?: number;
  /** 影片 id（跨源共用一个 id 时传这个），用作画质缓存键 */
  vodId?: string;
  /** 每个源各自的影片 id（聚合 id 场景，各站 id 不同），优先于 vodId */
  vodIds?: Record<string, string>;
  /** 调用方中断（客户端断开 / 上层死线） */
  signal?: AbortSignal;
}

/** —— 环境变量（全部可选，读取时求值，便于测试与热更新） —— */

function envNumber(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : fallback;
}

/** RANK_ENABLED=0 关闭自动择优，退回「按详情原始顺序」的旧行为 */
export function rankEnabled(): boolean {
  return process.env.RANK_ENABLED !== '0';
}

/** RANK_PROBE_BUDGET_MS：探测预算，超时未探完的源仍可用但排后 */
export function rankProbeBudgetMs(): number {
  return envNumber('RANK_PROBE_BUDGET_MS', DEFAULT_PROBE_BUDGET_MS);
}

/** RANK_FALLBACK_MS：起播超过该值自动切下一个源（0 关闭） */
export function rankFallbackMs(): number {
  return envNumber('RANK_FALLBACK_MS', 3000);
}

/** RANK_MAX_CANDIDATES：参与探测的源上限，避免一次探测太多 */
export function rankMaxCandidates(): number {
  const value = envNumber('RANK_MAX_CANDIDATES', 5);
  return value > 0 ? value : 5;
}

/**
 * 排序分：把「清晰度 → 速度 → 可用性」压成一个可比较的数，越大越优。
 *
 * - 不可用：固定负基准再按原始下标递减，保证永远排最后且彼此保持原顺序；
 * - 可用：`height * 1e6 + 速度分`。1e6 远大于速度分上限（5e5），所以清晰度严格优先；
 *   未知清晰度 height=0，速度分最多 5e5，仍低于任何已知档位（720 → 7.2e8）；
 * - 未探测（ttfbMs 缺失）速度分记 0：同清晰度下排在「已探测且更快」的源之后。
 */
export function rankScoreOf(
  input: { available: boolean; height?: number; ttfbMs?: number },
  index: number
): number {
  if (!input.available) return UNAVAILABLE_BASE - index;
  const heightPart = (input.height ?? 0) * 1_000_000;
  const speedPart =
    input.ttfbMs === undefined
      ? 0
      : Math.max(1, SPEED_SPAN - Math.min(Math.round(input.ttfbMs), SPEED_SPAN - 1));
  return heightPart + speedPart;
}

interface ProbeOutcome {
  height?: number;
  ttfbMs?: number;
  error?: string;
  /** 预算/客户端中断：不算失败，也不写缓存 */
  aborted?: boolean;
  /** 非 m3u8（mp4 直链等）：轻量探测不适用，按「未探测」处理 */
  skipped?: boolean;
}

/**
 * 同一条「源 + 影片」的探测在进程内合并：
 * 缓存只在探测完成后才写入，并发的重复请求会同时 miss、各打一遍源站，缓存本身挡不住。
 */
const inflight = new Map<string, Promise<ProbeOutcome>>();

/** 探测异常 → 可读原因（超时单独归一，前端与日志都靠它区分「慢」与「拒绝」） */
function describeProbeError(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === 'TimeoutError' || err.name === 'AbortError' || /timeout|超时/i.test(err.message)) {
      return '请求超时';
    }
    return err.message || '探测失败';
  }
  return '探测失败';
}

/** 轻量探测单个源：拉第一集 m3u8 → 记首字节耗时 + 解析清晰度，结果写共用画质缓存 */
async function probeSource(
  source: SourceConfig,
  episodeUrl: string,
  cacheId: string,
  timeoutMs: number,
  signal: AbortSignal
): Promise<ProbeOutcome> {
  if (!/^https?:\/\//i.test(episodeUrl)) return { skipped: true };
  // 只探 m3u8：mp4 直链要读 moov 才知道分辨率，代价与「起播前排序」不相称
  if (!/\.m3u8([?#]|$)/i.test(episodeUrl)) return { skipped: true };

  const key = qualityCacheKey(source, cacheId);
  const cached = readQualityCache(key);
  if (cached) return { height: cached.height, ttfbMs: cached.ttfbMs, error: cached.error };

  const running = inflight.get(key);
  if (running) return running;

  const task = (async (): Promise<ProbeOutcome> => {
    const startedAt = performance.now();
    try {
      const res = await fetchUpstream(episodeUrl, {
        timeoutMs,
        headers: probeHeaders(source),
        signal,
      });
      const ttfbMs = Math.round(performance.now() - startedAt);
      if (!res.ok) {
        const error = `HTTP ${res.status}`;
        writeQualityCache(key, { error, ttfbMs });
        return { error, ttfbMs };
      }
      const text = await readTextPrefix(res, M3U8_MAX_BYTES);
      const height = parseBestHeight(text);
      writeQualityCache(key, { height, ttfbMs });
      return { height, ttfbMs };
    } catch (err) {
      // 预算用尽 / 客户端断开：不缓存，也不当作源不可用
      if (signal.aborted) return { aborted: true };
      const error = describeProbeError(err);
      const ttfbMs = Math.round(performance.now() - startedAt);
      writeQualityCache(key, { error, ttfbMs });
      return { error, ttfbMs };
    } finally {
      inflight.delete(key);
    }
  })();

  inflight.set(key, task);
  return task;
}

/** 定长并发池：worker 自行兜住异常，池子不会因为单条失败中断 */
async function runPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let cursor = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  });
  await Promise.all(lanes);
}

interface ProbeTarget {
  source: SourceConfig;
  play: AggregatedPlay;
  cacheId: string;
}

/**
 * 给一组来源排序。
 *
 * `plays` 来自 `aggregateDetail`（已带 episodes），所以这里不再查详情——
 * 详情是必要开销但只该付一次，重复拉只会拖慢接口并触发源站限流。
 */
export async function rankSources(
  sources: SourceConfig[],
  plays: AggregatedPlay[],
  opts: RankOptions = {}
): Promise<RankedSource[]> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const budget = opts.probeBudget ?? DEFAULT_PROBE_BUDGET_MS;
  const maxProbe = opts.maxCandidates && opts.maxCandidates > 0 ? opts.maxCandidates : Number.POSITIVE_INFINITY;

  const sourceByKey = new Map(sources.map((source) => [source.key, source]));
  const targets: ProbeTarget[] = [];

  // 探测目标按「原始顺序」取前 N 个：没有速度数据时，原始顺序本身就是一种先验
  for (const play of plays) {
    if (targets.length >= maxProbe) break;
    const source = sourceByKey.get(play.sourceKey);
    if (!source || play.episodes.length === 0) continue;
    const cacheId = opts.vodIds?.[play.sourceKey] ?? opts.vodId ?? play.episodes[0];
    targets.push({ source, play, cacheId });
  }

  const outcomes = new Map<string, ProbeOutcome>();
  if (targets.length > 0) {
    const budgetController = new AbortController();
    const signal = opts.signal
      ? AbortSignal.any([opts.signal, budgetController.signal])
      : budgetController.signal;

    let budgetTimer: ReturnType<typeof setTimeout> | null = null;
    const budgetHit = new Promise<'budget'>((resolve) => {
      budgetTimer = setTimeout(() => resolve('budget'), budget);
    });

    const all = runPool(targets, PROBE_CONCURRENCY, async (target) => {
      const outcome = await probeSource(target.source, target.play.episodes[0], target.cacheId, timeoutMs, signal);
      outcomes.set(target.play.sourceKey, outcome);
    }).then(() => 'done' as const);

    const winner = await Promise.race([all, budgetHit]);
    if (budgetTimer) clearTimeout(budgetTimer);
    // 预算用尽：中断在途探测（它们不再影响本次排序，也不写失败缓存），直接按未探测处理
    if (winner === 'budget') budgetController.abort(new DOMException('探测预算用尽', 'TimeoutError'));
  }

  const items: RankedSource[] = plays.map((play, index) => {
    const source = sourceByKey.get(play.sourceKey);
    const base: RankedSource = {
      sourceKey: play.sourceKey,
      sourceName: play.sourceName,
      episodes: play.episodes,
      score: 0,
      available: true,
      probed: false,
      vodId: opts.vodIds?.[play.sourceKey] ?? opts.vodId,
      sourceUrl: source?.url,
      sourceDetail: source?.detail,
    };

    if (!source) {
      // 源配置已被删除：保留线路但标记不可用（TVBox 仍能看到这条线路的存在）
      const item = { ...base, available: false, error: '未知的源' };
      return { ...item, score: rankScoreOf(item, index) };
    }
    if (play.episodes.length === 0) {
      const item = { ...base, available: false, error: '无播放资源' };
      return { ...item, score: rankScoreOf(item, index) };
    }

    const outcome = outcomes.get(play.sourceKey);
    if (!outcome || outcome.aborted || outcome.skipped) {
      // 未探测 / 不适用：仍可用，只是没有清晰度与速度数据（排序时放已知之后）
      return { ...base, score: rankScoreOf(base, index) };
    }
    if (outcome.error) {
      const item = { ...base, available: false, error: outcome.error, probed: true, ttfbMs: outcome.ttfbMs };
      return { ...item, score: rankScoreOf(item, index) };
    }
    const item: RankedSource = {
      ...base,
      height: outcome.height,
      ttfbMs: outcome.ttfbMs,
      probed: true,
    };
    return { ...item, score: rankScoreOf(item, index) };
  });

  // 稳定排序：分相同按原始下标；sort 本身稳定，这里显式兜一层，避免未来换实现后悄悄变序
  return items
    .map((item, index) => ({ item, index }))
    .sort((a, b) => b.item.score - a.item.score || a.index - b.index)
    .map(({ item }) => item);
}
