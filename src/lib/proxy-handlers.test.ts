import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * 代理层单测：环境变量解析、m3u8 判定，以及三条回归用例——
 * 1. 溢出（>32MB）的响应**不得**产生任何 `.bin`（C1：半截内容被当完整文件缓存）；
 * 2. 20MB 响应正常缓存，二次 HIT 的字节必须与首次完全一致（零拷贝视图不能错位，N2）；
 * 3. 响应体慢但持续吐字节时不被 REQUEST_TIMEOUT 切断（C2：整链超时改无进展看门狗）。
 *
 * 上游一律 mock `@/lib/fetch-utils` 的 fetchWithSafeRedirects（只替换它，
 * watchBodyProgress 等其余导出保持真实实现），不产生任何真实网络请求。
 */
vi.mock('@/lib/fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/fetch-utils')>();
  return { ...actual, fetchWithSafeRedirects: vi.fn() };
});

import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import { handleProxyRequest, isM3u8TargetUrl, parseProxyEnvInt } from './proxy-handlers';
import { getCachedSegment } from './segment-cache';

const mockFetch = vi.mocked(fetchWithSafeRedirects);

describe('parseProxyEnvInt', () => {
  it('accepts valid integer env values', () => {
    expect(parseProxyEnvInt('8000', 1234, 1, 120_000)).toBe(8000);
    expect(parseProxyEnvInt('0', 1, 0, 10)).toBe(0);
  });

  it('falls back for empty, malformed and out-of-range values', () => {
    expect(parseProxyEnvInt(undefined, 8000, 1, 120_000)).toBe(8000);
    expect(parseProxyEnvInt('', 8000, 1, 120_000)).toBe(8000);
    expect(parseProxyEnvInt('abc', 8000, 1, 120_000)).toBe(8000);
    expect(parseProxyEnvInt('8abc', 8000, 1, 120_000)).toBe(8000);
    expect(parseProxyEnvInt('-1', 8000, 1, 120_000)).toBe(8000);
    expect(parseProxyEnvInt('999999', 8000, 1, 120_000)).toBe(8000);
  });
});

describe('isM3u8TargetUrl', () => {
  it('ignores query string and fragment when detecting m3u8', () => {
    expect(isM3u8TargetUrl('https://cdn.example.com/index.m3u8?token=abc')).toBe(true);
    expect(isM3u8TargetUrl('https://cdn.example.com/index.m3u8#frag')).toBe(true);
    expect(isM3u8TargetUrl('https://cdn.example.com/INDEX.M3U8?x=1')).toBe(true);
    expect(isM3u8TargetUrl('https://cdn.example.com/index.ts?token=abc')).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 代理主链路（handleProxyRequest）
// ---------------------------------------------------------------------------

const MAX_TEE_BYTES = 32 * 1024 * 1024;

let root = '';
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 造一个指向 target 的 /api/proxy 请求（可选带 Range） */
function reqFor(target: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://libretv.local/api/proxy?url=${encodeURIComponent(target)}`, { headers });
}

/**
 * 按块吐字节的响应体。
 * @param distinct 每块内容不同（便于逐字节比对）；false 时复用同一块（大文件用例省内存）
 */
function chunkedBody(
  totalBytes: number,
  chunkBytes: number,
  distinct = true
): ReadableStream<Uint8Array> {
  let sent = 0;
  let seq = 0;
  let shared: Uint8Array | null = null;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) {
        controller.close();
        return;
      }
      const size = Math.min(chunkBytes, totalBytes - sent);
      let chunk: Uint8Array;
      if (distinct) {
        chunk = new Uint8Array(size);
        chunk.fill(seq % 251);
        seq += 1;
      } else {
        shared = shared ?? new Uint8Array(size);
        chunk = shared.subarray(0, size);
      }
      sent += size;
      controller.enqueue(chunk);
    },
  });
}

/** 轮询等待缓存落盘（putCachedSegment 是 void 出去的，不阻塞响应） */
async function waitForCache(url: string, timeoutMs: number): Promise<Buffer | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const hit = await getCachedSegment(url);
    if (hit) return hit;
    if (Date.now() >= deadline) return null;
    await sleep(25);
  }
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'libretv-proxy-'));
  process.env.SERVER_CACHE_DIR = path.join(root, 'segments');
  process.env.SERVER_IMAGE_CACHE_DIR = path.join(root, 'images');
  // 免登录，避免守卫把请求挡在缓存逻辑之前
  process.env.DISABLE_AUTH = '1';
  delete process.env.REQUEST_TIMEOUT;
  mockFetch.mockReset();
});

afterEach(async () => {
  delete process.env.SERVER_CACHE_DIR;
  delete process.env.SERVER_IMAGE_CACHE_DIR;
  delete process.env.DISABLE_AUTH;
  delete process.env.REQUEST_TIMEOUT;
  await rm(root, { recursive: true, force: true });
});

