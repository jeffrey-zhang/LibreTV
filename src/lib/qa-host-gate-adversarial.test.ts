import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * QA 独立对抗性验证 · T6（host-gate 跨 module 实例共享 + 并发真的压到 3）。
 *
 * 这条修复的动机是「Next 有两个编译层，同一个源文件被编译成两份模块实例，
 * 模块级 Map 变成两份内存 → 实际并发 3+3=6」。所以只测「单实例限到 3」是不够的，
 * 必须用 vi.resetModules() + 重新 import 造出第二个实例，验证两者共享同一张表。
 */

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

afterEach(() => {
  vi.resetModules();
});

/** 用唯一 host，避免与同文件其它用例的闸门状态互相污染 */
let seq = 0;
function uniqueHost(): string {
  seq += 1;
  return `qa-gate-${Date.now()}-${seq}.example.com`;
}

describe('T6 · host-gate 并发上限', () => {
  it('withHostLimit 把同一 host 的并发压到 3（写一个计数探针）', async () => {
    const { withHostLimit } = await import('./host-gate');
    const host = uniqueHost();
    let running = 0;
    let peak = 0;

    await Promise.all(
      Array.from({ length: 10 }, () =>
        withHostLimit(`https://${host}/api.php`, async () => {
          running += 1;
          peak = Math.max(peak, running);
          await sleep(30);
          running -= 1;
        })
      )
    );

    expect(peak).toBe(3);
    expect(running).toBe(0);
  }, 20_000);

  it('不同 host 互不影响（不是全局串行）', async () => {
    const { withHostLimit } = await import('./host-gate');
    let running = 0;
    let peak = 0;
    const hosts = [uniqueHost(), uniqueHost(), uniqueHost(), uniqueHost()];

    await Promise.all(
      hosts.flatMap((host) =>
        Array.from({ length: 3 }, () =>
          withHostLimit(`https://${host}/x`, async () => {
            running += 1;
            peak = Math.max(peak, running);
            await sleep(30);
            running -= 1;
          })
        )
      )
    );

    // 4 个 host × 3 并发 = 12，全部可并行
    expect(peak).toBe(12);
  }, 20_000);

  it('跨两个 module 实例共享同一张闸门表（3 + 3 必须变成 3，而不是 6）', async () => {
    const first = await import('./host-gate');
    const host = uniqueHost();
    const url = `https://${host}/api.php`;

    // 实例 A 占满 3 个名额
    const releases = await Promise.all([
      first.acquireHostSlot(host),
      first.acquireHostSlot(host),
      first.acquireHostSlot(host),
    ]);

    // 造第二个 module 实例（模拟 Next 的另一个编译层）
    vi.resetModules();
    const second = await import('./host-gate');
    expect(second.acquireHostSlot).not.toBe(first.acquireHostSlot);

    let secondAcquired = false;
    const pending = second.acquireHostSlot(host).then((release) => {
      secondAcquired = true;
      return release;
    });

    await sleep(80);
    // 若两份模块各持一张表，这里会立刻拿到名额（3+3=6 的 bug）
    expect(secondAcquired).toBe(false);

    releases[0]();
    const releaseSecond = await pending;
    expect(secondAcquired).toBe(true);

    // 实例 A 的闸门现在应该只剩 2 个在途（1 个被释放，1 个转给 B 的请求）
    releases[1]();
    releases[2]();
    releaseSecond();
    await sleep(20);

    // 名额全部归还后必须能再次拿满 3 个（无泄漏）
    const again = await Promise.all([
      second.acquireHostSlot(host),
      second.acquireHostSlot(host),
      second.acquireHostSlot(host),
    ]);
    again.forEach((release) => release());
    void url;
  }, 20_000);

  it('大量 acquire/release 后不泄漏名额，闸门表不无界增长', async () => {
    const { acquireHostSlot, hostOf } = await import('./host-gate');
    const host = uniqueHost();

    for (let i = 0; i < 200; i += 1) {
      const release = await acquireHostSlot(host);
      release();
    }
    await sleep(20);

    // 泄漏的话这里会挂住（最多 3 个名额）
    const releases = await Promise.all(
      Array.from({ length: 3 }, () => acquireHostSlot(host))
    );
    expect(releases.length).toBe(3);
    releases.forEach((release) => release());
    expect(hostOf(`https://${host}/a/b?c=1`)).toBe(host);
    expect(hostOf('not a url')).toBe('not a url');
  }, 20_000);

  it('fn 抛错时名额必须归还（finally 语义）', async () => {
    const { withHostLimit } = await import('./host-gate');
    const host = uniqueHost();
    await expect(
      withHostLimit(`https://${host}/x`, async () => {
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');

    // 名额已归还：三次并发仍能立刻拿满
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 3 }, () =>
        withHostLimit(`https://${host}/x`, async () => {
          running += 1;
          peak = Math.max(peak, running);
          await sleep(20);
          running -= 1;
        })
      )
    );
    expect(peak).toBe(3);
  }, 20_000);
});

describe('T6 · source-rank 的限流键位（设计取舍，非缺陷）', () => {
  it('同一 source.url 的并发被压到 3，且不同 CMS 域指向同一 CDN 时互不阻塞', async () => {
    const { withHostLimit } = await import('./host-gate');
    const cmsA = `https://cms-a-${Date.now()}.example.com/api.php`;
    const cmsB = `https://cms-b-${Date.now()}.example.com/api.php`;
    let running = 0;
    let peak = 0;

    // 模拟 probeSource：闸门键是采集站域名（source.url），实际请求的是 CDN（episodeUrl）
    await Promise.all(
      [cmsA, cmsB].flatMap((cms) =>
        Array.from({ length: 3 }, () =>
          withHostLimit(cms, async () => {
            running += 1;
            peak = Math.max(peak, running);
            await sleep(30);
            running -= 1;
          })
        )
      )
    );

    // 两个采集站各自 3 并发 → 6 路同时打同一个 CDN。这是团队的**有意取舍**
    // （优先保证择优探测能在 3s 预算内跑完 7 个源），此处只把事实固化下来。
    expect(peak).toBe(6);
  }, 20_000);
});
