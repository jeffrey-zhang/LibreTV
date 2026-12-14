import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getEnvSources } from './env-sources';
import type { SourceConfig } from './types';

/**
 * 源配置持久化（服务端唯一一份）。
 *
 * 背景：源此前只来自 `DEFAULT_SOURCES` 环境变量，改完必须重启进程，而且浏览器里
 * 根本没法加源。现在改为「独立 JSON 文件 + env 只作首次种子」：
 *
 * - 文件存在且可解析 → 文件是唯一权威（origin='file'），env 被忽略；
 * - 文件不存在 → 用 `DEFAULT_SOURCES` 作种子（origin='env'，仍是只读态）；
 * - 文件存在但解析失败 → 视为「不存在」，回落种子并告警（站点绝不因一条坏数据瘫痪）；
 * - 第一次写操作 → 把当前生效列表整体落盘（种子条目 addedBy='seed'），从此 origin='file'；
 * - 删除文件 → 回滚到 env 种子（一条命令的逃生通道）。
 *
 * 为什么不用「env + 文件合并」：删掉一个 env 源需要墓碑机制，模型复杂且容易误解；
 * 快照模型只有一个权威、回滚语义清晰。
 *
 * 并发：单进程内用 promise 链串行化「读-改-写」；写盘用「临时文件 + 同目录 rename」
 * 原子替换，并保留一份 `.bak` 便于人工恢复。多副本共享同一卷时 rename 仍不会写坏文件，
 * 但「读-改-写」可能丢更新（本项目按单进程部署，见 README）。
 */

/** 存储里的一条源：在 SourceConfig 基础上记录来源与时间 */
export interface StoredSource extends SourceConfig {
  /** seed = 来自 DEFAULT_SOURCES 种子；web = 浏览器新增 */
  addedBy: 'seed' | 'web';
  /** ISO 时间戳（种子条目可能没有） */
  addedAt?: string;
}

/** 对外的源视图：附带当前权威来源与可写状态 */
export interface SourcesView {
  sources: StoredSource[];
  /** 'env' = 还在用 DEFAULT_SOURCES 种子；'file' = 已落盘 */
  origin: 'file' | 'env';
  /** SOURCES_LOCKED=1 时为 false（UI 禁用增删） */
  writable: boolean;
  updatedAt?: string;
  /** 源数量上限 */
  limit: number;
}

/** 默认上限：一级分类单页请求量 = 源数 × 3，20 源 = 60 请求，已是可接受上限 */
export const MAX_SOURCES_DEFAULT = 20;

/** 源 key 只允许小写字母、数字、下划线 */
const KEY_PATTERN = /^[a-z0-9_]+$/;

/** 存储层错误基类：带 HTTP 状态码，路由直接映射 */
export class SourceStoreError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, code: string, status: number) {
    super(message);
    this.name = 'SourceStoreError';
    this.code = code;
    this.status = status;
  }
}

/** 源配置只读（SOURCES_LOCKED=1） */
export class SourceLockedError extends SourceStoreError {
  constructor() {
    super('源配置已锁定（SOURCES_LOCKED=1）', 'locked', 403);
    this.name = 'SourceLockedError';
  }
}

/** 重复添加（同名或同 url） */
export class SourceExistsError extends SourceStoreError {
  constructor(message = '该源已存在') {
    super(message, 'exists', 409);
    this.name = 'SourceExistsError';
  }
}

/** 超出数量上限 */
export class SourceLimitError extends SourceStoreError {
  constructor(limit: number) {
    super(`源数量已达上限 ${limit}`, 'limit', 409);
    this.name = 'SourceLimitError';
  }
}

/** 输入非法（名称/地址格式） */
export class SourceValidationError extends SourceStoreError {
  constructor(message: string) {
    super(message, 'invalid', 400);
    this.name = 'SourceValidationError';
  }
}

/**
 * 缓存与写链挂在 globalThis，而不是模块作用域。
 *
 * getSources() 被 4 个路由 + 预热器调用，而 Next 按路由分入口打包：模块级变量在每个
 * bundle 里各一份 → 每请求一次多余的 fs.stat、mtime 变更时被重复读盘；写链（writeChain）
 * 更是各 bundle 独立，一旦新增第二个写入口（如导入源），跨 bundle 的「读-改-写」就会
 * 互相覆盖丢更新。aggregate-cache / segment-cache / fetch-utils 已统一到 globalThis。
 */
