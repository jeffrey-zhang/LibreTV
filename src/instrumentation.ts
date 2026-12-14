/**
 * Next.js 启动钩子（服务实例初始化时调用一次）。
 *
 * 只做一件事：在 Node.js runtime 下启动「分类内容」后台预热。
 * - `NEXT_RUNTIME !== 'nodejs'` 直接返回：edge runtime 没有定时器/文件系统，跑了只会炸；
 * - 构建阶段（`next build`）也返回：构建机不该去打采集站，且预热器属于长驻进程；
 * - 用动态 `import()`：`warm-discover` 会拉进 node:crypto（缓存 key 用 SHA1）等
 *   Node 专属模块，静态导入会污染 edge bundle。
 *
 * 幂等由 `startDiscoverWarmScheduler` 自己保证（状态挂在 globalThis），
 * 所以 dev 热重载反复调用 register 也不会产生多个定时器。
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'nodejs') return;
  if (process.env.NEXT_PHASE === 'phase-production-build') return;

  const { startDiscoverWarmScheduler } = await import('./lib/warm-discover');
  startDiscoverWarmScheduler();
}
