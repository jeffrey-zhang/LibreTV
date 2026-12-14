import { getLastUserActivityAt } from './aggregate';
import { runPool } from './concurrency';
import { aggregateListCached } from './aggregate-cache';
import type { AggregateListOptions } from './aggregate-cache';
import { CATEGORY_TREE, GROUP_BY_ID, LEAF_BY_ID } from './categories';
import { getSources } from './source-store';

/**
 * 「分类内容」后台定时预热。
 *
 * 问题：发现页/TVBox 的列表缓存是**被动**的——第一次访问要等 7 个采集站里最慢的那个
 * （实测 1.6~2.7s），用户和电视端都得干等；缓存默认只有 90 秒，等热度上来它又过期了。
 *
 * 解法：服务启动后每 30 分钟（可配）在后台把 `latest`（首屏默认视图）+ 9 个一级分类的
 * 前 N 页（可配）重新拉一遍，写入缓存时用一个与预热间隔匹配的 TTL（默认 1800 秒，可配）。
 * 两次预热之间缓存始终有效，访问直接命中，`X-Cache: HIT`，耗时从秒级降到 <50ms。
 *
 * 三条硬约束：
 * 1. **不能打满上游**：采集站有限流，预热按「分类」小并发（默认 2）串行翻页；
 * 2. **单点失败不中断**：每个分类/每页各自 try/catch，记录后继续；
 * 3. **必须回源**：预热用 `noCache: true`，否则读到旧缓存直接返回，等于没刷。
 *
 * 所有配置都是可选环境变量（见 `resolveWarmConfig`），默认值面向单进程家用部署。
 */

/**
 * 「首屏默认视图」的伪分类 id。
 *
 * 发现页默认停在「全部」，请求里不带 `cat`；`aggregate-cache` 的 normalizeOptions 把
 * 缺省的 categoryId 折叠成字符串 `latest` 参与 key。所以预热首屏时必须把目标写成
 * `latest`，再在调用 `aggregateListCached` 时**不传** categoryId —— 这样预热写入的 key
 * 与用户首屏请求的 key 完全一致，预热才真的能命中。
 *
 * 注意它不是一个真实分类（不在 CATEGORY_TREE / LEAF_BY_ID 里），校验时必须单独放行。
 */
export const LATEST_CATEGORY_ID = 'latest';

/** 预热间隔默认 30 分钟 */
export const DEFAULT_WARM_INTERVAL_SECONDS = 1800;
/** 预热写入的缓存 TTL 默认 30 分钟（与间隔一致，保证两次预热之间始终命中） */
export const DEFAULT_WARM_TTL_SECONDS = 1800;
/** 每个分类预热前 2 页 */
/**
 * 每个分类默认预热 1 页。
 *
 * 2 页 = 10 目标 × 2 页 ×（3 叶子 × 7 源）≈ 420 请求/轮，与用户请求抢带宽。
 * 1 页足够让「首页第一屏」命中热缓存，翻页本来就是低频操作，留给用户路径。
 */
export const DEFAULT_WARM_PAGES = 1;

/** 让路窗口：最近这么久内有用户请求，本轮预热就跳过（毫秒） */
const WARM_YIELD_WINDOW_MS = (() => {
  const raw = Number.parseInt(process.env.DISCOVER_WARM_YIELD_MS || '', 10);
  return Number.isFinite(raw) && raw >= 0 && raw <= 600_000 ? raw : 60_000;
})();
/** 预热并发分类数（同时只有 2 个分类在打上游） */
export const DEFAULT_WARM_CONCURRENCY = 2;
/** 启动后延迟 10 秒再首轮预热，避免和启动期的其它初始化抢资源 */
export const DEFAULT_WARM_DELAY_SECONDS = 10;

export const MIN_WARM_INTERVAL_SECONDS = 300;
export const MAX_WARM_INTERVAL_SECONDS = 86_400;
export const MIN_WARM_TTL_SECONDS = 60;
export const MAX_WARM_TTL_SECONDS = 3600;
export const MIN_WARM_PAGES = 1;
export const MAX_WARM_PAGES = 5;
export const MIN_WARM_CONCURRENCY = 1;
export const MAX_WARM_CONCURRENCY = 4;
export const MIN_WARM_DELAY_SECONDS = 0;
export const MAX_WARM_DELAY_SECONDS = 300;