const SOURCE_STORE_GLOBALS = Symbol.for('libretv.source-store.v1');

interface SourceStoreGlobals {
  cached: { mtimeMs: number; view: SourcesView } | null;
  writeChain: Promise<unknown>;
}

function storeGlobals(): SourceStoreGlobals {
  const box = globalThis as unknown as Record<symbol, SourceStoreGlobals | undefined>;
  let slot = box[SOURCE_STORE_GLOBALS];
  if (!slot) {
    slot = { cached: null, writeChain: Promise.resolve() };
    box[SOURCE_STORE_GLOBALS] = slot;
  }
  return slot;
}

/** 源配置文件路径：SOURCES_FILE 优先，其次 DATA_DIR/sources.json */
export function getSourcesFilePath(): string {
  const explicit = process.env.SOURCES_FILE?.trim();
  if (explicit) return path.resolve(explicit);
  const dir = process.env.DATA_DIR?.trim() || './data';
  return path.resolve(dir, 'sources.json');
}

/** 源数量上限：SOURCES_MAX clamp 到 1..100，默认 20 */
export function getSourcesLimit(): number {
  const raw = Number.parseInt(process.env.SOURCES_MAX || '', 10);
  if (!Number.isFinite(raw)) return MAX_SOURCES_DEFAULT;
  return Math.min(100, Math.max(1, raw));
}

/** 是否只读（SOURCES_LOCKED=1） */
export function isSourcesLocked(): boolean {
  return process.env.SOURCES_LOCKED === '1';
}

/** 归一化源地址：去首尾空白与末尾斜杠；非法返回 null */
export function normalizeSourceUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const url = raw.trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/i.test(url)) return null;
  return url;
}

/**
 * 归一化一条存储条目；非法返回 null（调用方丢弃并告警，绝不整站瘫痪）。
 * key 必须匹配 [a-z0-9_]：它会被编进 TVBox 的 vod_id（'-' 连接、'~' 分隔多线路），
 * 也会出现在 `?src=` 的逗号分隔列表里，出现这些字符会导致解析错乱。
 */
function normalizeStoredSource(raw: unknown, index: number): StoredSource | null {
  if (!raw || typeof raw !== 'object') {
    console.warn(`[LibreTV] 源配置第 ${index + 1} 项不是对象，已忽略`);
    return null;
  }
  const item = raw as Record<string, unknown>;
  const key = typeof item.key === 'string' ? item.key.trim() : '';
  if (!key || !KEY_PATTERN.test(key)) {
    console.warn(`[LibreTV] 源配置第 ${index + 1} 项的 key 非法（只允许 [a-z0-9_]），已忽略`);
    return null;
  }
  const name = typeof item.name === 'string' ? item.name.trim() : '';
  if (!name) {
    console.warn(`[LibreTV] 源配置 ${key} 缺少 name，已忽略`);
    return null;
  }
  const url = normalizeSourceUrl(item.url);
  if (!url) {
    console.warn(`[LibreTV] 源配置 ${key} 的 url 非法（需 http/https），已忽略`);
    return null;
  }
  const addedBy = item.addedBy === 'web' ? 'web' : 'seed';
  const addedAt = typeof item.addedAt === 'string' && item.addedAt ? item.addedAt : undefined;
  const detail = typeof item.detail === 'string' && item.detail.trim() ? item.detail.trim() : undefined;
  return { key, name, url, detail, isAdult: item.isAdult === true, addedBy, addedAt };
}

/** 解析文件内容；结构不对返回 null（按「文件不存在」处理） */
function parseFileSources(parsed: unknown): StoredSource[] | null {
  if (!parsed || typeof parsed !== 'object') return null;
  const raw = (parsed as { sources?: unknown }).sources;
  if (!Array.isArray(raw)) return null;
  const list: StoredSource[] = [];
  raw.forEach((entry, index) => {
    const normalized = normalizeStoredSource(entry, index);
    if (normalized) list.push(normalized);
  });
  return list;
}

