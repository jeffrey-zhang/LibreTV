'use client';

/**
 * store 的公共出口。
 *
 * 拆分后模块依赖是单向的：
 *   index（出口） → instance（创建 store）/ selectors / hydrate
 *   selectors、hydrate → instance
 *   instance → 各 slice → types
 *
 * 之前 selectors 与 live-slice 反向 import index，形成 ESM 环（审查报告特别强调
 * 「运行时无环」是这套架构的优点之一）。把「创建实例」单独放进 instance.ts 后，
 * 消费方只依赖 instance，不再回到出口文件，环被彻底断掉。
 */
export * from './types';
export * from './selectors';
export { useAppStore } from './instance';
export { hydrateLiveProbeResults } from './hydrate';
