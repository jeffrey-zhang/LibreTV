/**
 * 统一配置视图：把散落在各模块里的环境变量汇总成一份「当前生效值」。
 *
 * 之前 `env-sources` / `env-live-sources` / `env-subscriptions` / `env-recommend-source` /
 * `env-image-mode` 各自解析、各自兜底，加上缓存/预取/预热/聚合这些直接读 `process.env` 的模块，
 * 想知道「现在到底生效了什么」只能逐个文件翻。`.env.example` 有 7KB，排查线上问题时尤其痛苦。
 *
 * 本模块只做两件事，**不改变任何模块的读取逻辑**（避免把「统一视图」变成「第二套真相」）：
 * 1. `getConfigSnapshot()`：按分组列出每一项的生效值与来源（env / 默认）；
 * 2. `logConfigSnapshot()`：启动时打印一次（敏感项只显示「已设置/未设置」）。
 *
 * 新增配置项时只需往 `SPEC` 里加一行——它同时成为「这份配置有哪些项」的清单。
 */

export interface ConfigEntry {
  key: string;
  /** 生效值；敏感项已脱敏 */
  value: string;
  /** env = 由环境变量显式设置；default = 未设置，使用代码默认 */
  source: 'env' | 'default';
  /** 说明 */
  note: string;
}

interface ConfigSpec {
  group: string;
  key: string;
  /** 未设置时的默认值描述（与代码里的兜底保持一致，改代码时同步改这里） */
  fallback: string;
  note: string;
  /** 敏感项：只报告是否设置，不打印值 */
  secret?: boolean;
}

const SPEC: ConfigSpec[] = [
  // —— 访问控制 ——
  { group: '访问控制', key: 'PASSWORD', fallback: '(未设置)', note: '登录密码；不设置则无需登录', secret: true },
  { group: '访问控制', key: 'DISABLE_AUTH', fallback: '0', note: '=1 免密（仅限可信局域网）' },
  { group: '访问控制', key: 'TVBOX_TOKEN', fallback: '(回退 PASSWORD)', note: 'TVBox 无 cookie 场景的口令', secret: true },

  // —— 点播源 ——
  { group: '点播源', key: 'DEFAULT_SOURCES', fallback: '(空)', note: '首次种子源；写入 data/sources.json 后以文件为准' },
  { group: '点播源', key: 'DATA_DIR', fallback: './data', note: '数据目录（sources.json 所在）' },
  { group: '点播源', key: 'SOURCES_FILE', fallback: '(DATA_DIR/sources.json)', note: '源配置文件路径覆盖' },
  { group: '点播源', key: 'SOURCES_MAX', fallback: '20', note: '源数量上限' },
  { group: '点播源', key: 'SOURCES_LOCKED', fallback: '0', note: '=1 禁止网页增删源' },
  { group: '点播源', key: 'SOURCES_ALLOW_PRIVATE', fallback: '0', note: '=1 允许内网采集站' },

  // —— 服务端分片缓存 ——
  { group: '分片缓存', key: 'SERVER_CACHE', fallback: '1', note: '=0 关闭服务端分片缓存' },
  { group: '分片缓存', key: 'SERVER_CACHE_DIR', fallback: './.cache/segments', note: '缓存目录' },
  { group: '分片缓存', key: 'SERVER_CACHE_MAX_BYTES', fallback: '4294967296', note: '容量上限（字节），超出按 LRU 淘汰到 90%' },
  { group: '分片缓存', key: 'SERVER_CACHE_TTL_MS', fallback: '259200000', note: '条目 TTL（毫秒），0=永不过期' },
  { group: '分片缓存', key: 'SERVER_CACHE_KEY_STRIP', fallback: '(内置签名参数表)', note: '缓存 key 需剥离的查询参数正则' },
  { group: '分片缓存', key: 'SERVER_SEGMENT_IDLE_TIMEOUT_MS', fallback: '30000', note: '分片下载「无进展」超时（毫秒）' },

  // —— 服务端图片缓存（独立桶：独立目录 / 配额 / TTL） ——
  { group: '图片缓存', key: 'SERVER_IMAGE_CACHE', fallback: '1', note: '=0 关闭服务端图片（封面）缓存' },
  { group: '图片缓存', key: 'SERVER_IMAGE_CACHE_DIR', fallback: './.cache/images', note: '图片缓存目录（与分片分离）' },
  { group: '图片缓存', key: 'SERVER_IMAGE_CACHE_MAX_BYTES', fallback: '536870912', note: '容量上限（字节，默认 512MB），超出按 LRU 淘汰到 90%' },
  { group: '图片缓存', key: 'SERVER_IMAGE_CACHE_TTL_MS', fallback: '86400000', note: '条目 TTL（毫秒，默认 24h），0=永不过期' },
  { group: '图片缓存', key: 'SERVER_IMAGE_MAX_ENTRY_BYTES', fallback: '1048576', note: '单张上限（字节，默认 1MB）' },

  // —— 预取 ——
  { group: '预取', key: 'SERVER_PREFETCH', fallback: '1', note: '=0 关闭后台预取' },
  { group: '预取', key: 'SERVER_PREFETCH_CONCURRENCY', fallback: '6', note: '并发分片数（1~12）' },
  { group: '预取', key: 'SERVER_PREFETCH_AHEAD', fallback: '100', note: '向后预取片数' },
  { group: '预取', key: 'SERVER_PREFETCH_IDLE_MS', fallback: '600000', note: '空闲多久停止预取' },
  { group: '预取', key: 'SERVER_PREFETCH_TIMEOUT_MS', fallback: '15000', note: '单片响应头超时' },

  // —— 分类内容缓存与预热 ——
  { group: '分类缓存', key: 'DISCOVER_CACHE_TTL', fallback: '90', note: '分类内容缓存 TTL（秒），0=关闭' },
  { group: '分类缓存', key: 'DISCOVER_WARM_ENABLED', fallback: '1', note: '=0 关闭定时预热' },
  { group: '分类缓存', key: 'DISCOVER_WARM_INTERVAL', fallback: '1800', note: '预热间隔（秒）' },
  { group: '分类缓存', key: 'DISCOVER_WARM_TTL', fallback: '1800', note: '预热写入的 TTL（秒）' },
  { group: '分类缓存', key: 'DISCOVER_WARM_PAGES', fallback: '1', note: '每分类预热页数' },
  { group: '分类缓存', key: 'DISCOVER_WARM_CONCURRENCY', fallback: '2', note: '预热分类并发' },
  { group: '分类缓存', key: 'DISCOVER_WARM_YIELD_MS', fallback: '60000', note: '最近这么久有用户请求就让路' },
  { group: '分类缓存', key: 'AGGREGATE_SOFT_DEADLINE_MS', fallback: '4000', note: '聚合软死线（0=等全部源）' },

  // —— 搜索与画质 ——
  { group: '搜索/画质', key: 'SEARCH_CONCURRENCY', fallback: '8', note: '搜索源级并发上限' },
  { group: '搜索/画质', key: 'RANK_ENABLED', fallback: '1', note: '=0 关闭多源测速择优' },
  { group: '搜索/画质', key: 'RANK_PROBE_BUDGET_MS', fallback: '3000', note: '探测预算（毫秒）' },
  { group: '搜索/画质', key: 'RANK_FALLBACK_MS', fallback: '3000', note: '起播超时自动切源阈值' },
  { group: '搜索/画质', key: 'RANK_MAX_CANDIDATES', fallback: '5', note: '参与排序的源上限' },
  { group: '搜索/画质', key: 'FETCH_CACHE_MAX_ENTRIES', fallback: '1000', note: '通用缓存条目上限（LRU）' },

  // —— 网络与安全 ——
  { group: '网络/安全', key: 'HTTPS_PROXY', fallback: '(未设置)', note: '出网代理' },
  { group: '网络/安全', key: 'LIVE_ALLOW_PRIVATE', fallback: '0', note: '=1 允许内网直播源' },
  { group: '网络/安全', key: 'SSRF_DNS_FAIL_OPEN', fallback: '0', note: '代理模式下 DNS 失败是否放行（安全优先，默认拒绝）' },
  { group: '网络/安全', key: 'ANON_IMAGE_HOSTS', fallback: 'doubanio.viki.moe', note: '可匿名代理的图片域（逗号分隔）' },
  { group: '网络/安全', key: 'REQUEST_TIMEOUT', fallback: '8000', note: '通用代理响应头超时 / 响应体无进展超时（毫秒）' },
];