/** 环境变量种子（统一补 addedBy='seed'） */
function envSeedSources(): StoredSource[] {
  return getEnvSources().map((source) => ({ ...source, addedBy: 'seed' as const }));
}

/** 种子视图（origin='env'） */
function envView(): SourcesView {
  return {
    sources: envSeedSources(),
    origin: 'env',
    writable: !isSourcesLocked(),
    limit: getSourcesLimit(),
  };
}

/** 返回给调用方的副本，避免外部改动污染缓存 */
function cloneView(view: SourcesView): SourcesView {
  return {
    ...view,
    sources: view.sources.map((source) => ({ ...source })),
  };
}

/** 读「当前生效」的源列表：文件优先，缺失/损坏回落 env 种子 */
async function readEffectiveSources(): Promise<StoredSource[]> {
  const file = getSourcesFilePath();
  try {
    const raw = await fs.readFile(file, 'utf8');
    const list = parseFileSources(JSON.parse(raw));
    if (list) return list;
    console.warn('[LibreTV] 源配置文件结构异常，已回落 DEFAULT_SOURCES 种子');
  } catch (err) {
    // 文件不存在是正常情况（还没写过），坏 JSON 才是异常，两者都回落种子
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== 'ENOENT') {
      console.warn(
        '[LibreTV] 源配置文件读取失败，已回落 DEFAULT_SOURCES 种子：',
        err instanceof Error ? err.message : err
      );
    }
  }
  return envSeedSources();
}

/**
 * 读取当前生效的源配置。
 *
 * 每次先 `fs.stat` 比对 mtime：命中缓存直接返回，外部手工改文件也能立刻感知。
 */
export async function getSources(): Promise<SourcesView> {
  const file = getSourcesFilePath();
  let mtimeMs: number;
  try {
    mtimeMs = (await fs.stat(file)).mtimeMs;
  } catch {
    storeGlobals().cached = null;
    return envView();
  }

  const hit = storeGlobals().cached;
  if (hit && hit.mtimeMs === mtimeMs) return cloneView(hit.view);

  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (err) {
    console.warn(
      '[LibreTV] 源配置文件解析失败，已回落 DEFAULT_SOURCES 种子：',
      err instanceof Error ? err.message : err
    );
    storeGlobals().cached = null;
    return envView();
  }

  const list = parseFileSources(parsed);
  if (!list) {
    console.warn('[LibreTV] 源配置文件结构异常，已回落 DEFAULT_SOURCES 种子');
    storeGlobals().cached = null;
    return envView();
  }

  const updatedAt =
    typeof (parsed as { updatedAt?: unknown }).updatedAt === 'string'
      ? ((parsed as { updatedAt?: string }).updatedAt as string)
      : undefined;
  const view: SourcesView = {
    sources: list,
    origin: 'file',
    writable: !isSourcesLocked(),
    updatedAt,
    limit: getSourcesLimit(),
  };
  storeGlobals().cached = { mtimeMs, view };
  return cloneView(view);
}

/** 原子落盘：先备份旧文件 → 写临时文件 → 同目录 rename 替换 */
async function persist(list: StoredSource[]): Promise<SourcesView> {
  const file = getSourcesFilePath();
  await fs.mkdir(path.dirname(file), { recursive: true });

  const updatedAt = new Date().toISOString();
  const payload = `${JSON.stringify({ version: 1, updatedAt, sources: list }, null, 2)}\n`;

  // 首次写入没有旧文件，copyFile 会 ENOENT，忽略即可
  try {
    await fs.copyFile(file, `${file}.bak`);
  } catch {
    /* 没有旧文件 */
  }

  const tmp = `${file}.tmp`;
  await fs.writeFile(tmp, payload, 'utf8');
  await fs.rename(tmp, file);

  storeGlobals().cached = null;
  return {
    sources: list.map((source) => ({ ...source })),
    origin: 'file',
    writable: !isSourcesLocked(),
    updatedAt,
    limit: getSourcesLimit(),
  };
}

