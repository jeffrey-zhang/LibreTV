import { createWriteStream } from 'node:fs';
import { mkdtemp, readdir, rename, rm } from 'node:fs/promises';
import { Writable } from 'node:stream';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bucketBytesForTest,
  getCachedSegment,
  getServerCacheStats,
  forceEvict,
  imageCacheDir,
  isCacheableImage,
  isCacheableSegment,
  joinSegmentFetch,
  kindOf,
  putCachedSegment,
  putCachedSegmentFromStream,
} from './segment-cache';

/**
 * 写流与 rename 必须可控：C3（写流无 error 监听 → uncaughtException → 进程退出）与
 * C10（失败路径删掉并发写者的 meta → 条目永不过期）都无法用真实文件系统稳定复现。
 * 只包一层 spy，默认行为仍是真实的 fs 实现，其他用例不受影响。
 */
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, createWriteStream: vi.fn(actual.createWriteStream) };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, rename: vi.fn(actual.rename) };
});

/** 一个独立于真实部署目录的临时缓存根，测试之间互不干扰 */
let root = '';

const ENV_KEYS = [
  'SERVER_CACHE_DIR',
  'SERVER_IMAGE_CACHE_DIR',
  'SERVER_IMAGE_CACHE',
  'SERVER_IMAGE_CACHE_MAX_BYTES',
  'SERVER_IMAGE_CACHE_TTL_MS',
  'SERVER_IMAGE_MAX_ENTRY_BYTES',
  'SERVER_CACHE_MAX_BYTES',
  'SERVER_CACHE_TTL_MS',
] as const;