/** 预热配置（全部可由环境变量覆盖） */
export interface WarmConfig {
  /** `DISCOVER_WARM_ENABLED=0` 关闭预热 */
  enabled: boolean;
  /** 预热间隔（秒） */
  intervalSeconds: number;
  /** 预热写入的缓存 TTL（秒） */
  ttlSeconds: number;
  /** 每个分类预热前几页 */
  pages: number;
  /** 同时预热的分类数 */
  concurrency: number;
  /** 预热目标分类 id（一级或叶子） */
  categories: string[];
  /** 启动后延迟多少秒开始首轮 */
  delaySeconds: number;
}

/** 暴露给 /api/status 的预热状态 */
export interface WarmSchedulerStats {
  enabled: boolean;
  /** 是否有一轮正在执行 */
  running: boolean;
  intervalSeconds: number;
  ttlSeconds: number;
  pages: number;
  concurrency: number;
  categories: string[];
  /** 上次预热开始时间（ISO）；从未执行过为 null */
  lastRunAt: string | null;
  /** 上次预热结束时间（ISO） */
  lastFinishedAt: string | null;
  /** 上次预热耗时（毫秒） */
  lastDurationMs: number;
  /** 上次预热的请求总数 = 分类数 × 页数 */
  lastTotal: number;
  lastSuccess: number;
  lastFailed: number;
  /** 上次预热的失败明细（最多保留 10 条） */
  lastErrors: string[];
  /** 跳过原因（如 no-sources）；正常执行时为 null */
  lastSkippedReason: string | null;
  /** 下次计划执行时间（ISO）；未启动定时器时为 null */
  nextRunAt: string | null;
  /** 累计执行轮数 */
  runs: number;
}