/** 当前生效配置（按 SPEC 顺序，敏感项脱敏） */
export function getConfigSnapshot(env: Record<string, string | undefined> = process.env): ConfigEntry[] {
  return SPEC.map((spec) => {
    const raw = env[spec.key];
    const has = typeof raw === 'string' && raw.trim().length > 0;
    if (spec.secret) {
      return {
        key: spec.key,
        value: has ? '(已设置)' : spec.fallback,
        source: has ? 'env' : 'default',
        note: spec.note,
      };
    }
    return {
      key: spec.key,
      value: has ? (raw as string) : spec.fallback,
      source: has ? 'env' : 'default',
      note: spec.note,
    };
  });
}

/**
 * 启动时打印一次生效配置。
 *
 * 只在 Node runtime 且非构建阶段调用（由 instrumentation 负责判断），
 * 因此不会污染 edge bundle，也不会在 `next build` 时刷屏。
 */
export function logConfigSnapshot(env: Record<string, string | undefined> = process.env): void {
  const entries = getConfigSnapshot(env);
  const groups = new Map<string, ConfigEntry[]>();
  SPEC.forEach((spec, i) => {
    const list = groups.get(spec.group) ?? [];
    list.push(entries[i]);
    groups.set(spec.group, list);
  });

  const lines: string[] = ['[LibreTV] 生效配置（★ = 由环境变量显式设置，其余为默认值）'];
  for (const [group, list] of groups) {
    lines.push(`  ${group}:`);
    for (const item of list) {
      lines.push(`    ${item.source === 'env' ? '★' : ' '} ${item.key}=${item.value}  — ${item.note}`);
    }
  }
  console.log(lines.join('\n'));
}
