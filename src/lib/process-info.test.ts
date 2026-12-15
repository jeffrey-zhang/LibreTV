import { afterEach, describe, expect, it, vi } from 'vitest';
import { getProcessStartedAt, getProcessUptimeSeconds } from './process-info';

/**
 * `process-info` 单测。
 *
 * 这两个值给 `/api/status` 的 `startedAt` / `uptimeSeconds` 用，是运维判断
 * 「服务是不是刚被重启过」的唯一依据，所以这里锁三件事：
 *
 * 1. **幂等**：反复调用拿到同一个 `startedAt`（否则监控脚本每次都看到「刚重启」）；
 * 2. **跨 bundle 共享**：值挂在 `globalThis` 的 `Symbol.for` 槽位上，
 *    重新 import 模块（等价于 Next 为另一个路由单独打的 bundle）不会换一个值；
 * 3. **脏值自愈**：槽位里被塞了 NaN / 0 / 非数字时重新初始化，不把非法值传出去。
 *
 * 注意：`startedAt` 是**首次调用**的时刻，不是进程启动时刻——模块是路由按需加载的，
 * 首次访问 `/api/status` 之前没有代码写过这个槽位。详见报告里的「已知问题」。
 */

/** 与实现保持一致的全局槽位键（`Symbol.for` 是跨 bundle 唯一的共享面） */
const STARTED_AT_KEY = Symbol.for('libretv.process.started-at');

/** 直接读写 `globalThis` 上的槽位，用于构造脏值 */
const slot = globalThis as unknown as Record<symbol, unknown>;

const originalValue = slot[STARTED_AT_KEY];

afterEach(() => {
  // 槽位是进程级共享状态，用完必须还原，避免污染同进程内的其他用例
  if (originalValue === undefined) delete slot[STARTED_AT_KEY];
  else slot[STARTED_AT_KEY] = originalValue;
  vi.resetModules();
});

describe('getProcessStartedAt', () => {
  it('返回可解析的 ISO 8601 字符串', () => {
    const value = getProcessStartedAt();
    expect(typeof value).toBe('string');
    expect(Number.isNaN(Date.parse(value))).toBe(false);
    // toISOString() 的形状：2026-12-15T02:11:07.482Z
    expect(value).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('幂等：连续调用返回同一个值', () => {
    delete slot[STARTED_AT_KEY];
    const first = getProcessStartedAt();
    const second = getProcessStartedAt();
    expect(second).toBe(first);
  });

  it('跨 bundle 一致：重新 import 模块后仍是同一个启动时刻', async () => {
    delete slot[STARTED_AT_KEY];
    const first = getProcessStartedAt();

    // resetModules + 动态 import 等价于「另一个路由 bundle 重新加载了这个模块」
    vi.resetModules();
    const fresh = await import('./process-info');
    expect(fresh.getProcessStartedAt()).toBe(first);
  });

  it('槽位里是 NaN 时重新初始化（不把非法值传出去）', () => {
    slot[STARTED_AT_KEY] = Number.NaN;
    const value = getProcessStartedAt();
    expect(value).not.toBe('Invalid Date');
    expect(Number.isNaN(Date.parse(value))).toBe(false);
  });

  it.each([
    ['0（被当成未初始化）', 0],
    ['负数', -1],
    ['字符串', 'not-a-number'],
    ['null', null],
  ])('槽位里是 %s 时重新初始化', (_label, bad) => {
    slot[STARTED_AT_KEY] = bad;
    const value = getProcessStartedAt();
    expect(Number.isNaN(Date.parse(value))).toBe(false);
    expect(typeof slot[STARTED_AT_KEY]).toBe('number');
  });
});

describe('getProcessUptimeSeconds', () => {
  it('是非负整数', () => {
    const uptime = getProcessUptimeSeconds();
    expect(Number.isInteger(uptime)).toBe(true);
    expect(uptime).toBeGreaterThanOrEqual(0);
  });

  it('随时间递增，且 startedAt 不变', () => {
    delete slot[STARTED_AT_KEY];
    const startedAt = getProcessStartedAt();
    // 把槽位往回拨 5 秒，等价于「进程 5 秒前启动」，避免真的 sleep
    slot[STARTED_AT_KEY] = Date.now() - 5000;
    const before = getProcessUptimeSeconds();
    expect(before).toBeGreaterThanOrEqual(5);
    expect(getProcessStartedAt()).not.toBe(startedAt);

    // 再往回拨 3 秒（向前走），uptime 必须变大
    slot[STARTED_AT_KEY] = Date.now() - 8000;
    expect(getProcessUptimeSeconds()).toBeGreaterThan(before);
  });

  it('系统时钟被回拨时不返回负数', () => {
    // 启动时刻被设成「未来」→ Date.now() - startedAt 为负
    slot[STARTED_AT_KEY] = Date.now() + 60_000;
    expect(getProcessUptimeSeconds()).toBe(0);
  });
});
