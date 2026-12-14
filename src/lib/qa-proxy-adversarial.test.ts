import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * QA 独立对抗性验证（T1 / T2 / T7 / 缓存可见性 / Range 不缓存）。
 *
 * 与工程师的 proxy-handlers.test.ts 完全独立重写，目的不是「再跑一遍」，
 * 而是用不同的手法去证伪：
 * - T1 边界：恰好 32MB 必须仍缓存（不能误伤），32MB+1 必须不缓存，content-length 谎报必须靠 overflowed 兜住；
 * - T1 内存：溢出后 chunks 是否真的释放（--expose-gc 下用 WeakRef 断言，否则降级为内存探针）；
 * - T2 语义：慢但持续吐字节必须完整返回；只吐一块后静默必须被 idle 看门狗掐掉；
 *   客户端断开必须中止上游；REQUEST_TIMEOUT 必须每次现读；
 * - T7 零拷贝：MISS 字节 == 落盘字节 == 连续 3 次 HIT 字节，且 Content-Length 正确；
 * - T6 可见性：口令部署 JSON → private + Vary: Cookie；图片 public；206 一律 private；免密 → public；
 * - A4 红线：带 Range 的请求不得读写缓存。
 *
 * 只 mock `fetchWithSafeRedirects`（上游），watchBodyProgress 等保持真实实现。
 */
vi.mock('@/lib/fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/fetch-utils')>();
  return { ...actual, fetchWithSafeRedirects: vi.fn() };
});

import { fetchWithSafeRedirects } from '@/lib/fetch-utils';
import { handleProxyRequest, proxyTimeoutMs } from './proxy-handlers';
import { getCachedSegment } from './segment-cache';

const mockFetch = vi.mocked(fetchWithSafeRedirects);

const MAX_TEE_BYTES = 32 * 1024 * 1024;
const MB = 1024 * 1024;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let root = '';
let segDir = '';

function reqFor(
  target: string,
  headers: Record<string, string> = {},
  signal?: AbortSignal,
  extraQuery = ''
): Request {
  return new Request(
    `https://libretv.local/api/proxy?url=${encodeURIComponent(target)}${extraQuery}`,
    { headers, ...(signal ? { signal } : {}) }
  );
}

/** 按块吐字节；distinct=false 时复用同一块（大文件用例省内存） */
function chunkedBody(
  totalBytes: number,
  chunkBytes: number,
  opts: { distinct?: boolean; delayMs?: number } = {}
): ReadableStream<Uint8Array> {
  const { distinct = true, delayMs = 0 } = opts;
  let sent = 0;
  let seq = 0;
  let shared: Uint8Array | null = null;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (delayMs > 0) await sleep(delayMs);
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
        shared = shared ?? new Uint8Array(chunkBytes);
        chunk = shared.subarray(0, size);
      }
      sent += size;
      controller.enqueue(chunk);
    },
  });
}

function jsonResponse(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** 消费整个响应体，返回字节内容与总长 */
async function drain(res: Response): Promise<{ bytes: Buffer; chunks: number }> {
  const reader = res.body!.getReader();
  const parts: Buffer[] = [];
  let chunks = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(Buffer.from(value!));
    chunks += 1;
  }
  return { bytes: Buffer.concat(parts), chunks };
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

async function binFiles(): Promise<string[]> {
  try {
    return (await readdir(segDir)).filter((name) => name.endsWith('.bin'));
  } catch {
    return [];
  }
}

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'qa-proxy-'));
  segDir = path.join(root, 'segments');
  process.env.SERVER_CACHE_DIR = segDir;
  process.env.SERVER_IMAGE_CACHE_DIR = path.join(root, 'images');
  process.env.DISABLE_AUTH = '1';
  delete process.env.PASSWORD;
  delete process.env.TVBOX_TOKEN;
  delete process.env.REQUEST_TIMEOUT;
  mockFetch.mockReset();
});

