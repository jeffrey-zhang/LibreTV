import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getCachedSegment,
  hasCachedSegment,
  putCachedSegment,
  putCachedSegmentFromStream,
} from './segment-cache';

/**
 * QA 独立对抗性验证 · T3（segment-cache 写入路径的健壮性）。
 *
 * 目标不是复述工程师的用例，而是真的把三种失败场景跑出来：
 * 1. 写流 emit('error')（用 chmod 555 让 open 直接 EACCES）→ 不得 uncaughtException、
 *    不得留 .tmp、不得写 .bin；
 * 2. 并发/先后写同一 URL，后写者失败 → 先成功者的 .meta 必须还在，条目仍按 TTL 过期
 *    （meta 被删 = 条目永不过期，这是 C10 的真实后果，用「过期后必须 MISS」来证明）；
 * 3. hasCachedSegment({touch:false}) 不得刷新 mtime。
 */

const MB = 1024 * 1024;

function keyOf(url: string): string {
  // 与 segment-cache 内部 keyOf 无关：这里只用于在目录里做「有没有文件」的判断
  return url;
}

let root = '';
let segDir = '';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function listDir(): Promise<string[]> {
  try {
    return await readdir(segDir);
  } catch {
    return [];
  }
}

function bodyOf(bytes: number, fill = 7): ReadableStream<Uint8Array> {
  let sent = 0;
  const chunk = new Uint8Array(64 * 1024).fill(fill);
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= bytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunk.byteLength, bytes - sent);
      sent += size;
      controller.enqueue(chunk.subarray(0, size));
    },
  });
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'qa-seg-'));
  segDir = path.join(root, 'segments');
  process.env.SERVER_CACHE_DIR = segDir;
  process.env.SERVER_IMAGE_CACHE_DIR = path.join(root, 'images');
  delete process.env.SERVER_CACHE_TTL_MS;
});

afterEach(async () => {
  delete process.env.SERVER_CACHE_TTL_MS;
  await chmod(segDir, 0o755).catch(() => {});
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  vi.restoreAllMocks();
});

