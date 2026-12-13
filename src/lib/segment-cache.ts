import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, readdir, rename, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';

/**
 * 服务端分片缓存（本机定制）。
 *
 * 浏览器里的缓存只能服务一个浏览器；电视端的 TVBox 直接连采集站，完全享受不到。
 * 把缓存放到服务端后，凡是经过本站的分片请求——浏览器、电视浏览器、以及让 TVBox 走本站中转的
 * 聚合源——都共用同一份缓存：同一集被第二台设备打开时直接命中，不再重复回源。
 *
 * 只缓存媒体分片（.ts/.m4s/.mp4/.aac 等），不缓存播放列表：点播播放列表几乎不变，
 * 但直播列表每次请求都应取最新，混在一起容易出错，收益也小。
 */

const ENABLED = process.env.SERVER_CACHE !== '0';

function parseBytes(raw: string | undefined, fallback: number): number {
  const text = raw?.trim();
  if (!text || !/^\d+$/.test(text)) return fallback;
  const n = Number(text);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 缓存目录：默认在程序目录下的 .cache/segments */
export function cacheDir(): string {
  return process.env.SERVER_CACHE_DIR || path.join(process.cwd(), '.cache', 'segments');
}

/** 容量上限，默认 4GB；超出后按最近最少使用淘汰 */
export const MAX_CACHE_BYTES = parseBytes(process.env.SERVER_CACHE_MAX_BYTES, 4 * 1024 * 1024 * 1024);

/**
 * 条目有效期，默认 72 小时；0 表示永不过期。
 * 写入时间记录在旁路的 .meta 文件里，和 mtime（最近使用时间）彻底分离，
 * 这样命中时刷新 mtime 做 LRU 不会顺带把 TTL 续期。
 */
export const CACHE_TTL_MS = parseBytes(process.env.SERVER_CACHE_TTL_MS, 72 * 60 * 60 * 1000);

/** 单个分片上限：超过这个体积的多半不是分片（例如整段 mp4），缓存它会很快吃满磁盘 */
const MAX_ENTRY_BYTES = 32 * 1024 * 1024;

/** 残留临时文件的清理年龄：默认 10 分钟，远大于单片最长下载时间 */
const STALE_TMP_MS = 10 * 60 * 1000;

const SEGMENT_EXT = /\.(ts|m4s|m4v|m4a|mp4|aac|key)(?:$|[?#])/i;

/** 这个地址是否值得放进服务端缓存 */
export function isCacheableSegment(url: string): boolean {
  if (!ENABLED) return false;
  return SEGMENT_EXT.test(url);
}

function keyOf(url: string): string {
  return createHash('sha256').update(url).digest('hex').slice(0, 40);
}

function fileOf(url: string): string {
  return path.join(cacheDir(), keyOf(url) + '.bin');
}

function metaOf(url: string): string {
  return path.join(cacheDir(), keyOf(url) + '.meta');
}

interface SegmentMeta {
  /** 写入完成时刻（epoch ms），只用于 TTL；命中时的 utimes 不会改它 */
  writtenAt: number;
  /** 写入字节数，便于排查缓存内容是否完整 */
  bytes: number;
}

async function readMeta(file: string): Promise<SegmentMeta | null> {
  try {
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Partial<SegmentMeta>;
    if (typeof parsed.writtenAt === 'number' && Number.isFinite(parsed.writtenAt)) {
      return {
        writtenAt: parsed.writtenAt,
        bytes: typeof parsed.bytes === 'number' && Number.isFinite(parsed.bytes) ? parsed.bytes : 0,
      };
    }
  } catch { /* 老缓存没有 meta，或 meta 写坏了：退化成「不过期」 */ }
  return null;
}

/** 命中则返回分片内容并刷新使用时间（LRU），未命中或已过期返回 null */
export async function getCachedSegment(url: string): Promise<Buffer | null> {
  if (!isCacheableSegment(url)) return null;
  const file = fileOf(url);
  try {
    const data = await readFile(file);
    if (CACHE_TTL_MS > 0) {
      const meta = await readMeta(metaOf(url));
      // 没有 meta 的历史条目不判定过期（兼容旧缓存），有 meta 才按写入时间算 TTL
      if (meta && Date.now() - meta.writtenAt > CACHE_TTL_MS) {
        void Promise.all([
          unlink(file).catch(() => {}),
          unlink(metaOf(url)).catch(() => {}),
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

let totalBytes = -1;

async function currentTotal(): Promise<number> {
  if (totalBytes >= 0) return totalBytes;
  try {
    const dirPath = cacheDir();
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
    totalBytes = sum;
  } catch {
    totalBytes = 0;
  }
  return totalBytes;
}

/** 按最近最少使用淘汰，直到回落到上限以内 */
async function evictIfNeeded(): Promise<void> {
  let total = await currentTotal();
  if (total <= MAX_CACHE_BYTES) return;
  const dirPath = cacheDir();
  let files: string[] = [];
  try {
    files = (await readdir(dirPath)).filter((n) => n.endsWith('.bin'));
  } catch {
    return;
  }
  const entries: Array<{ file: string; size: number; atime: number }> = [];
  for (const name of files) {
    try {
      const info = await stat(path.join(dirPath, name));
      entries.push({ file: path.join(dirPath, name), size: info.size, atime: info.mtimeMs });
    } catch { /* 忽略 */ }
  }
  entries.sort((a, b) => a.atime - b.atime);
  for (const entry of entries) {
    if (total <= MAX_CACHE_BYTES * 0.9) break;
    try {
      await unlink(entry.file);
      // meta 与正文同生共死，避免孤儿 meta 让后续同名条目误判 TTL
      await unlink(entry.file.replace(/\.bin$/, '.meta')).catch(() => {});
      total -= entry.size;
    } catch { /* 忽略 */ }
  }
  totalBytes = Math.max(0, total);
}

/**
 * 写入缓存；失败（磁盘满、无权限）只是不缓存，不影响这次请求。
 *
 * 写临时文件 + 同目录 rename：POSIX 上 rename 是原子替换，读者只会看到旧完整文件或新完整文件，
 * 绝不会读到写了一半的分片。每个写入者用独立的临时文件名（随机后缀），并发写同一 URL 时不会
 * 互相截断对方的临时文件；最终内容由最后一个 rename 决定，始终是某一次完整写入。
 */
export async function putCachedSegment(url: string, data: Buffer): Promise<void> {
  if (!isCacheableSegment(url) || data.byteLength === 0 || data.byteLength > MAX_ENTRY_BYTES) return;
  const dirPath = cacheDir();
  const finalFile = fileOf(url);
  const metaFile = metaOf(url);
  const tmpFile = path.join(dirPath, `${path.basename(finalFile)}.${process.pid}.${randomUUID()}.tmp`);
  let tmpCreated = false;
  let metaWritten = false;
  try {
    await mkdir(dirPath, { recursive: true });
    let previousSize = 0;
    try { previousSize = (await stat(finalFile)).size; } catch { /* 首次写入 */ }
    await writeFile(tmpFile, data);
    tmpCreated = true;
    // meta 先落盘：一旦正文 rename 成功，就一定带着匹配的时间戳。
    await writeFile(metaFile, JSON.stringify({ writtenAt: Date.now(), bytes: data.byteLength } satisfies SegmentMeta));
    metaWritten = true;
    await rename(tmpFile, finalFile);
    tmpCreated = false;
    if (totalBytes >= 0) totalBytes += data.byteLength - previousSize;
    void evictIfNeeded().catch(() => {});
  } catch {
    // 写入失败：清掉临时文件与刚写出的 meta，避免半截内容被当命中或误导 TTL 判定
    if (tmpCreated) await unlink(tmpFile).catch(() => {});
    if (metaWritten) await unlink(metaFile).catch(() => {});
  }
}

/** 同一分片的并发请求只回源一次（两台设备同时看同一集时尤其明显） */
const inflight = new Map<string, Promise<Buffer | null>>();

/**
 * 完整 Buffer 加载器的 singleflight：后到的请求直接复用首个请求的结果。
 * 注意：流式代理不能用它共享响应体（ReadableStream 只能有一个 reader），
 * 流式路径请用下面的 joinSegmentFetch（只共享完成信号，不共享响应流）。
 */
export function fetchSegmentOnce(url: string, loader: () => Promise<Buffer | null>): Promise<Buffer | null> {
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

const inflightWrites = new Map<string, Promise<void>>();

/**
 * 流式分片回源的 singleflight 登记（不复制响应流）。
 *
 * 首个请求成为 leader，正常回源并边下边发；后到的请求只拿到同一个「完成信号」，
 * 等 leader 攒完写盘后重新查缓存——命中就直接用缓存应答，等不到再各自回源。
 * 这样既避免两路重复回源，又不引入流复制：共享同一个 ReadableStream 会让第二个
 * reader 触发 "stream is locked"，是比重复下载更难查的故障。
 */
export function joinSegmentFetch(url: string): SegmentFetchSlot {
  const noop = (): void => {};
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

/** 缓存用量（设置页 / 状态接口展示） */
export async function getServerCacheStats(): Promise<{
  enabled: boolean;
  files: number;
  bytes: number;
  maxBytes: number;
  ttlMs: number;
  dir: string;
}> {
  const dirPath = cacheDir();
  let files = 0;
  let bytes = 0;
  try {
    for (const name of await readdir(dirPath)) {
      if (!name.endsWith('.bin')) continue;
      files += 1;
      try {
        bytes += (await stat(path.join(dirPath, name))).size;
      } catch { /* 忽略 */ }
    }
  } catch { /* 目录还不存在 */ }
  totalBytes = bytes;
  return { enabled: ENABLED, files, bytes, maxBytes: MAX_CACHE_BYTES, ttlMs: CACHE_TTL_MS, dir: dirPath };
}

/** 清空服务端缓存（正文 / 元数据 / 临时文件一并清掉） */
export async function clearServerCache(): Promise<void> {
  const dirPath = cacheDir();
  try {
    for (const name of await readdir(dirPath)) {
      if (!/\.(bin|meta|tmp)$/.test(name)) continue;
      await unlink(path.join(dirPath, name)).catch(() => {});
    }
  } catch { /* 忽略 */ }
  totalBytes = 0;
}
