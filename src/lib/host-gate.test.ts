import { describe, expect, it, vi } from 'vitest';
import { acquireHostSlot, hostOf, withHostLimit } from './host-gate';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('hostOf', () => {
  it('取 host（含端口），非法输入原样返回', () => {
    expect(hostOf('https://a.example.com:8443/x?y=1')).toBe('a.example.com:8443');
    expect(hostOf('not-a-url')).toBe('not-a-url');
  });
});

describe('acquireHostSlot', () => {
  it('同一 host 最多 3 个在途名额，超出排队', async () => {
    const r1 = await acquireHostSlot('t-cap');
    const r2 = await acquireHostSlot('t-cap');
    const r3 = await acquireHostSlot('t-cap');
    let fourthTaken = false;
    const p4 = acquireHostSlot('t-cap').then((release) => {
      fourthTaken = true;
      return release;
    });
    await tick();
    expect(fourthTaken).toBe(false);
    r1();
    const r4 = await p4;
    expect(fourthTaken).toBe(true);
    r2();
    r3();
    r4();
  });

  it('不同 host 互不影响', async () => {
    const r1 = await acquireHostSlot('t-a');
    const r2 = await acquireHostSlot('t-b');
    const r3 = await acquireHostSlot('t-c');
    r1();
    r2();
    r3();
  });

  it('名额全部释放后可立即重新获取', async () => {
    const r1 = await acquireHostSlot('t-reuse');
    r1();
    const start = Date.now();
    const r2 = await acquireHostSlot('t-reuse');
    expect(Date.now() - start).toBeLessThan(50);
    r2();
  });
});

describe('withHostLimit', () => {
  it('同一 host 的并发峰值不超过 3', async () => {
    let active = 0;
    let peak = 0;
    const task = () =>
      withHostLimit('t-peak', async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
      });
    await Promise.all(Array.from({ length: 8 }, task));
    expect(peak).toBe(3);
  });

  it('不同 host 之间不互相等待', async () => {
    const start = Date.now();
    await Promise.all([
      withHostLimit('t-x', () => new Promise<void>((r) => setTimeout(r, 30))),
      withHostLimit('t-y', () => new Promise<void>((r) => setTimeout(r, 30))),
      withHostLimit('t-z', () => new Promise<void>((r) => setTimeout(r, 30))),
    ]);
    expect(Date.now() - start).toBeLessThan(90);
  });

  /**
   * C6 回归：Next 有 app/route 层与 instrumentation 层两个编译层，同一源文件会被编译成
   * 两份模块实例（生产产物里能看到 host-gate 的模块 id 46342 与 9887）。闸门表若不挂
   * globalThis，「同一 host 最多 3 个在途」实际会变成 3+3=6 —— 预热轮与用户请求同时
   * 打同一个弱源时正好翻倍，README 里「避免把弱源打挂」的设计意图被削掉一半。
   *
   * 用 vi.resetModules() 造出两份真实的模块实例来模拟这两个编译层。
   */
  it('跨模块实例共享闸门（模拟两个编译层）：并发峰值仍为 3', async () => {
    vi.resetModules();
    const layerA = await import('./host-gate');
    vi.resetModules();
    const layerB = await import('./host-gate');
    // 确认拿到的是两份互不相通的模块实例（否则这条用例什么都证明不了）
    expect(layerA.withHostLimit).not.toBe(layerB.withHostLimit);

    let active = 0;
    let peak = 0;
    const task = (layer: typeof layerA) =>
      layer.withHostLimit('t-cross-layer', async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
      });
    // 两层各发 4 个：若各持一份闸门，峰值会是 6
    await Promise.all([
      ...Array.from({ length: 4 }, () => task(layerA)),
      ...Array.from({ length: 4 }, () => task(layerB)),
    ]);
    expect(peak).toBe(3);
  });
});
