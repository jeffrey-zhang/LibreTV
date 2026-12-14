import { NextResponse } from 'next/server';
import {
  CATALOG_TIME_FILTERS,
  CATEGORY_TREE,
  CATEGORY_VERSION,
  LEGACY_CATEGORY_ALIASES,
  TIME_FILTERS,
} from '@/lib/categories';

export const runtime = 'nodejs';

/**
 * 分类定义接口（公开只读）。
 *
 * 发现页是 `public/` 下的静态 HTML，不经打包器、拿不到 `src/lib/categories.ts`，
 * 所以运行时从这条接口取分类树——这样「分类只有一份定义」在运行时也成立：
 * 改 categories.ts 后刷新页面即生效，不需要重新构建镜像。
 *
 * 为什么不返回 sources：源列表统一由 `/api/sources` 提供，避免两种响应结构漂移。
 * 为什么不加 guardRequest：只读、无用户数据；配置了 PASSWORD 时发现页仍需可用
 * （与 `/api/proxy` 一致）。
 */
export async function GET(): Promise<NextResponse> {
  const groups = CATEGORY_TREE.map((group) => ({
    id: group.id,
    name: group.name,
    children: group.children.map((child) => ({
      id: child.id,
      name: child.name,
      sensitive: child.sensitive === true,
      catalog: child.catalog ?? null,
      hidden: child.hidden === true,
    })),
  }));

  return NextResponse.json(
    {
      version: CATEGORY_VERSION,
      groups,
      times: TIME_FILTERS,
      catalogTimes: CATALOG_TIME_FILTERS,
      legacyAliases: LEGACY_CATEGORY_ALIASES,
    },
    {
      // 分类定义随代码发布变化，不是秒级数据：浏览器缓存 5 分钟，回源期间可继续用旧值
      headers: { 'Cache-Control': 'public, max-age=300, stale-while-revalidate=3600' },
    }
  );
}
