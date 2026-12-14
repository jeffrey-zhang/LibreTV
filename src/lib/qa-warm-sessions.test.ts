import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * QA 独立对抗性验证 · 预取会话上限（软顶 4 + 硬顶 8）。
 *
 * 历史：最初只有「跳过活跃会话」的软规则，上游一旦钉住（所有会话 running>0）就会无界增长
 * （实测基线+14，每个会话 6 路并发）。产品侧随后补了 `MAX_SESSIONS_HARD = 8` 的硬顶。
 *
 * 本文件的判据不是「照抄修复后的数字」，而是**能证伪的构造**：
 * - 硬顶：20 个会话全是 running>0，给每个会话不同的分片数（`total` 可区分），
 *   断言「只剩最新 8 个且这 8 个都还在下载」——若硬顶只淘汰闲置会话，这里会留下 20 个；
 * - 软顶：3 个活跃 + 1 个闲置，第 5 个进来必须淘汰**闲置那个**、保留 3 个活跃的；
 * - 存量收敛：被硬顶淘汰的会话若卡在 6 路在途 fetch 上，`headerTimeoutMs` 到点后
 *   必须不再发起新请求（否则「增长有界」只是注释里的空话）。
 *
 * 会话表是模块级 Map（有意为之），所以每个用例都用 `vi.resetModules()` + 动态 import
 * 拿一份全新模块，baseline 恒为 0；mock 用 `vi.hoisted` 保持同一实例，resetModules 后仍可控制。
 */
const hoisted = vi.hoisted(() => ({ fetchMock: vi.fn() }));

vi.mock('./fetch-utils', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fetch-utils')>();
  return { ...actual, fetchWithSafeRedirects: hoisted.fetchMock };
});

const mockFetch = hoisted.fetchMock;
const MAX_SESSIONS = 4;
const MAX_SESSIONS_HARD = MAX_SESSIONS * 2;

type Warmer = typeof import('./segment-warmer');

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** 永不返回、但不会挂住进程的上游（unref 定时器） */
function hang(): Promise<never> {
  return new Promise<never>(() => {
    const timer = setTimeout(() => {}, 120_000);
    (timer as unknown as { unref?: () => void }).unref?.();
  });
}

/** 第 i 个播放列表：分片数 = total，用来在 getWarmStats().detail 里区分会话 */
function playlistOf(i: number, len: number): string[] {
  return Array.from({ length: len }, (_, k) => `https://cdn.example.com/v${i}/seg${k}.ts`);
}

let nowMs = 1_700_000_000_000;
let root = '';

/** 拿一份全新的 segment-warmer（模块级会话表归零） */
async function freshWarmer(): Promise<Warmer> {
  vi.resetModules();
  return (await import('./segment-warmer')) as Warmer;
}