describe('handleProxyRequest · 分片缓存完整性（C1）', () => {
  it('100MB 响应不写缓存：溢出即放弃，不产生任何 .bin', async () => {
    const url = 'https://cdn.example.com/big/whole.ts';
    const total = 100 * 1024 * 1024;
    mockFetch.mockResolvedValueOnce({
      res: new Response(chunkedBody(total, 1024 * 1024, false), {
        status: 200,
        headers: { 'content-type': 'video/mp2t' },
      }),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url), url);
    expect(res.status).toBe(200);
    // 客户端必须收到完整内容（缓存攒不下不能影响播放）
    expect((await res.arrayBuffer()).byteLength).toBe(total);

    // 落盘是异步的：给足时间再断言「什么都没写」
    await sleep(200);
    expect(await getCachedSegment(url)).toBeNull();
    const files = await readdir(process.env.SERVER_CACHE_DIR!).catch(() => [] as string[]);
    expect(files.filter((name) => name.endsWith('.bin'))).toHaveLength(0);
    expect(files.filter((name) => name.endsWith('.tmp'))).toHaveLength(0);
  });

  it('20MB 响应正常缓存，二次请求 HIT 且字节与首次完全一致', async () => {
    const url = 'https://cdn.example.com/mid/whole.ts';
    const total = 20 * 1024 * 1024;
    mockFetch.mockResolvedValueOnce({
      res: new Response(chunkedBody(total, 1024 * 1024), {
        status: 200,
        headers: { 'content-type': 'video/mp2t' },
      }),
      finalUrl: url,
    });

    const first = await handleProxyRequest(reqFor(url), url);
    expect(first.headers.get('X-Cache')).toBe('MISS');
    const firstBytes = Buffer.from(await first.arrayBuffer());
    expect(firstBytes.byteLength).toBe(total);

    const cached = await waitForCache(url, 5000);
    expect(cached).not.toBeNull();
    expect(cached!.byteLength).toBe(total);
    expect(Buffer.compare(cached!, firstBytes)).toBe(0);

    // 二次请求：命中缓存。HIT 路径用的是零拷贝视图（buffer + byteOffset），
    // 字节必须与首次逐字节一致——视图算错会静默返回错位内容。
    const second = await handleProxyRequest(reqFor(url), url);
    expect(second.headers.get('X-Cache')).toBe('HIT');
    expect(second.headers.get('Content-Length')).toBe(String(total));
    const secondBytes = Buffer.from(await second.arrayBuffer());
    expect(secondBytes.byteLength).toBe(total);
    expect(Buffer.compare(secondBytes, firstBytes)).toBe(0);
  });
});

describe('handleProxyRequest · 通用透传超时（C2）', () => {
  it('响应体慢但持续吐字节时不被 REQUEST_TIMEOUT 切断', async () => {
    // REQUEST_TIMEOUT 语义已收窄为「无进展」阈值：60ms 一个字节都收不到才中止
    process.env.REQUEST_TIMEOUT = '60';
    const url = 'https://cdn.example.com/live/movie.flv'; // 非缓存扩展名 → 通用透传
    const chunk = new Uint8Array(1024);
    let sent = 0;
    const slow = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (sent >= 8) {
          controller.close();
          return;
        }
        // 每 25ms 一块：总耗时 200ms ≫ 60ms，但任意间隔都 < 60ms
        await sleep(25);
        controller.enqueue(chunk);
        sent += 1;
      },
    });
    mockFetch.mockResolvedValueOnce({
      res: new Response(slow, { status: 200, headers: { 'content-type': 'video/x-flv' } }),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url), url);
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(8 * 1024);
  });

  it('连上后 0 字节：idle 超时后中止，客户端收到流错误而不是永久悬挂', async () => {
    process.env.REQUEST_TIMEOUT = '50';
    const url = 'https://cdn.example.com/stall/movie.flv';
    mockFetch.mockImplementationOnce(async (_input, init = {}) => {
      const signal = init.signal as AbortSignal | undefined;
      const stalled = new ReadableStream<Uint8Array>({
        start(controller) {
          // 模拟「给了响应头就挂住」的源：只有被 abort 时才让读端失败
          signal?.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
        },
      });
      return {
        res: new Response(stalled, { status: 200, headers: { 'content-type': 'video/x-flv' } }),
        finalUrl: url,
      };
    });

    const res = await handleProxyRequest(reqFor(url), url);
    await expect(res.arrayBuffer()).rejects.toThrow();
  });

  it('206 区间响应一律 private（共享缓存不得复用半截内容）', async () => {
    const url = 'https://cdn.example.com/range/movie.mp4';
    mockFetch.mockResolvedValueOnce({
      res: new Response(new Uint8Array(16), {
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-15/100' },
      }),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url, { range: 'bytes=0-15' }), url);
    expect(res.status).toBe(206);
    expect(res.headers.get('Cache-Control')).toBe('private, max-age=3600');
  });

  it('媒体响应保持 public（内容与用户无关）', async () => {
    const url = 'https://cdn.example.com/plain/movie.mp4';
    mockFetch.mockResolvedValueOnce({
      res: new Response(new Uint8Array(16), {
        status: 200,
        headers: { 'content-type': 'video/mp4' },
      }),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url, { range: 'bytes=0-15' }), url);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=3600');
  });
});

describe('溢出阈值边界（不误伤 32MB 整片）', () => {
  it('恰好 32MB 仍然缓存：溢出判定是 > 而不是 >=', async () => {
    expect(MAX_TEE_BYTES).toBe(32 * 1024 * 1024);
    const url = 'https://cdn.example.com/edge/exactly-32m.ts';
    mockFetch.mockResolvedValueOnce({
      res: new Response(chunkedBody(MAX_TEE_BYTES, 1024 * 1024, false), {
        status: 200,
        headers: { 'content-type': 'video/mp2t' },
      }),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url), url);
    expect((await res.arrayBuffer()).byteLength).toBe(MAX_TEE_BYTES);

    const cached = await waitForCache(url, 5000);
    expect(cached).not.toBeNull();
    expect(cached!.byteLength).toBe(MAX_TEE_BYTES);
  });
});
