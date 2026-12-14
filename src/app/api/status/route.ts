import { NextResponse } from 'next/server';
import { isPasswordConfigured, sessionFromCookieHeader } from '@/lib/auth';
import { getSources } from '@/lib/source-store';
import { getEnvLiveSources } from '@/lib/env-live-sources';
import { getEnvSubscriptions } from '@/lib/env-subscriptions';
import { getEnvRecommendSource } from '@/lib/env-recommend-source';
import { getEnvImageMode } from '@/lib/env-image-mode';
import { getServerCacheStats } from '@/lib/segment-cache';
import { getWarmStats } from '@/lib/segment-warmer';
import { getWarmSchedulerStats } from '@/lib/warm-discover';

export const runtime = 'nodejs';

/** 客户端实际访问的源站地址（服务监听 0.0.0.0 时 req.url 会变成 0.0.0.0，不能直接用） */
function clientOrigin(req: Request): string {
  const host = req.headers.get('x-forwarded-host') || req.headers.get('host');
  const proto = req.headers.get('x-forwarded-proto') || 'http';
  if (host) return `${proto}://${host}`;
  return new URL(req.url).origin;
}

/** 站点状态：客户端据此决定是否弹出登录框 / 提示管理员配置密码，并获取预置采集站与预置直播源 */
export async function GET(req: Request) {
  const passwordRequired = isPasswordConfigured();
  const verified = passwordRequired && sessionFromCookieHeader(req.headers.get('cookie'));
  // 当前生效的点播源：data/sources.json 优先，缺失时回落 DEFAULT_SOURCES 种子。
  // 字段名保持 defaultSources 不变，前端 subscription-sync 零改动；
  // 语义从「env 预置源」变成「当前生效源」，对用户是增强（浏览器加的源也会出现在这里）。
  const { sources } = await getSources();
  return NextResponse.json({
    passwordRequired,
    verified,
    // 构建时由 next.config.ts 从 package.json 注入
    version: process.env.APP_VERSION || 'dev',
    // 当前生效的点播源（文件优先，env 为首次种子）
    defaultSources: sources,
    // 部署者通过 DEFAULT_LIVE_SOURCES 预置的直播源（M3U 订阅）
    defaultLiveSources: getEnvLiveSources(),
    // 部署者通过 DEFAULT_SUBSCRIPTIONS 预置的 SourceList 订阅链接
    defaultSubscriptions: getEnvSubscriptions(),
    // 部署者通过 DEFAULT_RECOMMEND_SOURCE 指定的首页推荐数据源默认值（未配置时为 null）
    defaultRecommendSource: getEnvRecommendSource() ?? null,
    // 部署者通过 DEFAULT_IMAGE_MODE 指定的封面图加载方式默认值（未配置时为 null）
    defaultImageMode: getEnvImageMode() ?? null,
    // 服务端分片缓存用量（浏览器与 TVBox 共用同一份缓存）
    serverCache: await getServerCacheStats(),
    // 服务端预取（加速器）状态
    serverWarm: getWarmStats(),
    // 分类内容定时预热状态（上次预热时间/耗时/成功失败数/下次执行时间）
    discoverWarm: getWarmSchedulerStats(),
    // TVBox 聚合接口地址（电视端只需在配置里加这一条）
    tvboxApi: `${clientOrigin(req)}/api/tvbox/cms`,
  });
}