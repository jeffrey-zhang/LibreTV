import type { NextConfig } from 'next';
import fs from 'node:fs';
import path from 'node:path';

/** 版本号以 package.json 为单一来源，构建时注入 process.env.APP_VERSION（/api/status 使用） */
function readAppVersion(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as {
      version?: string;
    };
    return pkg.version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

const nextConfig: NextConfig = {
  // standalone 输出仅供 Docker 镜像构建使用（DOCKER_BUILD=1）；
  // 本地 next start 在 standalone 模式下不受支持，故按环境切换
  output: process.env.DOCKER_BUILD === '1' ? 'standalone' : undefined,
  /**
   * 运行时缓存目录（.cache/segments、.cache/images）绝不能进构建产物。
   *
   * Next 的 output file tracing 会把「运行时会读到的路径」一并拷进 `.next/standalone`，
   * 而 `Dockerfile` 是 `COPY --from=builder /app/.next/standalone ./` —— 于是构建机上的
   * 陈旧分片缓存被整层打进镜像。实测：仓库内 `.cache/segments` 409MB →
   * `.next/standalone/.cache/segments` 487MB / 1215 个文件，镜像凭空多出约 400MB；
   * 新容器一启动就带着别人的旧分片（SERVER_CACHE_DIR 默认就是 cwd/.cache/segments），
   * 既是体积问题也是数据卫生问题。本地 `npm run build` 也每次白拷 409MB。
   *
   * 无条件加上：非 standalone 模式下该字段对产物无影响，本地构建同样受益。
   */
  outputFileTracingExcludes: {
    '*': ['./.cache/**'],
  },
  reactStrictMode: true,
  env: { APP_VERSION: readAppVersion() },
  // 采集站/豆瓣等上游地址在运行时由用户配置，构建期无法枚举，关闭图片优化改用 <img>
  images: { unoptimized: true },
};

export default nextConfig;