/** 串行执行写操作：前一个失败也要继续排队（否则一次失败会卡死后续所有写） */
function serializeWrite<T>(fn: () => Promise<T>): Promise<T> {
  const g = storeGlobals();
  const next = g.writeChain.then(fn, fn);
  g.writeChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/**
 * 生成网页新增源的 key：`web_<8 位 base36>`，只含 [a-z0-9_]。
 *
 * 删除后**不复用、永不重编号**——key 会进 vod_id 与历史收藏，重编号会让它们全部失效。
 */
function newWebKey(existing: StoredSource[]): string {
  const used = new Set(existing.map((source) => source.key));
  for (let i = 0; i < 20; i += 1) {
    const suffix = crypto.randomBytes(4).toString('hex'); // 8 位 [0-9a-f]
    const key = `web_${suffix}`;
    if (!used.has(key)) return key;
  }
  // 极端情况（连续碰撞）：退化为时间戳，仍然满足 key 字符集约束
  return `web_${Date.now().toString(36)}`;
}

/** 校验并归一化新增源的输入（name/url），非法抛 SourceValidationError */
function validateInput(input: { name?: unknown; url?: unknown }): { name: string; url: string } {
  const name = typeof input.name === 'string' ? input.name.trim() : '';
  if (!name) throw new SourceValidationError('源名称不能为空');
  if (name.length > 40) throw new SourceValidationError('源名称不能超过 40 个字符');
  const url = normalizeSourceUrl(input.url);
  if (!url) throw new SourceValidationError('源地址必须以 http:// 或 https:// 开头');
  if (url.length > 500) throw new SourceValidationError('源地址不能超过 500 个字符');
  if (/^https?:\/\/[^/?#]*@/i.test(url)) {
    throw new SourceValidationError('源地址不能包含用户名或密码');
  }
  return { name, url };
}

/**
 * 新增一个源。
 *
 * 当前还没有落盘时，会先把「当前生效列表」（env 种子）整体写进文件，再追加新源，
 * 这样种子源不会因为第一次写操作而消失。
 */
export async function addSource(input: {
  name?: unknown;
  url?: unknown;
  detail?: unknown;
  isAdult?: unknown;
}): Promise<StoredSource> {
  if (isSourcesLocked()) throw new SourceLockedError();
  const { name, url } = validateInput(input);

  return serializeWrite(async () => {
    const current = await readEffectiveSources();
    if (current.some((source) => source.name === name)) throw new SourceExistsError('同名源已存在');
    if (current.some((source) => source.url === url)) throw new SourceExistsError();
    if (current.length >= getSourcesLimit()) throw new SourceLimitError(getSourcesLimit());

    const entry: StoredSource = {
      key: newWebKey(current),
      name,
      url,
      addedBy: 'web',
      addedAt: new Date().toISOString(),
    };
    if (typeof input.detail === 'string' && input.detail.trim()) {
      entry.detail = input.detail.trim();
    }
    if (input.isAdult === true) entry.isAdult = true;

    await persist([...current, entry]);
    return { ...entry };
  });
}

/** 删除一个源；不存在返回 false（接口映射 404） */
export async function removeSource(key: string): Promise<boolean> {
  if (isSourcesLocked()) throw new SourceLockedError();
  const target = String(key || '').trim();
  if (!target) return false;

  return serializeWrite(async () => {
    const current = await readEffectiveSources();
    if (!current.some((source) => source.key === target)) return false;
    await persist(current.filter((source) => source.key !== target));
    return true;
  });
}

/** 整体替换（P2：排序 / 批量导入）；非法条目丢弃 */
export async function replaceSources(list: StoredSource[]): Promise<SourcesView> {
  if (isSourcesLocked()) throw new SourceLockedError();
  const normalized: StoredSource[] = [];
  (Array.isArray(list) ? list : []).forEach((entry, index) => {
    const item = normalizeStoredSource(entry, index);
    if (item) normalized.push(item);
  });
  if (normalized.length > getSourcesLimit()) {
    throw new SourceLimitError(getSourcesLimit());
  }
  return serializeWrite(async () => persist(normalized));
}

/** 清空模块级缓存（单测用：每个用例指向自己的临时文件） */
export function resetSourceStoreForTest(): void {
  const g = storeGlobals();
  g.cached = null;
  g.writeChain = Promise.resolve();
}
