import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    include: ['src/**/*.test.ts'],
    environment: 'node',
    env: {
      // 单测里大量使用 `.example.com` 之类的假域名，本地 DNS 必然解析失败。
      // 本机（CI/开发机）常配 HTTPS_PROXY，此时 isBlockedByDNS 默认 fail-closed
      // 会把所有假域名判成「私有网络」→ 全部用例挂掉。
      // 测试环境显式打开逃生阀；生产默认仍是 fail-closed（安全优先）。
      SSRF_DNS_FAIL_OPEN: '1',
    },
  },
  resolve: {
    alias: { '@': path.resolve(__dirname, './src') },
  },
});