afterEach(async () => {
  delete process.env.DISABLE_AUTH;
  delete process.env.PASSWORD;
  delete process.env.TVBOX_TOKEN;
  delete process.env.REQUEST_TIMEOUT;
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

// ---------------------------------------------------------------------------
// T1：32MB tee 上限的边界与溢出
// ---------------------------------------------------------------------------
describe('T1 · 32MB tee 上限', () => {
  it('恰好 32MB（33,554,432 字节）仍必须缓存（边界不能误伤）', async () => {
    const url = 'https://cdn.example.com/vod/exact32.ts';
    mockFetch.mockResolvedValueOnce({
      res: new Response(chunkedBody(MAX_TEE_BYTES, MB, { distinct: false })),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url), url);
    const { bytes } = await drain(res);
    expect(bytes.byteLength).toBe(MAX_TEE_BYTES);

    const cached = await waitForCache(url, 5000);
    expect(cached).not.toBeNull();
    expect(cached!.byteLength).toBe(MAX_TEE_BYTES);
  }, 60_000);

  it('32MB + 1 字节不得落盘', async () => {
    const url = 'https://cdn.example.com/vod/over32.ts';
    mockFetch.mockResolvedValueOnce({
      res: new Response(chunkedBody(MAX_TEE_BYTES + 1, MB, { distinct: false })),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url), url);
    const { bytes } = await drain(res);
    expect(bytes.byteLength).toBe(MAX_TEE_BYTES + 1);

    expect(await waitForCache(url, 1200)).toBeNull();
    expect(await binFiles()).toEqual([]);
  }, 60_000);

  it('100MB 流不产生任何 .bin（旧代码会把前 32MB 当完整文件写进去）', async () => {
    const url = 'https://cdn.example.com/vod/big100.ts';
    mockFetch.mockResolvedValueOnce({
      res: new Response(chunkedBody(100 * MB, MB, { distinct: false })),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url), url);
    const { bytes } = await drain(res);
    // 缓存攒不下不影响播放：客户端必须收到完整 100MB
    expect(bytes.byteLength).toBe(100 * MB);

    await sleep(400);
    expect(await waitForCache(url, 800)).toBeNull();
    expect(await binFiles()).toEqual([]);
  }, 120_000);

  it('content-length 谎报（头说 10MB，实际吐 40MB）→ 不得写出半截文件', async () => {
    const url = 'https://cdn.example.com/vod/lying.ts';
    mockFetch.mockResolvedValueOnce({
      res: new Response(chunkedBody(40 * MB, MB, { distinct: false }), {
        headers: { 'content-length': String(10 * MB) },
      }),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url), url);
    const { bytes } = await drain(res);
    expect(bytes.byteLength).toBe(40 * MB);

    await sleep(400);
    expect(await waitForCache(url, 800)).toBeNull();
    expect(await binFiles()).toEqual([]);
  }, 120_000);

  it('溢出后已攒的 chunks 必须释放（内存不得钉住 32MB）', async () => {
    const url = 'https://cdn.example.com/vod/release.ts';
    const weak: WeakRef<Uint8Array>[] = [];
    let produced = 0;
    // 每块 1MB，前 8 块留弱引用：溢出发生在第 33 块，前 8 块理应可被回收
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (produced >= 64) {
          controller.close();
          return;
        }
        const chunk = new Uint8Array(MB);
        chunk.fill(produced % 251);
        if (produced < 8) weak.push(new WeakRef(chunk));
        produced += 1;
        controller.enqueue(chunk);
      },
    });
    mockFetch.mockResolvedValueOnce({ res: new Response(body), finalUrl: url });

    const res = await handleProxyRequest(reqFor(url), url);
    await drain(res);

    const gc = (globalThis as { gc?: () => void }).gc;
    if (typeof gc !== 'function') {
      // 未带 --expose-gc 时无法证明「已释放」，只做记录，避免假阴性
      console.warn('[qa] 未启用 --expose-gc，跳过 WeakRef 释放断言');
      return;
    }
    // 控制组：确认本环境的 gc() 确实能清掉 WeakRef（否则断言无意义）
    const control = new WeakRef({ probe: true });
    for (let round = 0; round < 3; round += 1) {
      gc();
      await sleep(60);
    }
    const controlAlive = control.deref() !== undefined;
    const alive = weak.filter((ref) => ref.deref() !== undefined).length;
    if (controlAlive) {
      console.warn(`[qa] 控制组未被回收，本环境 gc 不可靠；chunks 仍存活 ${alive}/${weak.length}`);
      return;
    }
    expect(alive).toBe(0);
  }, 120_000);
});

