/**
 * 进程级运行信息：启动时刻与运行时长。
 *
 * 用途：`/api/status` 暴露 `startedAt` / `uptimeSeconds`，让部署者一眼看出
 * 「服务是不是刚刚被 launchd 重新拉起过」——这是排查静默重启（KeepAlive 生效、
 * 进程被回收、机器睡眠唤醒后重连）最直接的证据。
 *
 * ## 为什么挂在 `globalThis` 上，而不是模块级常量
 *
 * Next 的 server 构建按**路由**分入口打包，同一个模块会被复制进多个入口的模块表
 * （`/api/status`、`/api/proxy`、`/api/tvbox/cms` 各一份）。模块级 `const STARTED_AT =
 * Date.now()` 因此会得到**多个互不相同**的「启动时刻」，其值取决于该路由首次被加载
 * 的时刻——`/api/proxy` 可能比 `/api/status` 早半小时被访问，于是同一个进程会报出
 * 两个不同的 uptime，毫无参考价值。
 *
 * `globalThis` 是同一进程内所有 bundle 唯一共享的面，用 `Symbol.for` 取同一个键即可。
 * 首次写入后**不再覆盖**：后续 bundle 加载时读到的是先到者写下的值。
 * 这套写法在本仓库已是既有约定，见 `aggregate-cache` / `segment-cache` / `host-gate`。
 */

/** 进程启动时刻（毫秒时间戳）的全局键；`Symbol.for` 保证跨 bundle 命中同一槽位 */
const STARTED_AT_KEY = Symbol.for('libretv.process.started-at');

/** `globalThis` 上可能已被别的 bundle 写入的启动时刻 */
interface ProcessGlobals {
  [STARTED_AT_KEY]?: number;
}

/**
 * 读取（必要时初始化）进程启动时刻。
 *
 * 幂等：第一次调用写入当前时刻，之后任何 bundle 的调用都返回同一个值。
 * 不做「取较小值」之类的合并——先写入者就是真相，合并反而会把两个不同时刻
 * 揉成一个谁也不对应的中间值。
 *
 * @returns 进程启动时刻的毫秒时间戳
 */
function startedAtMs(): number {
  const root = globalThis as unknown as ProcessGlobals;
  const existing = root[STARTED_AT_KEY];
  // 只接受有限正数：万一有别的代码往这个键塞了非法值，重新初始化而不是把 NaN 传出去
  if (typeof existing === 'number' && Number.isFinite(existing) && existing > 0) {
    return existing;
  }
  const now = Date.now();
  root[STARTED_AT_KEY] = now;
  return now;
}

/**
 * 进程启动时刻的 ISO 8601 字符串。
 *
 * 每次调用现算字符串（不缓存），这样即使时间格式被运行时改变也不会不一致；
 * 毫秒值本身来自共享槽位，是稳定的。
 *
 * @returns 例如 `2026-12-15T02:11:07.482Z`
 */
export function getProcessStartedAt(): string {
  return new Date(startedAtMs()).toISOString();
}

/**
 * 进程已运行秒数（向下取整）。
 *
 * 用 `Math.max(0, ...)` 兜住「系统时钟被回拨」的情况：`Date.now()` 倒退时
 * 不能让 uptime 变成负数，调用方（监控脚本）会因此误判。
 *
 * @returns 非负整数秒
 */
export function getProcessUptimeSeconds(): number {
  return Math.max(0, Math.floor((Date.now() - startedAtMs()) / 1000));
}
