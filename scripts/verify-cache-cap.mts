/**
 * 验证服务端分片缓存的容量上限确实生效。
 *
 * 原理：用临时目录 + 小上限（默认 5MB），连续写入远超上限的分片，
 * 断言淘汰后磁盘占用严格 ≤ 上限，并校验 stats 与实际磁盘一致。
 *
 * 用法：
 *   npx tsx scripts/verify-cache-cap.mts          # 5MB 上限
 *   CAP_MB=100 npx tsx scripts/verify-cache-cap.mts
 */
import { mkdtempSync, rmSync, readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

async function main() {
  const dir = mkdtempSync(path.join(tmpdir(), 'segcache-'));
  const CAP = Number(process.env.CAP_MB || 5) * 1024 * 1024;
  process.env.SERVER_CACHE_DIR = dir;
  process.env.SERVER_CACHE_MAX_BYTES = String(CAP);
  process.env.SERVER_CACHE = '1';

  const mod = await import('../src/lib/segment-cache.ts');
  const { putCachedSegment, getServerCacheStats, forceEvict } = mod;

  const dirBytes = (): number => {
    try {
      return readdirSync(dir)
        .filter((n) => n.endsWith('.bin'))
        .reduce((s, n) => s + statSync(path.join(dir, n)).size, 0);
    } catch {
      return 0;
    }
  };

  const mb = (n: number) => (n / 1024 / 1024).toFixed(2);
  console.log(`上限: ${mb(CAP)} MB`);

  // 场景 1：快速连续写 4 倍上限（模拟高频写入）
  const n1 = Math.ceil((CAP * 4) / (1024 * 1024));
  for (let i = 0; i < n1; i++) {
    await putCachedSegment(`https://example.com/seg${i}.ts`, Buffer.alloc(1024 * 1024, i));
  }
  await new Promise((r) => setTimeout(r, 2000));
  await forceEvict();
  let bytes = dirBytes();
  console.log(`\n[场景1] 快速写 ${mb(n1 * 1024 * 1024)}MB 后: ${mb(bytes)} MB`);
  console.log(`  严格 ≤ 上限: ${bytes <= CAP ? '✅ 是' : `❌ 否（超出 ${((bytes / CAP - 1) * 100).toFixed(0)}%）`}`);
  const ok1 = bytes <= CAP;

  // 场景 2：再写 2 倍上限，确认不会持续增长
  const n2 = Math.ceil((CAP * 2) / (1024 * 1024));
  for (let i = 0; i < n2; i++) {
    await putCachedSegment(`https://example.com/more${i}.ts`, Buffer.alloc(1024 * 1024, i));
  }
  await new Promise((r) => setTimeout(r, 2000));
  await forceEvict();
  bytes = dirBytes();
  console.log(`\n[场景2] 再写 ${mb(n2 * 1024 * 1024)}MB 后: ${mb(bytes)} MB`);
  console.log(`  严格 ≤ 上限: ${bytes <= CAP ? '✅ 是' : '❌ 否'}`);
  const ok2 = bytes <= CAP;

  const stats = await getServerCacheStats();
  const consistent = Math.abs(stats.bytes - bytes) < 1024;
  console.log(`\n[stats] bytes=${mb(stats.bytes)} MB / max=${mb(stats.maxBytes)} MB`);
  console.log(`  stats 与实际磁盘一致: ${consistent ? '✅ 是' : `⚠️ 差 ${((stats.bytes - bytes) / 1024).toFixed(0)}KB`}`);

  rmSync(dir, { recursive: true, force: true });
  const pass = ok1 && ok2 && consistent;
  console.log(`\n结论: ${pass ? '✅ 通过' : '❌ 失败'}`);
  process.exit(pass ? 0 : 1);
}

main();
