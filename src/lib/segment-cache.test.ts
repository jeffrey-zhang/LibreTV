import { mkdtemp, readdir, rm } from 'node:fs/promises';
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
} from './segment-cache';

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
    process.env.SERVER_IMAGE_CACHE_TTL_MS = '20';
    process.env.SERVER_CACHE_TTL_MS = '0'; // 分片永不过期
    const img = 'https://cdn.example.com/cover/ttl.jpg';
    const seg = 'https://cdn.example.com/movie/ttl.ts';

    await putCachedSegment(img, Buffer.from('img-bytes'));
    await putCachedSegment(seg, Buffer.from('seg-bytes'));
    expect(await getCachedSegment(img)).not.toBeNull();

    await sleep(60);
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