/** 解析环境变量整数：非法值回落默认值，合法值 clamp 到 [min, max] */
function envInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const text = raw?.trim();
  if (!text || !/^-?\d+$/.test(text)) return fallback;
  const value = Number.parseInt(text, 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** 解析「关闭」语义：0 / false / off / no 视为关闭，其余（含空）视为开启 */
function envEnabled(raw: string | undefined): boolean {
  const text = (raw ?? '').trim().toLowerCase();
  if (!text) return true;
  return !['0', 'false', 'off', 'no'].includes(text);
}

/**
 * 解析预热分类白名单。
 *
 * 空 = `latest`（首屏默认视图）+ 全部 9 个一级分类，共 10 个目标；
 * 未知 id 忽略并告警（配错不该让整轮预热停摆）。
 * `latest` 不是真实分类，需要单独放行，否则「首屏」这个最热的视图永远配不进来。
 */
function resolveWarmCategories(raw: string | undefined): string[] {
  const all = [LATEST_CATEGORY_ID, ...CATEGORY_TREE.map((group) => group.id)];
  const text = (raw ?? '').trim();
  if (!text) return all;
  const picked: string[] = [];
  const seen = new Set<string>();
  for (const part of text.split(',')) {
    const id = part.trim();
    if (!id || seen.has(id)) continue;
    if (id !== LATEST_CATEGORY_ID && !GROUP_BY_ID.has(id) && !LEAF_BY_ID.has(id)) {
      console.warn(`[LibreTV] 预热分类「${id}」不存在，已忽略`);
      continue;
    }
    seen.add(id);
    picked.push(id);
  }
  return picked.length > 0 ? picked : all;
}

/** 读取预热配置（每次现读，运行时改环境变量/测试都好使） */
export function resolveWarmConfig(
  env: Record<string, string | undefined> = process.env
): WarmConfig {
  return {
    enabled: envEnabled(env.DISCOVER_WARM_ENABLED),
    intervalSeconds: envInt(
      env.DISCOVER_WARM_INTERVAL,
      DEFAULT_WARM_INTERVAL_SECONDS,
      MIN_WARM_INTERVAL_SECONDS,
      MAX_WARM_INTERVAL_SECONDS
    ),
    ttlSeconds: envInt(
      env.DISCOVER_WARM_TTL,
      DEFAULT_WARM_TTL_SECONDS,
      MIN_WARM_TTL_SECONDS,
      MAX_WARM_TTL_SECONDS
    ),
    pages: envInt(env.DISCOVER_WARM_PAGES, DEFAULT_WARM_PAGES, MIN_WARM_PAGES, MAX_WARM_PAGES),
    concurrency: envInt(
      env.DISCOVER_WARM_CONCURRENCY,
      DEFAULT_WARM_CONCURRENCY,
      MIN_WARM_CONCURRENCY,
      MAX_WARM_CONCURRENCY
    ),
    categories: resolveWarmCategories(env.DISCOVER_WARM_CATEGORIES),
    delaySeconds: envInt(
      env.DISCOVER_WARM_DELAY,
      DEFAULT_WARM_DELAY_SECONDS,
      MIN_WARM_DELAY_SECONDS,
      MAX_WARM_DELAY_SECONDS
    ),
  };
}

/** 一轮预热的统计（与配置分开存，便于快照） */
interface WarmRunState {
  lastRunAt: string | null;
  lastFinishedAt: string | null;
  lastDurationMs: number;
  lastTotal: number;
  lastSuccess: number;
  lastFailed: number;
  lastErrors: string[];
  lastSkippedReason: string | null;
  nextRunAt: string | null;
  runs: number;
}

interface SchedulerState {
  /** 周期定时器；null = 未启动 */
  timer: ReturnType<typeof setInterval> | null;
  /** 当前定时器的周期（秒）：运行时改 DISCOVER_WARM_INTERVAL 后据此判断是否要重建 */
  timerIntervalSeconds: number;
  /** 首轮延迟定时器；null = 无待执行的首轮 */
  startTimer: ReturnType<typeof setTimeout> | null;
  /** 是否有一轮正在执行（防重入） */
  running: boolean;
  config: WarmConfig;
  run: WarmRunState;
}

/**
 * 状态挂在 globalThis 上，而不是模块作用域。
 *
 * 原因：Next dev 热重载会重新求值模块，模块作用域的 `timer` 会丢，旧定时器却还活着，
 * 于是每改一次代码就多一个预热循环、上游压力翻倍。用 `Symbol.for` 全局键后，
 * 新模块实例拿到的仍是同一个状态对象 → 启动判定幂等，统计也不会被热重载清零。
 */
const STATE_KEY = Symbol.for('libretv.discover-warm.state');
const globalStore = globalThis as unknown as Record<symbol, SchedulerState | undefined>;

function emptyRunState(): WarmRunState {
  return {
    lastRunAt: null,
    lastFinishedAt: null,
    lastDurationMs: 0,
    lastTotal: 0,
    lastSuccess: 0,
    lastFailed: 0,
    lastErrors: [],
    lastSkippedReason: null,
    nextRunAt: null,
    runs: 0,
  };
}

function state(): SchedulerState {
  let current = globalStore[STATE_KEY];
  if (!current) {
    current = {
      timer: null,
      timerIntervalSeconds: 0,
      startTimer: null,
      running: false,
      config: resolveWarmConfig(),
      run: emptyRunState(),
    };
    globalStore[STATE_KEY] = current;
  }
  return current;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/**
 * 定时器 unref：Node 下让定时器不阻止进程退出；浏览器/测试假定时器返回数字时忽略。
 * 用鸭子类型判断，避免 `ReturnType<typeof setInterval>` 在 DOM/Node 两套声明间摇摆。
 */
function unrefTimer(timer: unknown): void {
  if (timer && typeof timer === 'object' && 'unref' in timer) {
    (timer as { unref: () => void }).unref();
  }
}

/** 当前预热状态快照（供 /api/status 与排障用） */
export function getWarmSchedulerStats(): WarmSchedulerStats {
  const current = state();
  const scheduled = current.timer !== null || current.startTimer !== null;
  // 未启动时按当前环境变量回报，避免「没启动就显示 enabled=true 却没有任何计划」
  const config = scheduled ? current.config : resolveWarmConfig();
  return {
    enabled: config.enabled,
    running: current.running,
    intervalSeconds: config.intervalSeconds,
    ttlSeconds: config.ttlSeconds,
    pages: config.pages,
    concurrency: config.concurrency,
    categories: config.categories,
    lastRunAt: current.run.lastRunAt,
    lastFinishedAt: current.run.lastFinishedAt,
    lastDurationMs: current.run.lastDurationMs,
    lastTotal: current.run.lastTotal,
    lastSuccess: current.run.lastSuccess,
    lastFailed: current.run.lastFailed,
    lastErrors: [...current.run.lastErrors],
    lastSkippedReason: current.run.lastSkippedReason,
    nextRunAt: scheduled ? current.run.nextRunAt : null,
    runs: current.run.runs,
  };
}

/**
 * 装上周期定时器。回调里每轮重新读配置，因此运行时把 DISCOVER_WARM_ENABLED 改成 0
 * 能立即停掉后续执行（不必重启进程）。
 */
function armTimer(intervalSeconds: number): void {
  const current = state();
  if (current.timer !== null) clearInterval(current.timer);
  current.timerIntervalSeconds = intervalSeconds;
  current.timer = setInterval(() => {
    // 运行时开关：关闭后本轮直接跳过，并由 rescheduleIfNeeded 卸掉定时器
    if (!resolveWarmConfig().enabled) return;
    void warmDiscoverCache();
  }, intervalSeconds * 1000);
  // 不阻止进程退出（测试/短命进程里不留悬挂句柄）
  unrefTimer(current.timer);
}

/**
 * 每轮结束后对齐「当前环境变量」与「已装的定时器」：
 * - 关掉了 DISCOVER_WARM_ENABLED → 卸掉定时器（否则会一直空转）
 * - 改了 DISCOVER_WARM_INTERVAL → 重建定时器（否则周期固化成启动时的值，只能重启）
 */
function rescheduleIfNeeded(): void {
  const current = state();
  if (current.timer === null) return;
  const config = resolveWarmConfig();
  if (!config.enabled) {
    clearInterval(current.timer);
    current.timer = null;
    current.timerIntervalSeconds = 0;
    console.log('[LibreTV] 分类缓存预热已在运行时关闭（DISCOVER_WARM_ENABLED=0）');
    return;
  }
  if (config.intervalSeconds !== current.timerIntervalSeconds) {
    armTimer(config.intervalSeconds);
    console.log(`[LibreTV] 分类缓存预热间隔已更新为 ${config.intervalSeconds}s`);
  }
}

/**
 * 启动定时预热（幂等：重复调用只有一个 interval）。
 *
 * @returns 本次是否真的启动了（已启动 / 被 DISCOVER_WARM_ENABLED=0 关闭都返回 false）
 */
export function startDiscoverWarmScheduler(): boolean {
  const current = state();
  const config = resolveWarmConfig();
  current.config = config;

  if (!config.enabled) {
    console.log('[LibreTV] 分类缓存预热已关闭（DISCOVER_WARM_ENABLED=0）');
    return false;
  }
  // 已有定时器（可能是热重载前的模块实例创建的）→ 直接复用，绝不重复启动
  if (current.timer !== null || current.startTimer !== null) return false;

  armTimer(config.intervalSeconds);

  if (config.delaySeconds > 0) {
    current.startTimer = setTimeout(() => {
      current.startTimer = null;
      void warmDiscoverCache();
    }, config.delaySeconds * 1000);
    unrefTimer(current.startTimer);
    current.run.nextRunAt = new Date(Date.now() + config.delaySeconds * 1000).toISOString();
  } else {
    void warmDiscoverCache();
  }

  console.log(
    `[LibreTV] 分类缓存预热已启动：每 ${config.intervalSeconds}s 预热 ${config.categories.length} 个分类 × ${config.pages} 页，` +
      `TTL ${config.ttlSeconds}s，并发 ${config.concurrency}，首轮延迟 ${config.delaySeconds}s`
  );
  return true;
}

/** 停止定时预热并清空统计（测试用；线上不调用） */
export function stopDiscoverWarmScheduler(): void {
  const current = state();
  if (current.timer !== null) {
    clearInterval(current.timer);
    current.timer = null;
  }
  current.timerIntervalSeconds = 0;
  if (current.startTimer !== null) {
    clearTimeout(current.startTimer);
    current.startTimer = null;
  }
  current.running = false;
  current.run = emptyRunState();
}

/**
 * 执行一次预热（可手动调用，不受 `DISCOVER_WARM_ENABLED` 限制）。
 *
 * 流程：取当前生效源 → 无源则跳过 → 按分类分组，每个分类串行翻 `pages` 页 →
 * 分类之间用 `concurrency` 限流 → 单页失败只记录，不影响其它分类。
 *
 * 写入时显式带 `ttlSeconds`：普通请求仍是 90 秒，只有预热写下的条目活到下一轮。
 * 注意：若同一 key 恰有用户请求在途，singleflight 会复用在途结果（TTL 取先到者的），
 * 这一页本轮就以较短 TTL 结束，下一轮会重新刷新，不影响整体正确性。
 */
export async function warmDiscoverCache(overrides: Partial<WarmConfig> = {}): Promise<WarmSchedulerStats> {
  const current = state();
  // 防重入：上一轮还没跑完（上游慢），本轮直接跳过，避免叠加打上游
  if (current.running) return getWarmSchedulerStats();

  const config: WarmConfig = { ...resolveWarmConfig(), ...overrides };
  current.config = config;
  current.running = true;

  const startedAt = Date.now();
  const scheduled = current.timer !== null;
  const run: WarmRunState = {
    lastRunAt: new Date(startedAt).toISOString(),
    lastFinishedAt: null,
    lastDurationMs: 0,
    lastTotal: config.categories.length * config.pages,
    lastSuccess: 0,
    lastFailed: 0,
    lastErrors: [],
    lastSkippedReason: null,
    nextRunAt: scheduled ? new Date(startedAt + config.intervalSeconds * 1000).toISOString() : null,
    runs: current.run.runs + 1,
  };
  current.run = run;

  try {
    const { sources } = await getSources();
    if (!sources || sources.length === 0) {
      run.lastSkippedReason = 'no-sources';
      return getWarmSchedulerStats();
    }

    // 让路：最近 60s 有用户请求在等，就把带宽让出去（本轮跳过，下一轮再来）
    // 只有「定时触发的这一轮」才让路；手动调用（/api/status 之外的管理动作、测试）照常执行
    if (scheduled && Date.now() - getLastUserActivityAt() < WARM_YIELD_WINDOW_MS) {
      run.lastSkippedReason = 'user-active';
      return getWarmSchedulerStats();
    }

    // 每个分类一个任务：分类内串行翻页（同一采集站不并发打），分类间按 concurrency 限流
    const tasks = config.categories.map((categoryId) => async (): Promise<void> => {
      for (let page = 1; page <= config.pages; page += 1) {
        try {
          // `latest` 是首屏伪分类：必须不传 categoryId，key 才会折叠成 `latest`，
          // 与发现页默认视图（请求里不带 cat）完全一致。
          const options: AggregateListOptions =
            categoryId === LATEST_CATEGORY_ID
              ? { page, background: true }
              : { categoryId, page, background: true };
          const result = await aggregateListCached(sources, options, {
            noCache: true,
            ttlSeconds: config.ttlSeconds,
          });
          // 按「真的拿到完整内容」判定成功：allSettled 下即使全部源超时也会 resolve，
          // 只看「没抛错」会把空结果计成成功；只看 items.length 会把**软死线到点的部分结果**
          // 也计成成功（它只活 20 秒，下一轮还得重刷）——partial 一律算失败并记进 lastErrors，
          // 这样 /api/status 能看出「这一页其实没预热好」。
          if (result.items.length > 0 && !result.partial) run.lastSuccess += 1;
          else {
            run.lastFailed += 1;
            if (run.lastErrors.length < 10) run.lastErrors.push(`${categoryId}#${page}: 部分结果/0 条`);
          }
        } catch (error) {
          run.lastFailed += 1;
          if (run.lastErrors.length < 10) {
            run.lastErrors.push(`${categoryId}#${page}: ${errorMessage(error)}`);
          }
        }
      }
    });

    await runPool(tasks, config.concurrency, (task) => task());
  } catch (error) {
    // getSources 之类的整体性失败：记录但不抛出（定时器里抛错会变成 unhandled rejection）
    run.lastSkippedReason = `error: ${errorMessage(error)}`;
  } finally {
    current.running = false;
    run.lastDurationMs = Date.now() - startedAt;
    run.lastFinishedAt = new Date().toISOString();
  }

  // 让「运行时改环境变量」在下一轮生效（关开关 / 改间隔都不用重启）
  rescheduleIfNeeded();

  if (run.lastSkippedReason) {
    console.warn(`[LibreTV] 分类缓存预热跳过：${run.lastSkippedReason}`);
  } else {
    console.log(
      `[LibreTV] 分类缓存预热完成：${run.lastSuccess}/${run.lastTotal} 成功，` +
        `${run.lastFailed} 失败，耗时 ${run.lastDurationMs}ms`
    );
  }
  return getWarmSchedulerStats();
}
