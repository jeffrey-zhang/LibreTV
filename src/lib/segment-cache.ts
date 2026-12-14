import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 服务端缓存（本机定制）：按「资源桶」分账的磁盘缓存。
 *
 * 浏览器里的缓存只能服务一个浏览器；电视端的 TVBox 直接连采集站，完全享受不到。
 * 把缓存放到服务端后，凡是经过本站的请求——浏览器、电视浏览器、以及让 TVBox 走本站中转的
 * 聚合源——都共用同一份缓存：同一集/同一张封面被第二台设备打开时直接命中，不再重复回源。
 *
 * 两个桶（`CacheKind`）：
 * - `segment`：媒体分片（.ts/.m4s/.mp4/.aac/.key 等），大文件、配额 4GB、TTL 72h；
 * - `image`：封面图（.jpg/.webp/.png/...），小文件、独立目录、独立配额与 TTL。
 *
 * 为什么要分桶而不是共用一个配额：
 * 发现页一次切分类会重建 60 张封面，量级远大于视频分片；共用一个配额时，封面会把
 * 「正在播但暂时没被读」的分片挤出 LRU，表现是暂停回来要重新缓冲——这是修复引入的新风险。
 * 分桶后两者的淘汰互不相干，图片再怎么涨也不会动到分片。
 *
 * 不缓存播放列表：点播播放列表几乎不变，但直播列表每次请求都应取最新，混在一起容易出错，收益也小。
 */

/** 资源桶：不同桶有独立的目录、配额、TTL 与单条上限 */
export type CacheKind = 'segment' | 'image';

/** 主开关：`SERVER_CACHE=0` 整体关闭（含图片桶，避免「关掉缓存却仍在写盘」的反直觉行为） */
const ENABLED = process.env.SERVER_CACHE !== '0';