beforeEach(async () => {
  nowMs = 1_700_000_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
  root = await mkdtemp(path.join(tmpdir(), 'qa-warm-'));
  process.env.SERVER_CACHE_DIR = path.join(root, 'segments');
  process.env.SERVER_IMAGE_CACHE_DIR = path.join(root, 'images');
  delete process.env.SERVER_PREFETCH_TIMEOUT_MS;
  mockFetch.mockReset();
  mockFetch.mockImplementation(() => hang());
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.SERVER_CACHE_DIR;
  delete process.env.SERVER_IMAGE_CACHE_DIR;
  delete process.env.SERVER_PREFETCH_TIMEOUT_MS;
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('预取会话上限 · 硬顶（保护资源）', () => {
  it('连切 20 次（全部活跃）后停在硬顶 8，且被淘汰的是 running>0 的活跃会话', async () => {
    const warmer = await freshWarmer();
    expect(warmer.getWarmStats().sessions).toBe(0);

    // 20 个会话，分片数 20..39（total 可区分），上游全部钉住 → 全都 running>0
    for (let i = 0; i < 20; i += 1) {
      nowMs += 100; // lastActive 严格递增，淘汰顺序可判定
      warmer.startServerWarm(playlistOf(i, 20 + i));
      await sleep(12);
    }

    const stats = warmer.getWarmStats();
    expect(stats.sessions).toBeLessThanOrEqual(MAX_SESSIONS_HARD);
    expect(stats.sessions).toBe(MAX_SESSIONS_HARD);

    const totals = stats.detail.map((s) => s.total).sort((a, b) => a - b);
    // 只留最新 8 个（total 32..39）→ 淘汰按 lastActive 无条件进行
    expect(totals).toEqual([32, 33, 34, 35, 36, 37, 38, 39]);
    // 这 8 个全都还在下载 → 硬顶确实踢掉了 running>0 的会话（软规则永远不会踢它们）
    expect(stats.detail.every((s) => s.running > 0)).toBe(true);
    // 20 次切台后的并发量级：8 会话 × 6 路 = 48（修复前是 20 × 6 = 120 且继续增长）
    const concurrency = stats.detail.reduce((sum, s) => sum + s.running, 0);
    expect(concurrency).toBeLessThanOrEqual(MAX_SESSIONS_HARD * 6);
  }, 40_000);
});

describe('预取会话上限 · 软顶（保护体验）', () => {
  it('3 个活跃 + 1 个闲置：开第 5 个会话时淘汰闲置的，3 个活跃的必须保留', async () => {
    const warmer = await freshWarmer();
    // v0/v1/v2 → 永远挂着（活跃）；v3 → 立刻 404（跑完窗口后闲置）
    mockFetch.mockImplementation((input: unknown) => {
      const url = String(input);
      if (url.includes('/v3/')) {
        return Promise.resolve({ res: new Response(null, { status: 404 }), finalUrl: url });
      }
      return hang();
    });

    for (let i = 0; i < 3; i += 1) {
      nowMs += 100;
      warmer.startServerWarm(playlistOf(i, 20 + i));
      await sleep(12);
    }
    warmer.startServerWarm(playlistOf(3, 150)); // 闲置的那个（total=150）
    await sleep(500); // 让它把预取窗口跑完 → running 归零

    let stats = warmer.getWarmStats();
    expect(stats.sessions).toBe(4);
    expect(stats.detail.filter((s) => s.running > 0).length).toBe(3);
    expect(stats.detail.filter((s) => s.running === 0).length).toBe(1);

    // 闲置超过 60s 保护窗口：此时它是唯一可淘汰的
    nowMs += 61_000;
    nowMs += 100;
    warmer.startServerWarm(playlistOf(4, 20)); // 第 5 个（活跃）
    await sleep(50);

    stats = warmer.getWarmStats();
    const totals = stats.detail.map((s) => s.total).sort((a, b) => a - b);
    expect(stats.sessions).toBe(MAX_SESSIONS);
    // 闲置的 150 被淘汰；3 个活跃的（20/21/22）保留，新会话 total 也是 20
    expect(totals).not.toContain(150);
    expect(totals.filter((t) => t === 20).length).toBeGreaterThanOrEqual(1);
    expect(totals).toContain(21);
    expect(totals).toContain(22);
  }, 40_000);
});

describe('预取会话上限 · 存量收敛', () => {
  it('被硬顶淘汰的会话，其 6 路在途请求在 headerTimeoutMs 到点后不再发起新请求', async () => {
    // 把单分片的头超时压到最小值 3s，避免用例等 15s
    process.env.SERVER_PREFETCH_TIMEOUT_MS = '3000';
    const warmer = await freshWarmer();

    const requested: string[] = [];
    mockFetch.mockImplementation(
      (input: unknown, _init?: unknown, options?: { headerTimeoutMs?: number }) => {
        const url = String(input);
        requested.push(url);
        const timeoutMs = options?.headerTimeoutMs ?? 15_000;
        // 模拟真实 fetch：响应头超时到点即 reject（signal 由 fetchWithSafeRedirects 内部负责）
        return new Promise<never>((_resolve, reject) => {
          setTimeout(() => reject(new Error('headers timeout')), timeoutMs);
        });
      }
    );

    // 9 个会话 → 硬顶淘汰 1 个（v0，150 片，够长以便观察它是否还在继续要新分片）
    for (let i = 0; i < 9; i += 1) {
      nowMs += 100;
      warmer.startServerWarm(playlistOf(i, 150));
      await sleep(15);
    }
    expect(warmer.getWarmStats().sessions).toBe(MAX_SESSIONS_HARD);

    const beforeTimeout = requested.filter((u) => u.includes('/v0/')).length;
    expect(beforeTimeout).toBeGreaterThan(0);
    expect(beforeTimeout).toBeLessThanOrEqual(6); // 最多 6 路并发

    // 等过头超时 + 一轮 worker 循环
    await sleep(3600);

    const afterTimeout = requested.filter((u) => u.includes('/v0/')).length;
    // 被淘汰的会话：6 个 worker 各收到一次超时后立刻看到 stopped=true 并退出，
    // 不得继续索取 seg6、seg7…
    expect(afterTimeout).toBe(beforeTimeout);
    // 存活会话仍在正常预取（对照组，证明上面的「不增长」不是整体卡死）
    expect(requested.some((u) => u.includes('/v8/'))).toBe(true);
  }, 40_000);
});