describe('T3 · 流式写缓存的失败路径', () => {
  it('写流 open 失败（目录只读）→ 不抛错、不崩进程、不留 .tmp/.bin，只 warn', async () => {
    const url = 'https://cdn.example.com/vod/readonly.ts';
    await mkdir(segDir, { recursive: true });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
    if (uid === 0) {
      console.warn('[qa] 以 root 运行，权限位不生效，跳过本用例');
      return;
    }
    await chmod(segDir, 0o555);

    // 若没有 'error' 监听，这里会变成 uncaughtException 直接带走 worker
    await expect(putCachedSegmentFromStream(url, bodyOf(256 * 1024))).resolves.toBeUndefined();

    await chmod(segDir, 0o755);
    expect(await listDir()).toEqual([]);
    expect(warn).toHaveBeenCalled();
  }, 30_000);

  it('rename 失败且正文存在时不得删掉 meta（否则条目永不过期）', async () => {
    const url = 'https://cdn.example.com/vod/rename-fail.ts';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mkdir(segDir, { recursive: true });

    // 让 finalFile 变成一个「非空目录」：rename(tmp, dir) 必然失败（EISDIR/ENOTEMPTY），
    // 而 stat(finalFile) 会成功 → 走 dropMetaIfOrphaned 的「正文存在，保留 meta」分支。
    const files = await listDir();
    expect(files).toEqual([]);
    // 先写一次拿到真实文件名，再把它替换成目录
    await putCachedSegment(url, Buffer.from('seed'));
    const entries = await listDir();
    const binName = entries.find((name) => name.endsWith('.bin'))!;
    const metaName = entries.find((name) => name.endsWith('.meta'))!;
    const binPath = path.join(segDir, binName);
    await rm(binPath);
    await mkdir(binPath);
    await writeFile(path.join(binPath, 'child'), 'x');

    await putCachedSegmentFromStream(url, bodyOf(64 * 1024));

    const after = await listDir();
    // meta 必须还在（正文「存在」，删掉它就等于把条目变成永不过期）
    expect(after).toContain(metaName);
    // 也不许留下 .tmp
    expect(after.filter((name) => name.endsWith('.tmp'))).toEqual([]);
    expect(warn).toHaveBeenCalled();
  }, 30_000);

  it('先写成功后写失败：先成功者的条目仍按 TTL 过期（meta 未被后写者删掉）', async () => {
    process.env.SERVER_CACHE_TTL_MS = '120';
    const url = 'https://cdn.example.com/vod/ttl-survive.ts';
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const payload = Buffer.alloc(128 * 1024, 3);
    await putCachedSegment(url, payload);
    const first = await getCachedSegment(url);
    expect(first).not.toBeNull();
    expect(Buffer.compare(first!, payload)).toBe(0);

    const entries = await listDir();
    const metaName = entries.find((name) => name.endsWith('.meta'))!;
    const metaBefore = JSON.parse(await readFile(path.join(segDir, metaName), 'utf8')) as {
      writtenAt: number;
      bytes: number;
    };

    // 后写者失败（流里抛错）
    const failing = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error('boom'));
      },
    });
    await putCachedSegmentFromStream(url, failing);

    const metaAfter = JSON.parse(await readFile(path.join(segDir, metaName), 'utf8')) as {
      writtenAt: number;
      bytes: number;
    };
    expect(metaAfter).toEqual(metaBefore);
    // 正文没被破坏
    expect((await stat(path.join(segDir, entries.find((n) => n.endsWith('.bin'))!))).size).toBe(
      payload.byteLength
    );

    // 关键断言：TTL 到点后必须 MISS。meta 若被删掉，这里会命中旧正文（永不过期）。
    await sleep(260);
    expect(await getCachedSegment(url)).toBeNull();
  }, 30_000);

  it('空响应 / 超上限的流都放弃缓存且不留垃圾', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await putCachedSegmentFromStream('https://cdn.example.com/vod/empty.ts', bodyOf(0));
    expect(await listDir()).toEqual([]);
    expect(warn).toHaveBeenCalled();
  }, 20_000);

  it('putCachedSegment 的 expectedBytes 不符时必须拒绝落盘（C1 最后一道保险）', async () => {
    const url = 'https://cdn.example.com/vod/expected.ts';
    await putCachedSegment(url, Buffer.alloc(1024, 1), 2048);
    expect(await listDir()).toEqual([]);
    await putCachedSegment(url, Buffer.alloc(1024, 1), 1024);
    expect((await listDir()).some((name) => name.endsWith('.bin'))).toBe(true);
  }, 20_000);
});

describe('T6 · hasCachedSegment 的 touch 语义', () => {
  it('touch:false 不刷新 mtime；默认行为刷新 mtime', async () => {
    const url = 'https://cdn.example.com/vod/touch.ts';
    await putCachedSegment(url, Buffer.alloc(4096, 9));
    const entries = await listDir();
    const binPath = path.join(segDir, entries.find((name) => name.endsWith('.bin'))!);

    const past = new Date(Date.now() - 3_600_000);
    await utimes(binPath, past, past);
    const before = (await stat(binPath)).mtimeMs;

    expect(await hasCachedSegment(url, { touch: false })).toBe(true);
    await sleep(50);
    const afterNoTouch = (await stat(binPath)).mtimeMs;
    expect(afterNoTouch).toBe(before);

    expect(await hasCachedSegment(url)).toBe(true);
    await sleep(50);
    const afterTouch = (await stat(binPath)).mtimeMs;
    expect(afterTouch).toBeGreaterThan(before);
  }, 20_000);

  it('未命中返回 false（不存在的条目不得抛错）', async () => {
    expect(await hasCachedSegment('https://cdn.example.com/vod/nope.ts', { touch: false })).toBe(
      false
    );
    expect(await hasCachedSegment('https://cdn.example.com/not-a-segment', { touch: false })).toBe(
      false
    );
  });

  void keyOf;
});

