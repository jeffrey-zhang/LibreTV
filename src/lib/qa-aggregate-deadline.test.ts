import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SourceConfig } from './types';

/**
 * ⚠️ 必须先加载 ./aggregate（顺带加载 ssrf.ts，它在模块加载时把 globalThis.fetch
 * 换成「受保护作用域内改用 undici 自己的 fetch」的包装器）。
 * 如果先 stubGlobal('fetch') 再首次 import，包装器会把 stub 当成 originalFetch 捕获，
 * 受保护作用域里改走真实 undici → stub 永远不被调用（表现为「上游 0 次请求」）。
 * 先 import 让它装好，再用 stubGlobal 覆盖，后续 vi.resetModules() 因幂等标记不会重装。
 */
import './aggregate';

/**
 * QA 独立对抗性验证 · T5（软死线）· 真实 aggregateList。
 *
 * 不用 mock，靠 stubGlobal('fetch') 控制上游时序，验证两件容易漏的事：
 * 1. 软死线到点必须**真的 abort 上游**，且 abort 引发的 rejection 不得变成
 *    unhandledRejection（后台 pipeline 没人 await，这是最典型的翻车点）；
 * 2. 软死线到点但条目不足时必须继续等全部完成，且**不得**标记 partial。
 */

afterEach(() => {
  delete process.env.AGGREGATE_SOFT_DEADLINE_MS;
  vi.unstubAllGlobals();
  vi.resetModules();
});

function jsonOf(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

describe('T5 · 软死线 abort 不留下 unhandledRejection', () => {
  it('abort 传到上游、pipeline 的 rejection 被 allSettled 接住', async () => {
    process.env.AGGREGATE_SOFT_DEADLINE_MS = '600';
    vi.resetModules();

    let slowAborted = false;
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('slow')) {
          // 真实 fetch 的行为：signal abort 后立刻 reject
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              slowAborted = true;
              reject(new DOMException('This operation was aborted', 'AbortError'));
            });
          });
        }
        if (url.includes('ac=list')) {
          return Promise.resolve(
            json({
              code: 1,
              class: ['动作片', '喜剧片', '爱情片', '科幻片', '恐怖片', '剧情片'].map((name, i) => ({
                type_id: i + 1,
                type_name: name,
              })),
            })
          );
        }
        const host = /\/\/([^./]+)\./.exec(url)?.[1] ?? 'x';
        const t = /[?&]t=(\d+)/.exec(url)?.[1] ?? '0';
        return Promise.resolve(
          json({
            code: 1,
            pagecount: 3,
            list: [
              { vod_id: `${t}1`, vod_name: `${host}-${t}甲`, vod_time: '2026-03-09 16:07:09' },
              { vod_id: `${t}2`, vod_name: `${host}-${t}乙`, vod_time: '2026-03-01 10:00:00' },
            ],
          })
        );
      })
    );

    const fresh = await import('./aggregate');
    const sources: SourceConfig[] = [
      { key: 'f1', name: 'f1', url: 'https://fast1.example.com/api.php/provide/vod' },
      { key: 'f2', name: 'f2', url: 'https://fast2.example.com/api.php/provide/vod' },
      { key: 's1', name: 's1', url: 'https://slow.example.com/api.php/provide/vod' },
    ];

    try {
      const startedAt = Date.now();
      const result = await fresh.aggregateList(sources, { categoryId: 'movie', page: 1 });
      const elapsed = Date.now() - startedAt;
      // 关键：必须在软死线附近返回，而不是等慢源 9s 超时
      expect(elapsed).toBeLessThan(4000);
      expect(result.partial).toBe(true);
      expect(result.items.length).toBeGreaterThanOrEqual(12);

      // 等 abort 引发的 rejection 落地
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(slowAborted).toBe(true);
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 20_000);

  it('软死线到点但条目不足 → 继续等全部完成，且不标 partial', async () => {
    process.env.AGGREGATE_SOFT_DEADLINE_MS = '80';
    vi.resetModules();

    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('ac=list')) {
          return json({ code: 1, class: [{ type_id: 1, type_name: '动作片' }] });
        }
        // 只有一个源、每条只有 1 条 → 远少于 MIN_EARLY_ITEMS(12)
        await new Promise((resolve) => setTimeout(resolve, 200));
        return json({
          code: 1,
          pagecount: 1,
          list: [{ vod_id: '1', vod_name: '唯一一条', vod_time: '2026-03-09 16:07:09' }],
        });
      })
    );

    const fresh = await import('./aggregate');
    const sources: SourceConfig[] = [
      { key: 'only', name: 'only', url: 'https://only.example.com/api.php/provide/vod' },
    ];
    const result = await fresh.aggregateList(sources, { categoryId: 'movie', page: 1 });
    expect(result.partial).toBeUndefined();
    expect(result.items.length).toBe(1);
  }, 20_000);
});
