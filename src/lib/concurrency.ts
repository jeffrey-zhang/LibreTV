/**
 * 并发控制：定长并发池。
 *
 * 这个能力此前在三个地方各写了一遍（`source-rank.ts` 的 runPool、
 * `warm-discover.ts` 的 runWithConcurrency、`/api/quality` 的 runWithConcurrency），
 * 细节还不一致：一个不兜异常、两个兜；一个用 Math.min 建 lane、一个用 Math.max(1, ...)。
 * 边界行为不一致会让「某个源失败是否中断整批」变成靠运气的事，统一到这里。
 *
 * 与 `host-gate`（按主机限流）互补：本模块限「同时跑多少个任务」，
 * host-gate 限「对同一主机同时发多少请求」，两者可以叠加使用。
 */

/**
 * 按 `limit` 并发执行 `worker`，直到 `items` 全部处理完。
 *
 * - 顺序：按 items 的索引递增领取任务，先完成的 lane 会接着领下一个（不是分批 barrier）
 * - 异常：默认吞掉单条异常并继续（`onError` 可观测）；设 `stopOnError` 则首次失败即停止领取新任务
 * - 空数组：直接返回，不建 lane
 */
export async function runPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
  options: {
    onError?: (err: unknown, item: T, index: number) => void;
    stopOnError?: boolean;
  } = {}
): Promise<void> {
  if (items.length === 0) return;
  const { onError, stopOnError = false } = options;
  const lanes = Math.max(1, Math.min(Math.floor(limit) || 1, items.length));
  let cursor = 0;
  let aborted = false;

  const lane = async (): Promise<void> => {
    for (;;) {
      if (aborted) return;
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      try {
        await worker(items[index], index);
      } catch (err) {
        onError?.(err, items[index], index);
        if (stopOnError) {
          aborted = true;
          return;
        }
      }
    }
  };

  await Promise.all(Array.from({ length: lanes }, lane));
}

/**
 * 与 runPool 相同，但收集每个任务的返回值（按输入顺序）。
 * 失败的位置为 undefined，配合 `onError` 使用。
 */
export async function mapPool<T, R>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<R>,
  options: { onError?: (err: unknown, item: T, index: number) => void } = {}
): Promise<Array<R | undefined>> {
  const out: Array<R | undefined> = new Array(items.length).fill(undefined);
  await runPool(items, limit, async (item, index) => {
    out[index] = await worker(item, index);
  }, options);
  return out;
}