function clearEnv(): void {
  for (const key of ENV_KEYS) delete process.env[key];
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(async () => {
  clearEnv();
  root = await mkdtemp(path.join(tmpdir(), 'libretv-cache-'));
  process.env.SERVER_CACHE_DIR = path.join(root, 'segments');
  process.env.SERVER_IMAGE_CACHE_DIR = path.join(root, 'images');
});

afterEach(async () => {
  clearEnv();
  await rm(root, { recursive: true, force: true });
});

describe('kindOf · 资源桶判定', () => {
  it('图片扩展名 → image（含大写与带查询串）', () => {
    const urls = [
      'https://cdn.example.com/a.jpg',
      'https://cdn.example.com/a.jpeg',
      'https://cdn.example.com/a.png',
      'https://cdn.example.com/a.webp',
      'https://cdn.example.com/a.avif',
      'https://cdn.example.com/a.gif',
      'https://cdn.example.com/a.jpg?token=abc',
      'https://cdn.example.com/a.WEBP',
    ];
    for (const url of urls) expect(kindOf(url)).toBe('image');
  });

  it('分片扩展名 → segment（含带查询串）', () => {
    const urls = [
      'https://cdn.example.com/a.ts',
      'https://cdn.example.com/a.m4s',
      'https://cdn.example.com/a.mp4',
      'https://cdn.example.com/a.m4a',
      'https://cdn.example.com/a.aac',
      'https://cdn.example.com/a.key',
      'https://cdn.example.com/a.ts?sign=xyz',
    ];
    for (const url of urls) expect(kindOf(url)).toBe('segment');
  });

  it('其它一律 null（不进缓存）', () => {
    const urls = [
      'https://cdn.example.com/index.html',
      'https://cdn.example.com/list.m3u8',
      'https://cdn.example.com/data.json',
      '',
      // 无扩展名的封面（实测占 0.2%）：判定发生在拿到响应头之前，只能放行给直通路径
      'https://encrypted-tbn0.gstatic.com/images?q=tbn:ANd9GcABC',
      'https://cdn.example.com/pic?id=123',
    ];
    for (const url of urls) expect(kindOf(url)).toBeNull();
  });

  it('isCacheableSegment / isCacheableImage 与 kindOf 完全一致', () => {
    expect(isCacheableSegment('https://x.com/a.ts')).toBe(true);
    expect(isCacheableImage('https://x.com/a.ts')).toBe(false);
    expect(isCacheableImage('https://x.com/a.webp')).toBe(true);
    expect(isCacheableSegment('https://x.com/a.webp')).toBe(false);
    expect(isCacheableSegment('https://x.com/a.html')).toBe(false);
    expect(isCacheableImage('https://x.com/a.html')).toBe(false);
  });

  it('SERVER_IMAGE_CACHE=0 只关图片桶，分片桶照常', () => {
    process.env.SERVER_IMAGE_CACHE = '0';
    expect(kindOf('https://x.com/a.jpg')).toBeNull();
    expect(isCacheableImage('https://x.com/a.jpg')).toBe(false);
    expect(kindOf('https://x.com/a.ts')).toBe('segment');
  });
});

describe('图片桶 · 独立目录与独立配额', () => {
  const SEG = 'https://cdn.example.com/movie/seg-1.ts';
  const IMG = 'https://cdn.example.com/cover/poster-1.jpg';

  it('两个桶落在各自目录，用量分开统计', async () => {
    await putCachedSegment(SEG, Buffer.alloc(1000, 1));
    await putCachedSegment(IMG, Buffer.alloc(2000, 2));

    const stats = await getServerCacheStats();
    expect(stats.dir).toBe(process.env.SERVER_CACHE_DIR);
    expect(stats.files).toBe(1);
    expect(stats.bytes).toBe(1000);

    expect(stats.images.dir).toBe(process.env.SERVER_IMAGE_CACHE_DIR);
    expect(stats.images.enabled).toBe(true);
    expect(stats.images.files).toBe(1);
    expect(stats.images.bytes).toBe(2000);

    // 磁盘层面也确认一次：图片不会写进分片目录
    expect((await readdir(process.env.SERVER_CACHE_DIR!)).filter((n) => n.endsWith('.bin'))).toHaveLength(1);
    expect((await readdir(process.env.SERVER_IMAGE_CACHE_DIR!)).filter((n) => n.endsWith('.bin'))).toHaveLength(1);
  });

  it('图片配额超限触发淘汰时，分片一条都不少', async () => {
    process.env.SERVER_IMAGE_CACHE_MAX_BYTES = '1000';
    await putCachedSegment(SEG, Buffer.alloc(5000, 1));
    for (let i = 0; i < 5; i += 1) {
      await putCachedSegment(`https://cdn.example.com/cover/p${i}.jpg`, Buffer.alloc(600, 2));
    }

    await forceEvict();

    const stats = await getServerCacheStats();
    // 分片桶完全不受图片淘汰影响
    expect(stats.files).toBe(1);
    expect(stats.bytes).toBe(5000);
    // 图片桶被压到上限的 90%（1000 * 0.9 = 900）以下
    expect(stats.images.bytes).toBeLessThanOrEqual(900);
  });

  it('图片记账与分片记账互不污染（内存计数分开）', async () => {
    await getServerCacheStats(); // 先让两个桶完成一次扫描，totalBytes 从 -1 变为真实值
    const segBefore = bucketBytesForTest('segment');
    const imgBefore = bucketBytesForTest('image');

    await putCachedSegment(IMG, Buffer.alloc(4096, 3));

    expect(bucketBytesForTest('segment')).toBe(segBefore);
    expect(bucketBytesForTest('image')).toBe(imgBefore + 4096);
  });
});

describe('图片桶 · 单条上限与 TTL', () => {
  it('超过单条上限（默认 1MB）的图片不落盘', async () => {
    const url = 'https://cdn.example.com/cover/too-big.jpg';
    await putCachedSegment(url, Buffer.alloc(1024 * 1024 + 1, 1));
    expect(await getCachedSegment(url)).toBeNull();

    // 恰好等于上限的仍然缓存（边界不误伤）
    const edge = 'https://cdn.example.com/cover/edge.jpg';
    await putCachedSegment(edge, Buffer.alloc(1024 * 1024, 1));
    expect(await getCachedSegment(edge)).not.toBeNull();
  });

  it('图片 TTL 独立生效：图片过期时同一时刻写入的分片仍可命中', async () => {
    // TTL 从 20ms 放宽到 200ms、等待从 60ms 放宽到 350ms：这条用例原本是 flaky 的——
    // 它把 TTL 设成 20ms 后立刻读，而真实磁盘写入偶尔就要超过 20ms（CI 上更明显），
    // 于是「刚写完的图片」在第一次断言时就已经过期。语义（图片过期 / 分片仍命中）不变。
    process.env.SERVER_IMAGE_CACHE_TTL_MS = '200';
    process.env.SERVER_CACHE_TTL_MS = '0'; // 分片永不过期
    const img = 'https://cdn.example.com/cover/ttl.jpg';
    const seg = 'https://cdn.example.com/movie/ttl.ts';

    await putCachedSegment(img, Buffer.from('img-bytes'));
    await putCachedSegment(seg, Buffer.from('seg-bytes'));
    expect(await getCachedSegment(img)).not.toBeNull();

    await sleep(350);
    expect(await getCachedSegment(img)).toBeNull();
    expect(await getCachedSegment(seg)).not.toBeNull();
  });

  it('图片目录默认落在 .cache/images（与分片目录分离）', () => {
    delete process.env.SERVER_IMAGE_CACHE_DIR;
    expect(imageCacheDir()).toBe(path.join(process.cwd(), '.cache', 'images'));
  });
});

describe('joinSegmentFetch · 流式 singleflight 兜底', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('首块数据到达后取消 15s 兜底：慢源正常收流不被提前结算', async () => {
    vi.useFakeTimers();
    const url = 'https://cdn.example.com/slow.ts';
    const slot = joinSegmentFetch(url);
    expect(slot.leader).toBe(true);
    // 同一分片后到的请求成为 follower，不共享响应流
    expect(joinSegmentFetch(url).leader).toBe(false);

    // 模拟 pull 回调收到第一块有效数据
    slot.cancelGuard();
    vi.advanceTimersByTime(20_000);

    const settled = vi.fn();
    void slot.done.then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    // 真正结束时才唤醒 follower，并注销登记
    slot.finish();
    await Promise.resolve();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(joinSegmentFetch(url).leader).toBe(true);
  });

  it('响应体从未被消费时，15s 兜底仍会注销悬挂登记', async () => {
    vi.useFakeTimers();
    const url = 'https://cdn.example.com/abandoned.ts';
    const slot = joinSegmentFetch(url);
    const settled = vi.fn();
    void slot.done.then(settled);

    vi.advanceTimersByTime(15_000);
    await Promise.resolve();
    expect(settled).toHaveBeenCalledTimes(1);
    expect(joinSegmentFetch(url).leader).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 写入路径的健壮性（C3 / C10）与调用方保险（expectedBytes）
// ---------------------------------------------------------------------------

/** 一个 body：吐 n 块固定内容后关闭 */
function bodyOf(chunks: number, size = 1024): ReadableStream<Uint8Array> {
  let sent = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= chunks) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(size).fill(sent % 251));
      sent += 1;
    },
  });
}

