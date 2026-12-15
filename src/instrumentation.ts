/**
 * Next.js 启动钩子（服务实例初始化时调用一次）。
 *
 * 做三件事：
 * 1. 打印一次生效配置（排查「设了 XX 为什么没生效」的第一手证据）；
 * 2. 记录进程启动时刻（供 `/api/status` 的 `startedAt` / `uptimeSeconds` 使用）；
 * 3. 启动「分类内容」后台预热（每 30 分钟刷新，让发现页/TVBox 秒开）
 *    与分片缓存的定期清理（每 5 分钟清理过期条目、校准占用，防止磁盘持续增长）。
 *
 * - `NEXT_RUNTIME !== 'nodejs'` 直接返回：edge runtime 没有定时器/文件系统，跑了只会炸；
 * - 构建阶段（`next build`）也返回：构建机不该去打采集站，且预热器属于长驻进程；
 * - 用动态 `import()`：这些模块会拉进 node:crypto / node:fs 等 Node 专属模块，
 *   静态导入会污染 edge bundle。
 *
 * 幂等由各自的 start* 函数保证（状态挂在 globalThis），
 * 所以 dev 热重载反复调用 register 也不会产生多个定时器。
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  // 先打印一次生效配置：排查「我明明设了 XX 为什么没生效」时，这是第一手证据
  // （敏感项只显示「已设置」，不会把密码写进日志）
  const { logConfigSnapshot } = await import('./lib/config');
  logConfigSnapshot();

  // 让「进程启动时刻」在进程起来的那一刻就落槽。
  // `process-info` 的槽位是**按需初始化**的（首次调用才写 globalThis），而全仓只有
  // `/api/status` 会读它：服务被拉起后若几小时没人访问，第一次查询会返回
  // `uptimeSeconds: 0`，把「已经跑了 3 小时」误判成「刚被自动拉起」——正好打脸
  // README「uptime 很小 = 发生过重启」那条排查指引。这里启动即调一次，把语义
  // 钉死成真正的「进程启动时刻」。
  const { getProcessStartedAt } = await import('./lib/process-info');
  getProcessStartedAt();

  const { startDiscoverWarmScheduler } = await import('./lib/warm-discover');
  startDiscoverWarmScheduler();

  const { startEvictTimer } = await import('./lib/segment-cache');
  startEvictTimer();
}