function parseBytes(raw: string | undefined, fallback: number): number {
  const text = raw?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 读取字节数环境变量（每次现读，便于测试与运行时调整） */
function envBytes(name: string, fallback: number): number {
  return parseBytes(process.env[name], fallback);
}

/** 分片缓存目录：默认在程序目录下的 .cache/segments */
export function cacheDir(): string {
  return process.env.SERVER_CACHE_DIR || path.join(process.cwd(), '.cache', 'segments');
}

/** 图片缓存目录：默认在程序目录下的 .cache/images（与分片桶完全分离） */
export function imageCacheDir(): string {
  return process.env.SERVER_IMAGE_CACHE_DIR || path.join(process.cwd(), '.cache', 'images');
}

/** 分片桶容量上限，默认 4GB；超出后按最近最少使用淘汰 */
export const MAX_CACHE_BYTES = parseBytes(process.env.SERVER_CACHE_MAX_BYTES, 4 * 1024 * 1024 * 1024);

/**
 * 分片桶条目有效期，默认 72 小时；0 表示永不过期。
 * 写入时间记录在旁路的 .meta 文件里，和 mtime（最近使用时间）彻底分离，
 * 这样命中时刷新 mtime 做 LRU 不会顺带把 TTL 续期。
 */
export const CACHE_TTL_MS = parseBytes(process.env.SERVER_CACHE_TTL_MS, 72 * 60 * 60 * 1000);

/** 图片桶容量上限，默认 512MB（实测封面均值 30.4KB，可存约 1.7 万张，远超全站工作集） */
export const MAX_IMAGE_CACHE_BYTES = parseBytes(
  process.env.SERVER_IMAGE_CACHE_MAX_BYTES,
  512 * 1024 * 1024
);

/**
 * 图片桶条目有效期，默认 24 小时。
 *
 * 实测 6 个源站的封面响应头：5/6 自带 `Cache-Control: max-age` ≥ 7 天（4 家 30 天、
 * 1 家 7 天且显式 `immutable`），只有 gstatic（耽美加密缩略图，占 0.2%）无任何缓存头。
 * 也就是说「这个 URL 的内容短期内不会变」是上游自己的声明，我们不需要去质疑它。
 *
 * 因此这里**只按 TTL 过期即回源，不做条件回源**（不带上游 ETag/If-None-Match 去校验）：
 * 上游已经声明内容不变，304 往返纯属浪费，还会重新占用浏览器那 6 条连接。
 * 24h 比上游的 30 天保守得多，既不会长期钉死旧图，又能让「换设备/无痕/换图」
 * 这些浏览器缓存救不了的路径吃到命中。
 */
export const IMAGE_CACHE_TTL_MS = parseBytes(
  process.env.SERVER_IMAGE_CACHE_TTL_MS,
  24 * 60 * 60 * 1000
);

/** 分片单条上限：超过这个体积的多半不是分片（例如整段 mp4），缓存它会很快吃满磁盘 */
const SEGMENT_MAX_ENTRY_BYTES = 32 * 1024 * 1024;

/**
 * 图片单条上限，默认 1MB。
 *
 * 实测 6 张真实封面：最小 26.3KB / 中位 32.2KB / 最大 34.4KB，均值 30.4KB。
 * 1MB 已留 30 倍余量，同时把「URL 以 .jpg 结尾却返回非图内容」这类误判的代价限制在 1MB。
 */
const IMAGE_MAX_ENTRY_BYTES = 1 * 1024 * 1024;

/** 残留临时文件的清理年龄：默认 10 分钟，远大于单片最长下载时间 */
const STALE_TMP_MS = 10 * 60 * 1000;

const SEGMENT_EXT = /\.(ts|m4s|m4v|m4a|mp4|aac|key)(?:$|[?#])/i;

/**
 * 封面图的扩展名白名单。
 *
 * 实测 542 张真实封面：jpg 74.7% / webp 24.2% / png 0.7% / jpeg 0.2% / 无扩展名 0.2%。
 * webp 占比接近四分之一，漏掉它等于白做四分之一的工作。
 */
const IMAGE_EXT = /\.(jpg|jpeg|png|webp|avif|gif)(?:$|[?#])/i;

/** 图片桶是否启用（主开关关闭时一并关闭） */
export function imageCacheEnabled(): boolean {
  if (!ENABLED) return false;
  return process.env.SERVER_IMAGE_CACHE !== '0';
}

/**
 * 判定一个地址属于哪个缓存桶；null = 不进缓存。
 *
 * 只按扩展名判定（不看 content-type）：判定发生在发请求之前，此时还没有响应头。
 * 代价是「URL 以 .jpg 结尾但返回 HTML 错误页」会被误判——落盘前另有一道
 * content-type 校验兜底（见 proxy-handlers 的流式路径）。
 */
export function kindOf(url: string): CacheKind | null {
  if (!url) return null;
  if (IMAGE_EXT.test(url)) return imageCacheEnabled() ? 'image' : null;
  if (SEGMENT_EXT.test(url)) return ENABLED ? 'segment' : null;
  return null;
}

/** 这个地址是否值得放进分片缓存（保留原有导出语义） */
export function isCacheableSegment(url: string): boolean {
  return kindOf(url) === 'segment';
}

/** 这个地址是否值得放进图片缓存 */
export function isCacheableImage(url: string): boolean {
  return kindOf(url) === 'image';
}

/** 一个桶的运行时配置 */
interface Bucket {
  kind: CacheKind;
  /** 目录：函数而非常量，保持原有的「现读环境变量」语义 */
  dir: () => string;
  maxBytes: number;
  ttlMs: number;
  maxEntryBytes: number;
}

/** 取桶配置（每次现读环境变量，测试可直接改 env 后调用） */
function bucketOf(kind: CacheKind): Bucket {
  if (kind === 'image') {
    return {
      kind,
      dir: imageCacheDir,
      maxBytes: envBytes('SERVER_IMAGE_CACHE_MAX_BYTES', MAX_IMAGE_CACHE_BYTES),
      ttlMs: envBytes('SERVER_IMAGE_CACHE_TTL_MS', IMAGE_CACHE_TTL_MS),
      maxEntryBytes: envBytes('SERVER_IMAGE_MAX_ENTRY_BYTES', IMAGE_MAX_ENTRY_BYTES),
    };
  }
  return {
    kind: 'segment',
    dir: cacheDir,
    maxBytes: envBytes('SERVER_CACHE_MAX_BYTES', MAX_CACHE_BYTES),
    ttlMs: envBytes('SERVER_CACHE_TTL_MS', CACHE_TTL_MS),
    maxEntryBytes: SEGMENT_MAX_ENTRY_BYTES,
  };
}

/**
 * 一次性签名参数：每次刷新都会变，留在 key 里会让同一分片永远 MISS。
 *
 * 大量 CDN 的分片地址带 `?auth_key=...&expires=...&sign=...`（或 m3u8 里每刷新一次就换的
 * token）。用完整 URL 做哈希 → 同一集的 N 份副本各自占配额，把真正能复用的条目 LRU 挤出去，
 * 本分支的核心卖点（服务端缓存 + 预取）在这类源上完全失效。
 * 可用 SERVER_CACHE_KEY_STRIP 覆盖（正则源码，不区分大小写）。
 */
const DEFAULT_STRIP_PARAMS = [
  'expires', 'expire', 'exp', 'auth_key', 'authkey', 'auth-token',
  'sign', 'signature', 'sig', 'token', 'access_token',
  'wssecret', 'wssecret2', 'wstime', 'txsecret', 'txsig', 'txsecretkey', 'timestamp',
];

function stripParamMatcher(): RegExp {
  const custom = process.env.SERVER_CACHE_KEY_STRIP?.trim();
  if (custom) {
    try {
      return new RegExp(custom, 'i');
    } catch {
      // 配错正则不能让缓存整体失效，退回默认
    }
  }
  return new RegExp(`^(${DEFAULT_STRIP_PARAMS.join('|')})$`, 'i');
}

const STRIP_PARAM_RE = stripParamMatcher();

/** 生成缓存 key 前把 URL 归一化：去掉一次性签名参数、排序查询串 */
function normalizeUrlForCache(url: string): string {
  try {
    const u = new URL(url);
    if (u.searchParams.size === 0) return url;
    const drop: string[] = [];
    for (const name of u.searchParams.keys()) {
      if (STRIP_PARAM_RE.test(name)) drop.push(name);
    }
    if (drop.length === 0) return url;
    for (const name of drop) u.searchParams.delete(name);
    u.searchParams.sort();
    return u.toString();
  } catch {
    return url; // 非标准 URL 原样使用
  }
}

/**
 * 缓存 key：URL 归一化后的 SHA256 前 40 位。
 *
 * 两个桶可以共用同一套 key——它们落在不同目录，同名文件不会互相覆盖。
 */
function keyOf(url: string): string {
  return createHash('sha256').update(normalizeUrlForCache(url)).digest('hex').slice(0, 40);
}

function fileOf(url: string, bucket: Bucket): string {
  return path.join(bucket.dir(), keyOf(url) + '.bin');
}

function metaOf(url: string, bucket: Bucket): string {
  return path.join(bucket.dir(), keyOf(url) + '.meta');
}

interface CacheMeta {
  /** 写入完成时刻（epoch ms），只用于 TTL；命中时的 utimes 不会改它 */
  writtenAt: number;
  /** 写入字节数，便于排查缓存内容是否完整 */
  bytes: number;
}

async function readMeta(file: string): Promise<CacheMeta | null> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<CacheMeta>;
    if (typeof parsed.writtenAt === 'number' && Number.isFinite(parsed.writtenAt)) {
      return {
        writtenAt: parsed.writtenAt,
        bytes: typeof parsed.bytes === 'number' && Number.isFinite(parsed.bytes) ? parsed.bytes : 0,
      };
    }
  } catch { /* 老缓存没有 meta，或 meta 写坏了：退化成「不过期」 */ }
  return null;
}

/** 命中则返回内容并刷新使用时间（LRU），未命中或已过期返回 null */
export async function getCachedSegment(url: string): Promise<Buffer | null> {
  const kind = kindOf(url);
  if (!kind) return null;
  const bucket = bucketOf(kind);
  const file = fileOf(url, bucket);
  try {
    const data = await readFile(file);
    if (bucket.ttlMs > 0) {
      const meta = await readMeta(metaOf(url, bucket));
      // 没有 meta 的历史条目不判定过期（兼容旧缓存），有 meta 才按写入时间算 TTL
      if (meta && Date.now() - meta.writtenAt > bucket.ttlMs) {
        void Promise.all([
          unlink(file).catch(() => {}),
          unlink(metaOf(url, bucket)).catch(() => {}),
        ]);
        return null;
      }
    }
    // 刷新 mtime 作为「最近使用」标记；TTL 看 meta.writtenAt，两者互不干扰。
    // 失败不影响命中（如文件系统只读，最坏退化为按首次写入时间做 LRU）。
    const now = new Date();
    void utimes(file, now, now).catch(() => {});
    return data;
  } catch {
    return null;
  }
}

/**
 * 只判断「是否已缓存且未过期」，不读内容。
 *
 * 预取器原来用 getCachedSegment 做存在性判断，等于把整片（≤32MB）读进内存再丢掉；
 * 24 路并发预取时纯浪费 I/O 与内存带宽，磁盘慢的机器上预取吞吐被自己拖垮。
 * 这里只 stat 一次（外加读一个小 meta），顺带完成 TTL 判定。
 *
 * `opts.touch`（默认 true）：命中时是否刷新 mtime（LRU 语义）。
 * 预取器的存在性检查必须传 `{ touch: false }`——它检查的是「将来要播的片有没有备好」，
 * 不是「用户看过这片」。若也刷 mtime，预取窗口里 100 个没人看过的分片都会被标成
 * 「最近使用」，LRU 淘汰时反而先踢掉真正很久没看的条目。
 */
export async function hasCachedSegment(url: string, opts: { touch?: boolean } = {}): Promise<boolean> {
  const kind = kindOf(url);
  if (!kind) return false;
  const bucket = bucketOf(kind);
  const file = fileOf(url, bucket);
  try {
    await stat(file);
  } catch {
    return false;
  }
  if (bucket.ttlMs > 0) {
    const meta = await readMeta(metaOf(url, bucket));
    if (meta && Date.now() - meta.writtenAt > bucket.ttlMs) {
      void Promise.all([
        unlink(file).catch(() => {}),
        unlink(metaOf(url, bucket)).catch(() => {}),
      ]);
      return false;
    }
  }
  // 命中就刷新 mtime（LRU 语义），失败不影响判定
  if (opts.touch !== false) {
    const now = new Date();
    void utimes(file, now, now).catch(() => {});
  }
  return true;
}

/**
 * 缓存状态挂在 globalThis 上，而不是模块作用域。
 *
 * Next 按路由分入口打包：预热器、代理、/api/status 可能落在不同 bundle 里，
 * 模块级变量在各自 bundle 中是两份，记账互不可见 —— 于是「一边一直写、
 * 另一边以为没超」，缓存无限增长（实测 2.35GB 超出 2GB 上限）。globalThis 是同一
 * 进程内所有 bundle 唯一共享的面，用 Symbol.for 取同一个键即可。
 */
const GLOBALS_KEY = Symbol.for('libretv.segment-cache.v1');

/** 单个桶的记账状态 */
interface BucketState {
  /** 当前总字节；-1 表示尚未扫描磁盘 */
  totalBytes: number;
  /** 是否正在重扫磁盘：扫描窗口内的写入增量先记到 pendingBytes，扫完补回 */
  scanning: boolean;
  /** 扫描窗口内新增的字节（避免收尾重扫把并发写入的增量覆盖掉） */
  pendingBytes: number;
  /**
   * 扫描互斥链：**同一桶同时只允许一个磁盘扫描**。
   *
   * 没有它时两个扫描会互相踩记账：A 扫完把 pendingBytes 清零，B 随后用**更早的目录快照**
   * + 已被清零的 pending 写回 totalBytes → 记账偏小 → `evictIfNeeded` 读到
   * `total <= maxBytes` 直接 return，跳过淘汰，桶停在超限状态直到下一个定时清理周期。
   */
  scanChain: Promise<void>;
  /**
   * 排队中 + 执行中的扫描数（>0 即 `scanning === true`）。
   *
   * 用它而不是布尔量，是因为 `scanning` 必须在**排队之前**就置位：排队期间完成的写入
   * 要继续挂到 pendingBytes，否则会被随后那次扫描的磁盘快照覆盖掉（写入在快照之后才落盘
   * 时，快照里没有它，pending 里也没有 → totalBytes 偏小）。深度计数保证只有最后一个
   * 扫描退出时才清 `scanning`。
   */
  scanDepth: number;
}

interface SegmentCacheGlobals {
  /** 按桶分开记账：图片的写入绝不影响分片的 totalBytes */
  buckets: Record<CacheKind, BucketState>;
  /** 淘汰任务串行链：并发写入时多个 evict 必须排队，否则互相读旧值、重复删同一批 */
  evictChain: Promise<void>;
  /** 上次淘汰开始时间，用于防抖 */
  lastEvictMs: number;
  /** 完整 Buffer 加载器的去重表（同一资源并发只回源一次） */
  inflight: Map<string, Promise<Buffer | null>>;
  /** 流式路径的在途登记表（只共享完成信号，不共享响应流） */
  inflightWrites: Map<string, Promise<void>>;
  /** 定期清理定时器是否已启动 */
  timerStarted: boolean;
}

function freshBucketState(): BucketState {
  return { totalBytes: -1, scanning: false, pendingBytes: 0, scanChain: Promise.resolve(), scanDepth: 0 };
}

function getGlobals(): SegmentCacheGlobals {
  const root = globalThis as unknown as Record<symbol, SegmentCacheGlobals | undefined>;
  const existing = root[GLOBALS_KEY];
  // 热重载/版本升级后旧对象可能只有单桶字段（totalBytes/scanning/pendingBytes），
  // 形状不对就重建；timerStarted 沿用，避免同一进程里起两个清理定时器。
  if (existing && existing.buckets && existing.buckets.segment && existing.buckets.image) {
    // 旧形状没有 scanChain/scanDepth：直接 `.then` 会抛，必须在这里补齐。
    // （dev 热重载、以及「先跑旧构建再跑新构建」的进程内升级都会遇到。）
    for (const kind of ['segment', 'image'] as const) {
      const b = existing.buckets[kind];
      if (!b.scanChain) b.scanChain = Promise.resolve();
      if (typeof b.scanDepth !== 'number') b.scanDepth = 0;
    }
    return existing;
  }
  const created: SegmentCacheGlobals = {
    buckets: { segment: freshBucketState(), image: freshBucketState() },
    evictChain: Promise.resolve(),
    lastEvictMs: 0,
    inflight: new Map<string, Promise<Buffer | null>>(),
    inflightWrites: new Map<string, Promise<void>>(),
    timerStarted: existing?.timerStarted ?? false,
  };
  root[GLOBALS_KEY] = created;
  return created;
}

/** 扫描某个桶的磁盘真实占用（顺带清理崩溃残留的过期临时文件），不读缓存值 */
async function scanTotal(bucket: Bucket): Promise<number> {
  try {
    const dirPath = bucket.dir();
    const files = await readdir(dirPath);
    let sum = 0;
    for (const name of files) {
      const full = path.join(dirPath, name);
      if (name.endsWith('.tmp')) {
        // 进程崩溃可能留下半截临时文件；它们不计入容量，顺便清理掉。
        try {
          if (Date.now() - (await stat(full)).mtimeMs > STALE_TMP_MS) {
            await unlink(full).catch(() => {});
          }
        } catch { /* 忽略 */ }
        continue;
      }
      if (!name.endsWith('.bin')) continue;
      try {
        sum += (await stat(full)).size;
      } catch { /* 文件可能已被淘汰 */ }
    }
    return sum;
  } catch {
    return 0;
  }
}

/** 写入成功后记账：扫描窗口内先挂账，扫完由 rescanTotal 补回 */
function accountWrite(bucket: Bucket, delta: number): void {
  if (delta === 0) return;
  const state = getGlobals().buckets[bucket.kind];
  if (state.scanning) {
    state.pendingBytes += delta;
    return;
  }
  if (state.totalBytes >= 0) state.totalBytes += delta;
}

/**
 * 重扫某个桶的磁盘并校准 totalBytes。
 *
 * 扫描期间若有并发写入完成（put 累加），直接覆盖会把那部分增量丢掉，
 * 内存值偏低 → 短暂超限。用 scanning/pendingBytes 记账，扫完把窗口内的增量补回。
 */
async function rescanTotal(bucket: Bucket): Promise<number> {
  return withScanAccounting(bucket.kind, () => scanTotal(bucket));
}

/**
 * 在 scanning/pendingBytes 记账协议内执行一次磁盘统计，并把结果（含扫描窗口内的增量）
 * 写回 `totalBytes`。
 *
 * 抽成公共函数是因为「重扫校准」和「用量快照」必须用同一套协议：bucketStats 原来直接
 * `totalBytes = bytes`，扫描窗口内完成的写入会被覆盖丢掉（/api/status 短暂低估），
 * 而 evictIfNeeded 可能正好读到这个偏低的数字。
 *
 * 并发正确性靠三件套，缺一不可：
 * 1. **同步置位**（在排队之前就 `scanning = true`）：排队期间完成的写入必须继续挂到
 *    pendingBytes，否则会被随后那次扫描的磁盘快照覆盖掉 → totalBytes 偏小 →
 *    `evictIfNeeded` 读到 `total <= maxBytes` 提前 return → 桶停在超限状态直到下个清理周期。
 * 2. **深度计数**（scanDepth）：只有最后一个扫描退出时才清 `scanning`，避免前一个扫描
 *    把后来者的窗口一起关掉。
 * 3. **互斥链**（scanChain）：同一桶同一时刻只有一次磁盘统计，杜绝「A 清零 pending、
 *    B 用更早的快照写回」这种互相覆盖。
 *
 * 生产可达路径（不是只在测试里）：`/api/status` 的 bucketStats 会与写入路径排队中的淘汰
 * 并发；`forceEvict()`（运维脚本，注释写明「绕过防抖与队列」）也会与链上淘汰并发。
 */
async function withScanAccounting(kind: CacheKind, scan: () => Promise<number>): Promise<number> {
  const state = getGlobals().buckets[kind];
  // 同步置位：必须在排队之前，见上面第 1 条
  state.scanDepth += 1;
  state.scanning = true;
  const run = state.scanChain.then(async () => {
    try {
      const scanned = await scan();
      // 同一桶只有本扫描在跑，所以此刻的 pendingBytes 恰好是「本次扫描窗口内的写入」
      const pending = state.pendingBytes;
      state.pendingBytes = 0;
      state.totalBytes = Math.max(0, scanned + pending);
      return state.totalBytes;
    } finally {
      state.scanDepth -= 1;
      if (state.scanDepth <= 0) {
        state.scanDepth = 0;
        state.scanning = false;
      }
    }
  });
  // 互斥链只用来排队，吞掉异常避免一次扫描失败把后续扫描全带死
  state.scanChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/** 淘汰目标：降到上限的 90%，留 10% 缓冲，避免每写一片就触发一次全量淘汰 */
const EVICT_TARGET_RATIO = 0.9;
/** 两次淘汰调度的最小间隔（毫秒），避免高频写入时反复扫目录 */
const EVICT_DEBOUNCE_MS = 3000;
/** 定期清理间隔：即使没有新写入，也会清理过期条目并校准占用（默认 5 分钟） */
const EVICT_INTERVAL_MS = 5 * 60 * 1000;

/**
 * 按「先过期、再最近最少使用」淘汰某个桶，直到回落到上限的 90%。
 *
 * 修复缓存无限增长的四点：
 * 1. 超限时**强制重扫磁盘**校准 totalBytes，不信任可能被多入口累加弄脏的内存值；
 * 2. 淘汰时一并清理 TTL 过期的条目（按 meta.writtenAt），避免「没人再读就永远不清理」；
 * 3. 由 scheduleEvict 串行化调度，并发写入不会互相读旧值、重复删；
 * 4. 删除失败只记录不抛出，单个文件删不掉不影响继续淘汰后面的。
 *
 * 只在**本桶内**淘汰：图片涨到上限也只会淘汰图片，分片不受影响。
 */
async function evictIfNeeded(kind: CacheKind): Promise<void> {
  const bucket = bucketOf(kind);
  const state = getGlobals().buckets[kind];
  let total = state.totalBytes;
  if (total < 0) {
    total = await rescanTotal(bucket);
  }
  // 读到 ≤ 上限也不能直接放过：可能有另一次扫描正在跑（/api/status 的用量快照、链上淘汰），
  // 它稍后才会把真实值写回。此时 return 会让「其实已经超限」的桶被跳过一整个清理周期。
  // 下面这次 rescanTotal 走互斥链，排到它后面，拿到的是权威值。
  if (total <= bucket.maxBytes && !state.scanning) return;

  // 超限：强制重扫，把内存值对齐真实磁盘（多入口累加、删除失败都会造成偏差）
  total = await rescanTotal(bucket);
  if (total <= bucket.maxBytes) return;

  const dirPath = bucket.dir();
  let files: string[] = [];
  try {
    files = (await readdir(dirPath)).filter((n) => n.endsWith('.bin'));
  } catch (err) {
    console.warn(`[segment-cache:${kind}] 读取缓存目录失败，跳过本次淘汰:`, err);
    return;
  }

  const now = Date.now();
  const entries: Array<{ file: string; size: number; atime: number; expired: boolean }> = [];
  for (const name of files) {
    const full = path.join(dirPath, name);
    try {
      const info = await stat(full);
      // TTL 只看 meta.writtenAt（写入时间）；mtime 被命中刷新过，只能用于 LRU 排序
      let expired = false;
      if (bucket.ttlMs > 0) {
        try {
          const meta = JSON.parse(await readFile(full.replace(/\.bin$/, '.meta'), 'utf8')) as CacheMeta;
          if (typeof meta?.writtenAt === 'number' && now - meta.writtenAt > bucket.ttlMs) expired = true;
        } catch {
          /* 无 meta 无法判断，按未过期处理，交给 LRU */
        }
      }
      entries.push({ file: full, size: info.size, atime: info.mtimeMs, expired });
    } catch { /* 文件可能已被淘汰 */ }
  }

  // 过期条目优先删除（不论新旧），其余按最近最少使用排序
  entries.sort((a, b) => {
    if (a.expired !== b.expired) return a.expired ? -1 : 1;
    return a.atime - b.atime;
  });

  const target = bucket.maxBytes * EVICT_TARGET_RATIO;
  for (const entry of entries) {
    if (state.totalBytes <= target) break;
    try {
      await unlink(entry.file);
      // meta 与正文同生共死，避免孤儿 meta 让后续同名条目误判 TTL
      await unlink(entry.file.replace(/\.bin$/, '.meta')).catch(() => {});
      state.totalBytes = Math.max(0, state.totalBytes - entry.size);
    } catch (err) {
      // 另一个淘汰任务（forceEvict / 定时清理）刚删掉同一个文件是正常竞争，不必刷日志
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      console.warn(`[segment-cache:${kind}] 删除缓存文件失败，继续淘汰下一个:`, entry.file, err);
    }
  }
  // 收尾再扫一次：删除失败的文件仍占空间，内存值必须与真实磁盘一致
  await rescanTotal(bucket);
}

/**
 * 调度一次淘汰：串行化 + 防抖，写入路径调用。
 * 多次写入只会排队，不会并发执行互相干扰。
 *
 * 防抖只在「尚未超限」时生效；一旦超限就立即排队，否则高频写入时
 * 3 秒防抖窗口内会持续超限（实测写 20MB 时停在正好 5MB 不再下压）。
 *
 * @returns 本次调度对应的完成信号（被防抖跳过时是已 resolve 的 Promise）。
 *   调用方在**已超限**时应该 await 它，见 accountWriteAndEvict。
 */
function scheduleEvict(kind: CacheKind): Promise<void> {
  const g = getGlobals();
  const bucket = bucketOf(kind);
  const now = Date.now();
  const overLimit = g.buckets[kind].totalBytes > bucket.maxBytes;
  if (!overLimit && now - g.lastEvictMs < EVICT_DEBOUNCE_MS) return Promise.resolve();
  const task = g.evictChain
    .then(() => {
      g.lastEvictMs = Date.now();
      return evictIfNeeded(kind);
    })
    .catch((err) => {
      console.warn(`[segment-cache:${kind}] 淘汰任务异常:`, err);
    });
  g.evictChain = task;
  return task;
}

/**
 * 写入后记账 + 触发淘汰；**已经超限时等淘汰落地再返回**。
 *
 * 为什么必须等：不等的话调用方以为「写完就完了」，而桶可能停在超限状态直到 3 秒防抖后的
 * 下一次调度（`forceEvict` 的「返回即在上限以内」后置条件也因此不成立——写路径排进链的
 * 淘汰还没跑，调用方的 Promise 就已经 resolve 了）。
 * 只有真的超限才等，正常写入（未超限）路径零开销。
 */
async function accountWriteAndEvict(bucket: Bucket, delta: number): Promise<void> {
  accountWrite(bucket, delta);
  const evicting = scheduleEvict(bucket.kind);
  if (getGlobals().buckets[bucket.kind].totalBytes > bucket.maxBytes) {
    await evicting;
  }
}

/**
 * 立即执行一次淘汰并等待完成（运维/验证用，绕过**防抖**）；两个桶都过一遍。
 *
 * 「绕过防抖」不等于「绕过互斥」，也不等于「不等别人」：
 * 1. 先与 `evictChain` 串行 —— 与排队中的淘汰并发扫描同一个桶正是记账竞态的入口
 *    （见 withScanAccounting 的注释）；
 * 2. 写路径在任意时刻都可能往链上排新的淘汰，所以单轮无法保证「返回时桶已在上限以内」。
 *    跑两轮（每轮都会真实降低一次占用），最后把队尾排空（等链的引用不再变化），
 *    让这个后置条件对运维脚本与对抗性用例都成立。
 */
export async function forceEvict(): Promise<void> {
  const g = getGlobals();
  for (let round = 0; round < 2; round += 1) {
    // evictChain 内部已 catch，不会 reject；这里等的是「此刻的队尾」
    await g.evictChain;
    await evictIfNeeded('segment');
    await evictIfNeeded('image');
  }
  // 排空：只有「等完之后链的引用没变」才说明期间没有新任务排进来
  for (let i = 0; i < 5; i += 1) {
    const tail = g.evictChain;
    await tail;
    if (g.evictChain === tail) break;
  }
}

/**
 * 启动定期清理（幂等）。即使长时间没有新写入，也会清理过期条目并校准占用，
 * 保证磁盘占用不会因为「只写不读」而持续增长。两个桶各扫一遍。
 */
export function startEvictTimer(): void {
  const g = getGlobals();
  if (g.timerStarted) return;
  g.timerStarted = true;
  const timer = setInterval(() => {
    g.evictChain = g.evictChain
      .then(() => evictIfNeeded('segment'))
      .then(() => evictIfNeeded('image'))
      .catch((err) => console.warn('[segment-cache] 定期清理异常:', err));
  }, EVICT_INTERVAL_MS);
  // 不阻止进程退出（Next 常驻，但测试/短命进程不该被定时器挂住）
  (timer as unknown as { unref?: () => void }).unref?.();
}

/**
 * 写入失败时清理 meta 的唯一安全姿势（C10）。
 *
 * `metaFile` 是**共享文件名**（按 URL 派生），不是「本次写入的那一份」：两个并发写者
 * A/B 同一 URL 时，A 写完 meta 后 rename 失败，原来的 catch 会删掉 B 刚写好的 meta
 * → B 的正文变成「有正文、无 meta」，而 getCachedSegment 对无 meta 条目不判 TTL
 * （兼容旧缓存）→ 该条目退化成「永不过期」，只能等 LRU 淘汰。
 *
 * 两步判定：
 * 1. 读回 meta，用「写入时刻 + 字节数」确认它仍是本次写出的那一份（已被别人覆盖就不动）；
 * 2. 只有当**最终正文根本不存在**时才删：正文存在说明它属于某个写成功者，
 *    meta 是它唯一的 TTL 依据，删掉就是上面那个 bug。
 *
 * 取舍：正文存在但其实是别人写的同尺寸内容时，我们可能留下一个「描述旧正文、writtenAt
 * 却是新的」meta——最坏只是 TTL 从这次写入重新计时（轻微延长），远好于把别人的条目
 * 变成永不过期。
 */
async function dropMetaIfOrphaned(
  metaFile: string,
  finalFile: string,
  stamp: CacheMeta
): Promise<void> {
  const current = await readMeta(metaFile);
  if (!current || current.writtenAt !== stamp.writtenAt || current.bytes !== stamp.bytes) return;
  const bodyExists = await stat(finalFile).then(() => true).catch(() => false);
  if (!bodyExists) await unlink(metaFile).catch(() => {});
}

/**
 * 写入缓存；失败（磁盘满、无权限）只是不缓存，不影响这次请求。
 *
 * 写临时文件 + 同目录 rename：POSIX 上 rename 是原子替换，读者只会看到旧完整文件或新完整文件，
 * 绝不会读到写了一半的分片。每个写入者用独立的临时文件名（随机后缀），并发写同一 URL 时不会
 * 互相截断对方的临时文件；最终内容由最后一个 rename 决定，始终是某一次完整写入。
 *
 * @param expectedBytes 调用方声明的应有字节数。传了就要求 `data.byteLength` 完全一致，
 *   否则直接放弃写入——防止将来某个调用点又把「攒了一半的内容」当成完整文件落盘（C1 的最后一道保险）。
 */
export async function putCachedSegment(
  url: string,
  data: Buffer,
  expectedBytes?: number
): Promise<void> {
  const kind = kindOf(url);
  if (!kind) return;
  if (expectedBytes !== undefined && data.byteLength !== expectedBytes) return;
  const bucket = bucketOf(kind);
  if (data.byteLength === 0 || data.byteLength > bucket.maxEntryBytes) return;
  const dirPath = bucket.dir();
  const finalFile = fileOf(url, bucket);
  const metaFile = metaOf(url, bucket);
  const tmpFile = path.join(dirPath, `${path.basename(finalFile)}.${process.pid}.${randomUUID()}.tmp`);
  let tmpCreated = false;
  let metaWritten = false;
  let metaStamp: CacheMeta | null = null;
  try {
    await mkdir(dirPath, { recursive: true });
    let previousSize = 0;
    try { previousSize = (await stat(finalFile)).size; } catch { /* 首次写入 */ }
    await writeFile(tmpFile, data);
    tmpCreated = true;
    // meta 先落盘：一旦正文 rename 成功，就一定带着匹配的时间戳。
    metaStamp = { writtenAt: Date.now(), bytes: data.byteLength };
    await writeFile(metaFile, JSON.stringify(metaStamp));
    metaWritten = true;
    await rename(tmpFile, finalFile);
    tmpCreated = false;
    // 记账 + 触发淘汰；已超限时等淘汰落地再返回（见 accountWriteAndEvict）
    await accountWriteAndEvict(bucket, data.byteLength - previousSize);
  } catch {
    // 写入失败：清掉临时文件；meta 只在「确实是本次写出且正文不存在」时才清理，
    // 否则会删掉并发写者刚写好的 TTL 依据（见 dropMetaIfOrphaned）
    if (tmpCreated) await unlink(tmpFile).catch(() => {});
    if (metaWritten && metaStamp) await dropMetaIfOrphaned(metaFile, finalFile, metaStamp);
  }
}

/**
 * 流式写入缓存：边读上游响应体边写临时文件，**内存占用与文件大小无关**（恒定一个小 buffer）。
 *
 * 预取器原来用 `arrayBuffer()` 把整片读进内存再写盘：24 路并发 × 5MB 分片 = 120MB 常驻峰值，
 * 遇到大分片可到 GB 级，512MB 容器会直接 OOM（进程崩溃 = 全站不可用）。
 *
 * 与 putCachedSegment 共用同一套「tmp + rename 原子替换」语义：读者只会看到完整文件。
 * 超过单条目上限或空响应时放弃缓存并清理临时文件，不影响调用方的播放。
 *
 * **本函数永不抛出**（调用方是后台预取，没有谁接得住异常）：所有失败只记一条 console.warn。
 * 关键点是写流必须有 `'error'` 监听——Node 的可写流 emit('error') 时若无人监听会变成
 * uncaughtException，磁盘满/权限/路径消失时直接整进程退出（实测 exit=7，docker
 * restart:unless-stopped 下等于「全站用户一起掉线 + 预热与内存缓存全丢」）。
 * `ws.end(cb)` 的 cb 只覆盖 finish 路径，接不住 open/write 阶段的 error。
 */
export async function putCachedSegmentFromStream(
  url: string,
  body: ReadableStream<Uint8Array>
): Promise<void> {
  const kind = kindOf(url);
  if (!kind) {
    await body.cancel().catch(() => {});
    return;
  }
  const bucket = bucketOf(kind);
  const dirPath = bucket.dir();
  const finalFile = fileOf(url, bucket);
  const metaFile = metaOf(url, bucket);
  const tmpFile = path.join(dirPath, `${path.basename(finalFile)}.${process.pid}.${randomUUID()}.tmp`);
  let written = 0;
  let previousSize = 0;
  let metaWritten = false;
  let metaStamp: CacheMeta | null = null;
  try {
    await mkdir(dirPath, { recursive: true });
    try {
      previousSize = (await stat(finalFile)).size;
    } catch { /* 首次写入 */ }

    const ws = createWriteStream(tmpFile);
    // 必须有 error 监听：无人监听的 'error' 会冒泡成 uncaughtException（进程退出）
    let wsError: Error | null = null;
    const onWsError = (err: Error): void => { wsError = err; };
    ws.on('error', onWsError);
    const reader = body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (wsError) throw wsError;
        if (!value || value.byteLength === 0) continue;
        written += value.byteLength;
        if (written > bucket.maxEntryBytes) {
          await reader.cancel().catch(() => {});
          throw new Error('响应体超过单条目上限，放弃缓存');
        }
        // 背压：内核缓冲区满时等 drain，避免把整片堆在用户态内存里。
        // 等待必须**同时**监听 'error'：写流被销毁后 drain 永不到来，只等 drain 会永久挂起。
        if (!ws.write(value)) {
          await new Promise<void>((resolve) => {
            const settle = (): void => {
              ws.off('drain', settle);
              ws.off('error', settle);
              resolve();
            };
            ws.once('drain', settle);
            ws.once('error', settle);
          });
        }
        if (wsError) throw wsError;
      }
      if (wsError) throw wsError;
      await new Promise<void>((resolve, reject) => {
        ws.end((err?: Error | null) => (err ? reject(err) : resolve()));
      });
      // end 回调只覆盖 finish 路径，error 可能在此之前已经发生
      if (wsError) throw wsError;
    } catch (err) {
      ws.destroy();
      throw err;
    }
    if (written === 0) throw new Error('空响应不缓存');

    metaStamp = { writtenAt: Date.now(), bytes: written };
    await writeFile(metaFile, JSON.stringify(metaStamp));
    metaWritten = true;
    await rename(tmpFile, finalFile);
    // 记账 + 触发淘汰；已超限时等淘汰落地再返回（见 accountWriteAndEvict）
    await accountWriteAndEvict(bucket, written - previousSize);
  } catch (err) {
    // 无论走到哪个失败分支，都不许留下 .tmp（否则会积成磁盘垃圾，只在 scanTotal 里按
    // 10 分钟年龄清理），也不许动别人刚写好的 meta。
    await unlink(tmpFile).catch(() => {});
    if (metaWritten && metaStamp) await dropMetaIfOrphaned(metaFile, finalFile, metaStamp);
    console.warn('[segment-cache] 流式写缓存失败，已放弃本次缓存:', url, err);
  }
}

/** 同一资源的并发请求只回源一次（两台设备同时看同一集时尤其明显） */

/**
 * 完整 Buffer 加载器的 singleflight：后到的请求直接复用首个请求的结果。
 * 注意：流式代理不能用它共享响应体（ReadableStream 只能有一个 reader），
 * 流式路径请用下面的 joinSegmentFetch（只共享完成信号，不共享响应流）。
 */
export function fetchSegmentOnce(url: string, loader: () => Promise<Buffer | null>): Promise<Buffer | null> {
  const { inflight } = getGlobals();
  const existing = inflight.get(url);
  if (existing) return existing;
  const task = loader().finally(() => {
    if (inflight.get(url) === task) inflight.delete(url);
  });
  inflight.set(url, task);
  return task;
}

/** 一次「回源 + 写缓存」的在途登记 */
export interface SegmentFetchSlot {
  /** 本请求是否负责真正回源 */
  leader: boolean;
  /** 完成信号：leader 在写盘完成 / 失败 / 客户端断开后结算，follower 等它再重查缓存 */
  done: Promise<void>;
  /** leader 必须调用且只调用一次：唤醒 follower 并注销登记 */
  finish: () => void;
  /** leader 读到第一块有效数据后调用：证明流在正常消费，15s 兜底不再需要（幂等） */
  cancelGuard: () => void;
}

/**
 * 流式回源的 singleflight 登记（不复制响应流）。
 *
 * 首个请求成为 leader，正常回源并边下边发；后到的请求只拿到同一个「完成信号」，
 * 等 leader 攒完写盘后重新查缓存——命中就直接用缓存应答，等不到再各自回源。
 * 这样既避免两路重复回源，又不引入流复制：共享同一个 ReadableStream 会让第二个
 * reader 触发 "stream is locked"，是比重复下载更难查的故障。
 */
export function joinSegmentFetch(url: string): SegmentFetchSlot {
  const noop = (): void => {};
  const { inflightWrites } = getGlobals();
  const existing = inflightWrites.get(url);
  if (existing) return { leader: false, done: existing, finish: noop, cancelGuard: noop };
  let resolveDone: () => void = () => {};
  const done = new Promise<void>((resolve) => { resolveDone = resolve; });
  let finished = false;
  let guard: ReturnType<typeof setTimeout> | null = null;
  // 幂等：首次有效数据到达即取消兜底；finish 也会调用它清理定时器
  const cancelGuard = (): void => {
    if (!guard) return;
    clearTimeout(guard);
    guard = null;
  };
  const finish = (): void => {
    if (finished) return;
    finished = true;
    cancelGuard();
    if (inflightWrites.get(url) === done) inflightWrites.delete(url);
    resolveDone();
  };
  // 仅兜底「响应体从未被消费」的悬挂场景（客户端首字节前断开且 cancel 未触发）：
  // 15s 后注销登记，避免后续请求永远变成 follower。
  // 一旦 leader 读到有效数据就 cancelGuard —— 慢源单片 >15s 属于正常收流，
  // 绝不能被这个定时器提前 finish，否则 follower 查缓存 miss 会各自重复回源。
  guard = setTimeout(finish, 15_000);
  if (typeof guard.unref === 'function') guard.unref();
  inflightWrites.set(url, done);
  return { leader: true, done, finish, cancelGuard };
}

/** 一个桶的用量快照 */
export interface BucketStats {
  enabled: boolean;
  files: number;
  bytes: number;
  maxBytes: number;
  ttlMs: number;
  dir: string;
}

/** 统计一个桶的磁盘用量并同步内存记账 */
async function bucketStats(kind: CacheKind, enabled: boolean): Promise<BucketStats> {
  const bucket = bucketOf(kind);
  const dirPath = bucket.dir();
  let files = 0;
  // 走 withScanAccounting：扫描窗口内完成的写入先挂 pendingBytes，扫完补回，
  // 不再像原来那样直接覆盖 totalBytes（那会把这部分增量丢掉，N8）。
  const bytes = await withScanAccounting(kind, async () => {
    let sum = 0;
    try {
      for (const name of await readdir(dirPath)) {
        if (!name.endsWith('.bin')) continue;
        files += 1;
        try {
          sum += (await stat(path.join(dirPath, name))).size;
        } catch { /* 忽略 */ }
      }
    } catch { /* 目录还不存在 */ }
    return sum;
  });
  return { enabled, files, bytes, maxBytes: bucket.maxBytes, ttlMs: bucket.ttlMs, dir: dirPath };
}

/**
 * 缓存用量（设置页 / 状态接口展示）。
 *
 * 顶层字段是**分片桶**（保持原有结构与语义，/api/status 与前端零改动），
 * 新增 `images` 子对象描述图片桶——图片还没进缓存时，这个字段让「谁占了多少」可观测。
 */
export async function getServerCacheStats(): Promise<
  BucketStats & { images: BucketStats }
> {
  const segment = await bucketStats('segment', ENABLED);
  const images = await bucketStats('image', imageCacheEnabled());
  return { ...segment, images };
}

/** 清空服务端缓存（正文 / 元数据 / 临时文件一并清掉），两个桶都清 */
export async function clearServerCache(): Promise<void> {
  for (const kind of ['segment', 'image'] as const) {
    const dirPath = bucketOf(kind).dir();
    try {
      for (const name of await readdir(dirPath)) {
        if (!/\.(bin|meta|tmp)$/.test(name)) continue;
        await unlink(path.join(dirPath, name)).catch(() => {});
      }
    } catch { /* 忽略 */ }
    getGlobals().buckets[kind].totalBytes = 0;
  }
}

/** 当前某个桶的内存记账字节数（排障/测试用；-1 表示尚未扫描） */
export function bucketBytesForTest(kind: CacheKind): number {
  return getGlobals().buckets[kind].totalBytes;
}
