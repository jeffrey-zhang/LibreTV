# ---- 构建阶段 ----
FROM node:22-alpine AS builder
WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY . .
ENV DOCKER_BUILD=1
ENV NEXT_TELEMETRY_DISABLED=1
RUN npm run build

# ---- 运行阶段 ----
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=8080
ENV HOSTNAME=0.0.0.0

# 非 root 用户
RUN addgroup -S nodejs && adduser -S nextjs -G nodejs

COPY --from=builder /app/.next/standalone ./
COPY --from=builder /app/.next/static ./.next/static
COPY --from=builder /app/public ./public

# 服务端分片缓存目录（默认 .cache/segments）的父目录：
# /app 属主是 root，而进程以非 root 用户 nextjs 运行，不预先建目录并授权会 EACCES，
# 表现为缓存静默失效（每次回源）。挂卷时该目录被卷覆盖，卷本身需保持可写。
# /app/data 存放源配置（data/sources.json，浏览器加源会写这里）：
# 不预建并授权，写源会 500；挂卷时卷本身需保持可写。
RUN mkdir -p /app/.cache /app/data && chown -R nextjs:nodejs /app/.cache /app/data

# 源配置持久化目录（SOURCES_FILE 未显式指定时用它）
ENV DATA_DIR=/app/data

USER nextjs

EXPOSE 8080
CMD ["node", "server.js"]