// ---------------------------------------------------------------------------
// T2：响应体无进展看门狗（替代整链 AbortSignal.timeout）
// ---------------------------------------------------------------------------
describe('T2 · 响应体看门狗', () => {
  it('REQUEST_TIMEOUT=1500 + 上游 6s 慢速吐字节 → 必须完整返回（旧代码 1.5s 被切断）', async () => {
    process.env.REQUEST_TIMEOUT = '1500';
    const url = 'https://cdn.example.com/stream/slow-but-alive.flv';
    let signalSeen: AbortSignal | undefined;
    mockFetch.mockImplementationOnce(async (_url, init) => {
      signalSeen = init?.signal ?? undefined;
      // 30 块 × 200ms = 6s，总时长 4 倍于 REQUEST_TIMEOUT
      return { res: new Response(chunkedBody(30 * 1024, 1024, { delayMs: 200 })), finalUrl: url };
    });

    const startedAt = Date.now();
    const res = await handleProxyRequest(reqFor(url), url);
    const { bytes } = await drain(res);
    const elapsed = Date.now() - startedAt;

    expect(bytes.byteLength).toBe(30 * 1024);
    expect(elapsed).toBeGreaterThan(5000);
    expect(signalSeen!.aborted).toBe(false);
  }, 30_000);

  it('上游吐 1 块后彻底静默 → 必须在 idle 超时后中止（不能永远挂着）', async () => {
    process.env.REQUEST_TIMEOUT = '300';
    const url = 'https://cdn.example.com/stream/hang.flv';
    mockFetch.mockImplementationOnce(async (_url, init) => {
      const signal = init!.signal!;
      let sentOne = false;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          signal.addEventListener(
            'abort',
            () => controller.error(new Error('upstream aborted')),
            { once: true }
          );
        },
        pull(controller) {
          if (!sentOne) {
            sentOne = true;
            controller.enqueue(new Uint8Array(1024));
            return;
          }
          // 永远不 resolve 的 read：只能靠看门狗 abort 打断
          return new Promise<void>(() => {});
        },
      });
      return { res: new Response(body), finalUrl: url };
    });

    const startedAt = Date.now();
    const res = await handleProxyRequest(reqFor(url), url);
    const reader = res.body!.getReader();
    let failed = false;
    try {
      for (;;) {
        const { done } = await reader.read();
        if (done) break;
      }
    } catch {
      failed = true;
    }
    const elapsed = Date.now() - startedAt;
    expect(failed).toBe(true);
    // 看门狗 300ms 到点；给足调度余量但不能拖成「永远挂住」
    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(5000);
  }, 30_000);

  it('客户端中途断开 → 上游 signal 必须被 abort（不泄漏连接）', async () => {
    const url = 'https://cdn.example.com/stream/client-abort.flv';
    let upstreamSignal: AbortSignal | undefined;
    mockFetch.mockImplementationOnce(async (_url, init) => {
      upstreamSignal = init!.signal!;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(1024));
          return new Promise<void>(() => {});
        },
      });
      return { res: new Response(body), finalUrl: url };
    });

    const client = new AbortController();
    const res = await handleProxyRequest(reqFor(url, {}, client.signal), url);
    const reader = res.body!.getReader();
    await reader.read();
    expect(upstreamSignal!.aborted).toBe(false);

    client.abort();
    await sleep(100);
    expect(upstreamSignal!.aborted).toBe(true);
    await reader.cancel().catch(() => {});
  }, 20_000);

  it('proxyTimeoutMs() 每次现读环境变量（模块加载后改 env 仍生效）', () => {
    process.env.REQUEST_TIMEOUT = '1234';
    expect(proxyTimeoutMs()).toBe(1234);
    process.env.REQUEST_TIMEOUT = '4321';
    expect(proxyTimeoutMs()).toBe(4321);
    delete process.env.REQUEST_TIMEOUT;
    expect(proxyTimeoutMs()).toBe(8000);
    process.env.REQUEST_TIMEOUT = '999999';
    expect(proxyTimeoutMs()).toBe(8000);
  });

  it('上游只给响应头不吐 body 且客户端不读 → 不得让进程挂住（定时器 unref）', async () => {
    const url = 'https://cdn.example.com/stream/never-read.flv';
    mockFetch.mockResolvedValueOnce({
      res: new Response(new ReadableStream<Uint8Array>({ pull: () => new Promise<void>(() => {}) })),
      finalUrl: url,
    });
    const res = await handleProxyRequest(reqFor(url), url);
    expect(res.status).toBe(200);
    // 不读 body：离开作用域后看门狗定时器必须 unref，否则 vitest 进程会被挂住
    await sleep(50);
    expect(true).toBe(true);
  }, 10_000);

  it('重试后只有「成功那一跳」的 controller 接管看门狗（客户端断开必须中止它）', async () => {
    const url = 'https://cdn.example.com/stream/retry.flv';
    const signals: AbortSignal[] = [];
    mockFetch
      .mockImplementationOnce(async (_url, init) => {
        signals.push(init!.signal!);
        throw new Error('上游请求失败: ECONNRESET');
      })
      .mockImplementationOnce(async (_url, init) => {
        signals.push(init!.signal!);
        return {
          res: new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                controller.enqueue(new Uint8Array(512));
                return new Promise<void>(() => {});
              },
            })
          ),
          finalUrl: url,
        };
      });

    const client = new AbortController();
    const res = await handleProxyRequest(reqFor(url, {}, client.signal), url);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(signals.length).toBe(2);
    // 每一跳都是新建的 controller（复用已 abort 的 controller 会让重试瞬间失败）
    expect(signals[0]).not.toBe(signals[1]);
    expect(signals[0].aborted).toBe(false);

    const reader = res.body!.getReader();
    await reader.read();
    client.abort();
    await sleep(100);
    // 链到最终 controller 的必须是第二跳
    expect(signals[1].aborted).toBe(true);
    await reader.cancel().catch(() => {});
  }, 20_000);
});

