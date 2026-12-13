import { afterEach, describe, expect, it, vi } from 'vitest';
import { joinSegmentFetch } from './segment-cache';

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