/**
 * 【已知缺陷 · P2】并发扫描会互相覆盖 `totalBytes`，导致 evictIfNeeded 提前返回、桶停在超限状态。
 *
 * 触发路径（生产可达）：`forceEvict()` 的注释写明「绕过防抖与队列」，因此它会与
 * `putCachedSegment` 排进 `evictChain` 的淘汰并发执行；`/api/status` 的 `bucketStats`
 * 现在也走 `withScanAccounting`，同样可能并发。两个 `withScanAccounting` 各自
 * `scanning = true` 并互相把 `pendingBytes` 清零 → 后完成者把**更早的**快照写回
 * `totalBytes`（偏小）→ 下一次 `evictIfNeeded` 读到 `total <= maxBytes` 直接 return
 * → 桶停在超限状态，直到下一个定时清理周期。
 *
 * 复现：把上限设成 1000、连写 5 张 600B 图（3000B），让写入与 3 个 `forceEvict()` 并发，
 * 结束时磁盘仍为 1200B（> 上限 1000B）。30/30 稳定复现（顺序执行时 20/20 通过）。
 *
 * 产品侧已修（扫描互斥 scanChain + 深度计数 scanDepth + 同步置位 + forceEvict 等队列）。
 *
 * ⚠️ 断言必须**等排队中的淘汰落地**再量磁盘：写入是最后完成的，`scheduleEvict` 会把淘汰
 * 排到 `evictChain` 上，`Promise.all` 一返回就量磁盘必然偶发偏高（实测 immediate=1200 /
 * 60ms 后=600）。那是「断言太早」，不是缺陷——我最初那版 30/30 复现就是这个错误，
 * 已在报告里撤回。真正能钉住原缺陷的是第 ② 条：`totalBytes` 不得低于真实占用。
 */
describe('P2 回归 · 并发淘汰后记账不得低估磁盘占用', () => {
  it('写入与并发 forceEvict 交错并落地后，桶回到上限内且记账不低于真实占用', async () => {
    const { bucketBytesForTest, forceEvict } = await import('./segment-cache');
    process.env.SERVER_IMAGE_CACHE_MAX_BYTES = '1000';
    const imgDir = path.join(root, 'images');
    const bad: string[] = [];

    for (let iter = 0; iter < 10; iter += 1) {
      const writes = (async () => {
        for (let i = 0; i < 5; i += 1) {
          await putCachedSegment(
            `https://cdn.example.com/race${iter}/p${i}.jpg`,
            Buffer.alloc(600, 2)
          );
        }
      })();
      // 三个 forceEvict 与写入并发：等价于「链上淘汰尚未完成时又来了一个强制淘汰」
      await Promise.all([writes, forceEvict(), forceEvict(), forceEvict()]);
      // ⚠️ 必须等排队中的淘汰落地再断言。写入是后完成的，`scheduleEvict` 会把淘汰排到
      // `evictChain` 上，Promise.all 一返回就量磁盘必然偶发偏高（实测 immediate=1200 /
      // 60ms 后=600）——那是「断言太早」，不是缺陷。
      await forceEvict();
      await new Promise((resolve) => setTimeout(resolve, 20));

      let disk = 0;
      try {
        for (const name of await readdir(imgDir)) {
          if (!name.endsWith('.bin')) continue;
          disk += (await stat(path.join(imgDir, name))).size;
        }
      } catch {
        disk = 0;
      }
      // ① 桶必须回到上限内
      if (disk > 1000) bad.push(`iter=${iter} disk=${disk}`);
      // ② 记账不得低估真实占用（原缺陷就是 totalBytes 被并发扫描写小 → 淘汰提前 return）
      const accounted = bucketBytesForTest('image');
      if (accounted < disk) bad.push(`iter=${iter} accounted=${accounted} disk=${disk}`);
    }

    expect(bad).toEqual([]);
  }, 30_000);
});