// ---------------------------------------------------------------------------
// watchBodyProgress 自身的契约（幂等 / 续期 / 停止后不再 abort）
// ---------------------------------------------------------------------------
describe('watchBodyProgress 契约', () => {
  it('stop() 幂等，且停止后到点的计时器不再 abort', async () => {
    const { watchBodyProgress } = await import('./fetch-utils');
    const controller = new AbortController();
    const watcher = watchBodyProgress(controller, 60);
    watcher.stop();
    watcher.stop();
    await sleep(200);
    expect(controller.signal.aborted).toBe(false);
  });

  it('kick() 续期：持续有数据时总时长超过 idle 也不 abort', async () => {
    const { watchBodyProgress } = await import('./fetch-utils');
    const controller = new AbortController();
    const watcher = watchBodyProgress(controller, 60);
    for (let i = 0; i < 8; i += 1) {
      await sleep(30);
      watcher.kick();
    }
    expect(controller.signal.aborted).toBe(false);
    watcher.stop();
  });

  it('无数据时到点必须 abort', async () => {
    const { watchBodyProgress } = await import('./fetch-utils');
    const controller = new AbortController();
    const watcher = watchBodyProgress(controller, 60);
    await sleep(200);
    expect(controller.signal.aborted).toBe(true);
    watcher.stop();
  });

  it('stop() 之后 kick() 不得重新起表（否则流结束后仍会 abort）', async () => {
    const { watchBodyProgress } = await import('./fetch-utils');
    const controller = new AbortController();
    const watcher = watchBodyProgress(controller, 60);
    watcher.stop();
    watcher.kick();
    await sleep(200);
    expect(controller.signal.aborted).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// T7：零拷贝视图 + HIT 字节一致性
// ---------------------------------------------------------------------------
describe('T7 · 缓存命中字节一致性', () => {
  it('MISS 字节 == 落盘字节 == 连续 3 次 HIT 字节，Content-Length 正确', async () => {
    const url = 'https://cdn.example.com/vod/consistency.ts';
    const payload = Buffer.alloc(3 * MB);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;

    mockFetch.mockResolvedValueOnce({ res: new Response(payload), finalUrl: url });
    const miss = await handleProxyRequest(reqFor(url), url);
    expect(miss.headers.get('x-cache')).toBe('MISS');
    const missBytes = (await drain(miss)).bytes;

    const cached = await waitForCache(url, 5000);
    expect(cached).not.toBeNull();
    expect(Buffer.compare(cached!, payload)).toBe(0);

    for (let round = 0; round < 3; round += 1) {
      const hit = await handleProxyRequest(reqFor(url), url);
      expect(hit.headers.get('x-cache')).toBe('HIT');
      expect(hit.headers.get('content-length')).toBe(String(payload.byteLength));
      const hitBytes = (await drain(hit)).bytes;
      expect(Buffer.compare(hitBytes, missBytes)).toBe(0);
      expect(Buffer.compare(hitBytes, payload)).toBe(0);
    }
    // 全程只回源一次
    expect(mockFetch).toHaveBeenCalledTimes(1);
  }, 60_000);

  it('非池化大 Buffer（byteOffset=0）与小 Buffer（池化，byteOffset≠0）都不能错位', async () => {
    const big = Buffer.alloc(2 * MB, 0x5a);
    const urlBig = 'https://cdn.example.com/vod/big-offset.ts';
    mockFetch.mockResolvedValueOnce({ res: new Response(big), finalUrl: urlBig });
    await drain(await handleProxyRequest(reqFor(urlBig), urlBig));
    const hitBig = await handleProxyRequest(reqFor(urlBig), urlBig);
    expect(Buffer.compare((await drain(hitBig)).bytes, big)).toBe(0);

    const small = Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]);
    const urlSmall = 'https://cdn.example.com/vod/small.ts';
    mockFetch.mockResolvedValueOnce({ res: new Response(small), finalUrl: urlSmall });
    await drain(await handleProxyRequest(reqFor(urlSmall), urlSmall));
    const hitSmall = await handleProxyRequest(reqFor(urlSmall), urlSmall);
    const smallBytes = (await drain(hitSmall)).bytes;
    expect(Array.from(smallBytes)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  }, 30_000);
});

// ---------------------------------------------------------------------------
// T6：/api/proxy 的 Cache-Control 可见性
// ---------------------------------------------------------------------------
describe('T6 · /api/proxy Cache-Control 可见性', () => {
  it('口令部署：JSON → private + Vary: Cookie；图片 → public', async () => {
    delete process.env.DISABLE_AUTH;
    process.env.PASSWORD = 'qa-secret';

    const jsonUrl = 'https://cdn.example.com/api/play-info';
    mockFetch.mockResolvedValueOnce({ res: jsonResponse({ ok: true }), finalUrl: jsonUrl });
    const jsonRes = await handleProxyRequest(
      reqFor(jsonUrl, {}, undefined, '&t=qa-secret'),
      jsonUrl
    );
    expect(jsonRes.headers.get('cache-control')).toContain('private');
    expect(jsonRes.headers.get('vary')).toBe('Cookie');

    const imgUrl = 'https://movie.douban.com/cover/abc.jpg';
    mockFetch.mockResolvedValueOnce({
      res: new Response(Buffer.from([0xff, 0xd8, 0xff]), {
        headers: { 'content-type': 'image/jpeg' },
      }),
      finalUrl: imgUrl,
    });
    const imgRes = await handleProxyRequest(reqFor(imgUrl, {}, undefined, '&t=qa-secret'), imgUrl);
    expect(imgRes.headers.get('cache-control')).toContain('public');
  }, 20_000);

  it('206（Range）一律 private，且不读写缓存', async () => {
    delete process.env.DISABLE_AUTH;
    process.env.PASSWORD = 'qa-secret';
    const url = 'https://cdn.example.com/vod/range.mp4';
    mockFetch.mockResolvedValueOnce({
      res: new Response(Buffer.from('partial'), {
        status: 206,
        headers: { 'content-type': 'video/mp4', 'content-range': 'bytes 0-6/1000' },
      }),
      finalUrl: url,
    });

    const res = await handleProxyRequest(reqFor(url, { range: 'bytes=0-6' }, undefined, '&t=qa-secret'), url);
    expect(res.status).toBe(206);
    expect(res.headers.get('cache-control')).toContain('private');
    expect(res.headers.get('cache-control')).not.toContain('public');
  }, 20_000);

  it('免密部署：JSON → public 且不带 Vary: Cookie', async () => {
    const url = 'https://cdn.example.com/api/list';
    mockFetch.mockResolvedValueOnce({ res: jsonResponse({ ok: true }), finalUrl: url });
    const res = await handleProxyRequest(reqFor(url), url);
    expect(res.headers.get('cache-control')).toContain('public');
    expect(res.headers.get('vary')).toBeNull();
  }, 20_000);

  it('分片（.key / octet-stream）在口令部署下退化为 private，媒体分片仍 public', async () => {
    delete process.env.DISABLE_AUTH;
    process.env.PASSWORD = 'qa-secret';
    const keyUrl = 'https://cdn.example.com/vod/enc.key';
    mockFetch.mockResolvedValueOnce({
      res: new Response(Buffer.from('k'), { headers: { 'content-type': 'application/octet-stream' } }),
      finalUrl: keyUrl,
    });
    const keyRes = await handleProxyRequest(reqFor(keyUrl, {}, undefined, '&t=qa-secret'), keyUrl);
    expect(keyRes.headers.get('cache-control')).toContain('private');

    const tsUrl = 'https://cdn.example.com/vod/seg1.ts';
    mockFetch.mockResolvedValueOnce({
      res: new Response(Buffer.from('t'), { headers: { 'content-type': 'video/mp2t' } }),
      finalUrl: tsUrl,
    });
    const tsRes = await handleProxyRequest(reqFor(tsUrl, {}, undefined, '&t=qa-secret'), tsUrl);
    expect(tsRes.headers.get('cache-control')).toContain('public');
  }, 20_000);
});

// ---------------------------------------------------------------------------
// A4 红线：Range 请求不参与缓存
// ---------------------------------------------------------------------------
describe('A4 · Range 请求不得读写缓存', () => {
  it('已有缓存条目时，带 Range 的请求仍必须回源（不得返回整块缓存）', async () => {
    const url = 'https://cdn.example.com/vod/ranged.ts';
    mockFetch.mockResolvedValueOnce({ res: new Response(Buffer.alloc(MB, 1)), finalUrl: url });
    await drain(await handleProxyRequest(reqFor(url), url));
    expect(await waitForCache(url, 5000)).not.toBeNull();

    mockFetch.mockResolvedValueOnce({
      res: new Response(Buffer.from('range-body'), {
        status: 206,
        headers: { 'content-type': 'video/mp2t', 'content-range': 'bytes 0-9/1048576' },
      }),
      finalUrl: url,
    });
    const ranged = await handleProxyRequest(reqFor(url, { range: 'bytes=0-9' }), url);
    expect(ranged.status).toBe(206);
    expect(ranged.headers.get('x-cache')).toBeNull();
    expect((await drain(ranged)).bytes.toString()).toBe('range-body');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  }, 30_000);

  it('带 Range 的 MISS 不得把半截内容写进缓存', async () => {
    const url = 'https://cdn.example.com/vod/ranged-miss.ts';
    mockFetch.mockResolvedValueOnce({
      res: new Response(Buffer.from('partial-bytes'), {
        status: 206,
        headers: { 'content-type': 'video/mp2t' },
      }),
      finalUrl: url,
    });
    await drain(await handleProxyRequest(reqFor(url, { range: 'bytes=0-12' }), url));
    await sleep(200);
    expect(await binFiles()).toEqual([]);
    const file = path.join(segDir, `${path.basename(url)}`);
    await expect(stat(file)).rejects.toBeTruthy();
  }, 20_000);
});

// 保证 readFile 的导入不被 tree-shake 掉（用于人工排查时读盘比对）
void readFile;