/**
 * 造一个「写入即失败」的假写流：模拟 EISDIR / EACCES / ENOSPC 这类打开或写入失败。
 *
 * error 派发两次：
 * - 同步一次：让用例不依赖 nextTick 时序（真实写流的 open 阶段失败也是紧接着就报）；
 * - nextTick 一次：与真实 Writable 的 errorOrDestroy 一致。**这一发是 C3 的判据**——
 *   修复前没有任何 'error' 监听，这一发就是 uncaughtException（进程退出）。
 */
function failingWriteStream(message: string): ReturnType<typeof createWriteStream> {
  const ws = new Writable({
    write(_chunk, _enc, cb) {
      cb(new Error(message));
    },
  }) as unknown as ReturnType<typeof createWriteStream>;
  const write = ws.write.bind(ws);
  (ws as unknown as { write: typeof ws.write }).write = ((chunk: unknown, ...rest: unknown[]) => {
    const ok = write(chunk as never, ...(rest as never[]));
    process.nextTick(() => ws.emit('error', new Error(message)));
    ws.emit('error', new Error(message));
    return ok;
  }) as typeof ws.write;
  return ws;
}

describe('putCachedSegmentFromStream · 写流错误（C3）', () => {
  it('写流 emit(error) 时不产生 uncaughtException、不留 .tmp/.bin/.meta，且不抛出', async () => {
    const url = 'https://cdn.example.com/broken/write.ts';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.mocked(createWriteStream).mockImplementationOnce(() => failingWriteStream('EISDIR: illegal operation on a directory'));

    // 调用方是后台预取：这个 Promise 永远不该 reject（reject 会变成 unhandledRejection）
    await expect(putCachedSegmentFromStream(url, bodyOf(3))).resolves.toBeUndefined();

    expect(await getCachedSegment(url)).toBeNull();
    const files = await readdir(process.env.SERVER_CACHE_DIR!).catch(() => [] as string[]);
    expect(files.filter((n) => n.endsWith('.tmp'))).toHaveLength(0);
    expect(files.filter((n) => n.endsWith('.bin'))).toHaveLength(0);
    expect(files.filter((n) => n.endsWith('.meta'))).toHaveLength(0);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('写流正常时照常落盘（错误处理没把正常路径一起废掉）', async () => {
    const url = 'https://cdn.example.com/ok/write.ts';
    await putCachedSegmentFromStream(url, bodyOf(3));
    const cached = await getCachedSegment(url);
    expect(cached).not.toBeNull();
    expect(cached!.byteLength).toBe(3 * 1024);
  });
});

describe('写入失败时的 meta 归属（C10）', () => {
  it('并发 A 成功 / B 的 rename 失败 → A 的 .meta 存活且 TTL 仍生效', async () => {
    // TTL 设短：若 meta 被误删，条目会退化成「永不过期」，下面的过期断言就会失败
    process.env.SERVER_CACHE_TTL_MS = '80';
    const url = 'https://cdn.example.com/movie/concurrent.ts';
    const dir = process.env.SERVER_CACHE_DIR!;

    // A：完整写入
    await putCachedSegment(url, Buffer.alloc(1000, 1));
    expect((await readdir(dir)).filter((n) => n.endsWith('.meta'))).toHaveLength(1);

    // B：同 URL 并发写入，rename 失败（ENOSPC / EACCES / EXDEV）
    vi.mocked(rename).mockRejectedValueOnce(new Error('ENOSPC: no space left on device'));
    await putCachedSegment(url, Buffer.alloc(1000, 2));

    // 失败路径不许删掉「有正文」条目的 meta
    const metas = (await readdir(dir)).filter((n) => n.endsWith('.meta'));
    expect(metas).toHaveLength(1);
    expect((await readdir(dir)).filter((n) => n.endsWith('.tmp'))).toHaveLength(0);

    // TTL 仍在工作：过期后必须 MISS（不是「永不过期」）
    await sleep(150);
    expect(await getCachedSegment(url)).toBeNull();
  });

  it('首次写入失败（正文不存在）时孤儿 meta 会被清掉', async () => {
    const url = 'https://cdn.example.com/movie/orphan.ts';
    const dir = process.env.SERVER_CACHE_DIR!;
    vi.mocked(rename).mockRejectedValueOnce(new Error('EACCES: permission denied'));
    await putCachedSegment(url, Buffer.alloc(512, 9));
    const files = await readdir(dir).catch(() => [] as string[]);
    expect(files.filter((n) => n.endsWith('.bin'))).toHaveLength(0);
    expect(files.filter((n) => n.endsWith('.meta'))).toHaveLength(0);
    expect(files.filter((n) => n.endsWith('.tmp'))).toHaveLength(0);
  });
});

describe('putCachedSegment · expectedBytes 保险', () => {
  it('字节数不符时放弃写入（防止把半截内容当完整文件落盘）', async () => {
    const url = 'https://cdn.example.com/movie/half.ts';
    await putCachedSegment(url, Buffer.alloc(1000, 1), 2000);
    expect(await getCachedSegment(url)).toBeNull();

    // 相符时正常写入（不能因为加了保险就把正常路径废掉）
    await putCachedSegment(url, Buffer.alloc(1000, 1), 1000);
    expect(await getCachedSegment(url)).not.toBeNull();
  });
});
