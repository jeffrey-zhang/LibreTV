import { NextResponse } from 'next/server';
import { isAuthDisabled, isPasswordConfigured, sessionFromCookieHeader } from '@/lib/auth';
import { getSources } from '@/lib/source-store';
import { getEnvLiveSources } from '@/lib/env-live-sources';
import { getEnvSubscriptions } from '@/lib/env-subscriptions';
import { getEnvRecommendSource } from '@/lib/env-recommend-source';
import { getEnvImageMode } from '@/lib/env-image-mode';
import { getServerCacheStats } from '@/lib/segment-cache';
import { getWarmStats } from '@/lib/segment-warmer';
import { getWarmSchedulerStats } from '@/lib/warm-discover';
import { getProcessStartedAt, getProcessUptimeSeconds } from '@/lib/process-info';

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
  /**
   * 未登录者只看得到「是否需要密码 / 版本」这类引导信息。
   *
   * 原来这个接口无守卫地返回全部采集站 URL、缓存目录绝对路径、预取会话数与预热统计——
   * 对一个暴露在公网的实例，等于把源站清单和内部路径直接送出去。
   * 前端真正需要 defaultSources 的是搜索页，而那条路径本来就会被 guardRequest 拦下。
   */
  const authorized = isAuthDisabled() || !passwordRequired || verified;
  // 当前生效的点播源：data/sources.json 优先，缺失时回落 DEFAULT_SOURCES 种子。
  // 字段名保持 defaultSources 不变，前端 subscription-sync 零改动；
  // 语义从「env 预置源」变成「当前生效源」，对用户是增强（浏览器加的源也会出现在这里）。
  const { sources } = await getSources();
  return NextResponse.json({
    passwordRequired,
    verified,
    // 构建时由 next.config.ts 从 package.json 注入
    version: process.env.APP_VERSION || 'dev',
    // 当前生效的点播源（文件优先，env 为首次种子）；未授权时不外泄
    defaultSources: authorized ? sources : [],
    // 部署者通过 DEFAULT_LIVE_SOURCES 预置的直播源（M3U 订阅）
    defaultLiveSources: authorized ? getEnvLiveSources() : [],
    // 部署者通过 DEFAULT_SUBSCRIPTIONS 预置的 SourceList 订阅链接
    defaultSubscriptions: authorized ? getEnvSubscriptions() : [],
    // 部署者通过 DEFAULT_RECOMMEND_SOURCE 指定的首页推荐数据源默认值（未配置时为 null）
    defaultRecommendSource: getEnvRecommendSource() ?? null,
    // 部署者通过 DEFAULT_IMAGE_MODE 指定的封面图加载方式默认值（未配置时为 null）
    defaultImageMode: getEnvImageMode() ?? null,
    // 服务端缓存用量：未授权时只给「开关 + 已用/上限」，不暴露缓存目录绝对路径
    serverCache: await (async () => {
      const stats = await getServerCacheStats();
      if (authorized) return stats;
      return {
        enabled: stats.enabled,
        files: stats.files,
        bytes: stats.bytes,
        maxBytes: stats.maxBytes,
        ttlMs: 0,
        dir: '',
        // 图片桶用量（独立目录/配额/TTL）：同样只给数字，不给路径
        images: {
          enabled: stats.images.enabled,
          files: stats.images.files,
          bytes: stats.images.bytes,
          maxBytes: stats.images.maxBytes,
          ttlMs: 0,
          dir: '',
        },
      };
    })(),
    // 服务端预取（加速器）状态
    serverWarm: authorized ? getWarmStats() : null,
    // 分类内容定时预热状态（上次预热时间/耗时/成功失败数/下次执行时间）
    discoverWarm: authorized ? getWarmSchedulerStats() : null,
    /**
     * 进程启动时刻与运行时长：用来判断「服务是不是刚被重启过」。
     *
     * 与 `serverWarm` / `discoverWarm` 同口径，**仅授权时返回**：
     * 未授权访客不需要知道这台机器什么时候重启过（那属于运维信息，
     * 结合响应时间可以推断出实例的维护窗口）。
     * 值来自 `src/lib/process-info.ts` 的 globalThis 共享槽位，跨路由 bundle 一致。
     */
    startedAt: authorized ? getProcessStartedAt() : null,
    uptimeSeconds: authorized ? getProcessUptimeSeconds() : null,
    // TVBox 聚合接口地址（电视端只需在配置里加这一条）
    tvboxApi: authorized ? `${clientOrigin(req)}/api/tvbox/cms` : null,
  });
}