import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { describe, expect, it } from 'vitest';

/**
 * QA 独立对抗性验证 · T4（public/discover.html 的请求代次令牌）。
 *
 * 这条必须**真的跑起来**，不接受「代码推演」。做法：
 * 1. 从 public/discover.html 里取出真实的内联 <script>；
 * 2. 只在末尾补一行 `globalThis.__qa = { state, load, reset, selectCat }`（为了能观测内部状态，
 *    不改任何逻辑），然后在 node:vm 里配一套最小 DOM stub 执行；
 * 3. 用可控的 fetch stub 让三次「切分类」的响应**乱序返回**，断言：
 *    - 三次请求都必须真的发出（旧代码 `if (state.loading) return` 会把后两次直接丢掉）；
 *    - 只有最后一次（代次最新）的响应能渲染；
 *    - state.seen 不被旧响应污染；
 *    - state.loading 最终归 false，且 saveState 落的是新分类。
 */

// ---------------------------------------------------------------------------
// 最小 DOM stub
// ---------------------------------------------------------------------------
interface StubEl {
  id: string;
  children: StubEl[];
  innerHTML: string;
  textContent: string;
  className: string;
  style: Record<string, string>;
  value: string;
  disabled: boolean;
  title: string;
  type: string;
  onclick: (() => void) | null;
  onsubmit: ((e: { preventDefault: () => void }) => void) | null;
  appendChild: (child: StubEl) => StubEl;
  addEventListener: () => void;
  setAttribute: () => void;
  removeAttribute: () => void;
  showModal: () => void;
  close: () => void;
  getAttribute: () => null;
  closest: () => null;
  readonly firstChild: StubEl | null;
}

function makeEl(id: string): StubEl {
  const el: StubEl = {
    id,
    children: [],
    innerHTML: '',
    textContent: '',
    className: '',
    style: {},
    value: '',
    disabled: false,
    title: '',
    type: '',
    onclick: null,
    onsubmit: null,
    appendChild(child: StubEl): StubEl {
      el.children.push(child);
      return child;
    },
    addEventListener: () => {},
    setAttribute: () => {},
    removeAttribute: () => {},
    showModal: () => {},
    close: () => {},
    getAttribute: () => null,
    closest: () => null,
    get firstChild(): StubEl | null {
      return el.children[0] ?? null;
    },
  };
  return el;
}

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const CATEGORIES = {
  groups: [
    { id: 'movie', name: '电影', children: [{ id: 'action', name: '动作片' }] },
    { id: 'tv', name: '电视剧', children: [{ id: 'drama', name: '国产剧' }] },
    { id: 'anime', name: '动漫', children: [{ id: 'jp', name: '日番' }] },
  ],
  times: [{ id: 'all', name: '全部' }],
  catalogTimes: [{ id: 'all', name: '全部' }],
  legacyAliases: {},
};

const SOURCES = {
  sources: [{ key: 'env_0', name: '源甲', url: 'https://a.example.com/api.php/provide/vod' }],
  origin: 'env',
  writable: true,
  limit: 20,
};

function itemsOf(prefix: string, n: number): Array<Record<string, unknown>> {
  return Array.from({ length: n }, (_, i) => ({
    name: `${prefix}-${i}`,
    year: '2025',
    vodId: String(i),
    srcKey: 'env_0',
    srcName: '源甲',
    pic: '',
    remarks: '',
  }));
}

/** 把 vm 里的微任务/宏任务都推干净 */
async function flush(times = 12): Promise<void> {
  for (let i = 0; i < times; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

interface Harness {
  qa: {
    state: {
      cat: string;
      page: number;
      loading: boolean;
      done: boolean;
      gen: number;
      loadingGen: number;
      items: Array<{ name: string }>;
      seen: Record<string, number>;
    };
    load: (force?: boolean) => Promise<unknown>;
    reset: () => void;
    selectCat: (id: string) => void;
  };
  requests: string[];
  resolveList: (index: number, body: unknown, status?: number) => void;
  grid: StubEl;
  statusEl: StubEl;
  session: Map<string, string>;
}

async function buildHarness(): Promise<Harness> {
  const html = readFileSync(path.join(process.cwd(), 'public', 'discover.html'), 'utf8');
  const match = /<script>\n([\s\S]*?)<\/script>/.exec(html);
  if (!match) throw new Error('discover.html 里找不到内联脚本');
  let source = match[1];
  // 仅追加一行导出，便于观测内部 state；不改任何逻辑
  const tail = '\n  globalThis.__qa = { state, load, reset, selectCat };\n})();';
  const idx = source.lastIndexOf('})();');
  if (idx < 0) throw new Error('脚本结构变化：找不到 IIFE 收尾');
  source = source.slice(0, idx) + tail;

  const elements = new Map<string, StubEl>();
  const getEl = (id: string): StubEl => {
    let el = elements.get(id);
    if (!el) {
      el = makeEl(id);
      elements.set(id, el);
    }
    return el;
  };

  const requests: string[] = [];
  const pending: Array<{
    url: string;
    resolve: (body: unknown, status?: number) => void;
  }> = [];

  const fetchStub = (input: string): Promise<Response> => {
    const url = String(input);
    requests.push(url);
    if (url.startsWith('/api/categories')) return Promise.resolve(jsonRes(CATEGORIES));
    if (url.startsWith('/api/sources')) return Promise.resolve(jsonRes(SOURCES));
    if (url.startsWith('/api/discover/list')) {
      return new Promise<Response>((resolve) => {
        pending.push({
          url,
          resolve: (body, status = 200) => resolve(jsonRes(body, status)),
        });
      });
    }
    return Promise.resolve(jsonRes({}));
  };

  const session = new Map<string, string>();

  const sandbox = {
    document: {
      getElementById: getEl,
      createElement: (tag: string) => makeEl(`new-${tag}`),
      createDocumentFragment: () => makeEl('fragment'),
    },
    window: {},
    sessionStorage: {
      getItem: (key: string) => session.get(key) ?? null,
      setItem: (key: string, value: string) => {
        session.set(key, value);
      },
    },
    location: { href: '' },
    fetch: fetchStub,
    console,
    setTimeout,
    clearTimeout,
    Promise,
    Object,
    Array,
    Math,
    JSON,
    String,
    Number,
    Boolean,
    parseInt,
    isNaN,
    encodeURIComponent,
    decodeURIComponent,
    URL,
    URLSearchParams,
    Error,
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: 'discover.html' });

  const qa = (sandbox as unknown as { __qa: Harness['qa'] }).__qa;
  // 首次加载：categories + sources 已解析，列表请求挂起
  await flush();

  return {
    qa,
    requests,
    grid: getEl('grid'),
    statusEl: getEl('status'),
    session,
    resolveList: (index: number, body: unknown, status = 200) => {
      const item = pending[index];
      if (!item) throw new Error(`第 ${index} 个列表请求不存在（共 ${pending.length} 个）`);
      item.resolve(body, status);
    },
  };
}

const listRequests = (h: Harness): string[] =>
  h.requests.filter((url) => url.startsWith('/api/discover/list'));

describe('T4 · discover.html 请求代次令牌', () => {
  it('连续三次切分类：三次请求都必须发出（旧代码会丢弃后两次）', async () => {
    const h = await buildHarness();
    h.resolveList(0, { items: itemsOf('初始', 10), pageCount: 5 });
    await flush();

    h.qa.selectCat('movie');
    h.qa.selectCat('tv');
    h.qa.selectCat('anime');
    await flush();

    const lists = listRequests(h);
    expect(lists.length).toBe(4); // 初始 1 次 + 三次切换
    expect(lists[1]).toContain('cat=movie');
    expect(lists[2]).toContain('cat=tv');
    expect(lists[3]).toContain('cat=anime');
  }, 20_000);

  it('响应乱序返回时只渲染最后一代，state.seen 不被污染，loading 最终归 false', async () => {
    const h = await buildHarness();
    h.resolveList(0, { items: itemsOf('初始', 10), pageCount: 5 });
    await flush();
    const seenBefore = Object.keys(h.qa.state.seen).length;
    expect(seenBefore).toBe(10);

    h.qa.selectCat('movie');
    h.qa.selectCat('tv');
    h.qa.selectCat('anime');
    await flush();
    const genAfterSwitch = h.qa.state.gen;

    // 最后一次（anime）先回来
    h.resolveList(3, { items: itemsOf('anime', 8), pageCount: 5 });
    await flush();
    expect(h.qa.state.items.map((it) => it.name)).toEqual(itemsOf('anime', 8).map((it) => it.name));
    expect(h.qa.state.loading).toBe(false);

    // 旧代（movie / tv）后到：什么都不许改
    h.resolveList(1, { items: itemsOf('movie', 9), pageCount: 5 });
    await flush();
    h.resolveList(2, { items: itemsOf('tv', 7), pageCount: 5 });
    await flush();

    expect(h.qa.state.items.map((it) => it.name)).toEqual(itemsOf('anime', 8).map((it) => it.name));
    expect(h.qa.state.items.some((it) => it.name.startsWith('movie'))).toBe(false);
    expect(h.qa.state.items.some((it) => it.name.startsWith('tv'))).toBe(false);
    // seen 只应包含 anime 的键（旧代不得污染）
    expect(Object.keys(h.qa.state.seen).length).toBe(8);
    // 状态栏与落盘状态都必须是新分类
    expect(h.statusEl.innerHTML).toContain('8');
    const saved = JSON.parse(h.session.get('ltvx-discover-state') || '{}') as { cat?: string };
    expect(saved.cat).toBe('anime');
    expect(h.qa.state.gen).toBe(genAfterSwitch);
    expect(h.qa.state.loading).toBe(false);
  }, 20_000);

  it('旧代请求失败不得把新分类的状态栏改成「加载失败」', async () => {
    const h = await buildHarness();
    h.resolveList(0, { items: itemsOf('初始', 10), pageCount: 5 });
    await flush();

    h.qa.selectCat('movie');
    h.qa.selectCat('tv');
    await flush();

    h.resolveList(2, { items: itemsOf('tv', 6), pageCount: 5 });
    await flush();
    const statusAfterTv = h.statusEl.innerHTML;

    // 旧代（movie）500 失败后到
    h.resolveList(1, { error: 'boom' }, 500);
    await flush();

    expect(h.statusEl.innerHTML).toBe(statusAfterTv);
    expect(h.statusEl.innerHTML).not.toContain('加载失败');
    expect(h.qa.state.done).toBe(false);
    expect(h.qa.state.loading).toBe(false);
  }, 20_000);

  it('同一分类在「空/失败」后再次点击必须能自愈（不得被 done 短路）', async () => {
    const h = await buildHarness();
    h.resolveList(0, { items: [], pageCount: 1 });
    await flush();
    expect(h.qa.state.items.length).toBe(0);
    expect(h.qa.state.done).toBe(true);

    const before = listRequests(h).length;
    h.qa.selectCat('all'); // 与当前分类相同，但内容为空 → 必须重新请求
    await flush();
    expect(listRequests(h).length).toBe(before + 1);
  }, 20_000);

  it('同一代内的重复 load 仍被防抖（不能变成每次调用都打上游）', async () => {
    const h = await buildHarness();
    h.resolveList(0, { items: itemsOf('初始', 10), pageCount: 5 });
    await flush();

    const before = listRequests(h).length;
    // 同代内并发两次 load：第二次必须被 loadingGen 挡住
    const p1 = h.qa.load();
    const p2 = h.qa.load();
    await flush();
    expect(listRequests(h).length).toBe(before + 1);
    h.resolveList(before, { items: itemsOf('more', 6), pageCount: 5 });
    await Promise.all([p1, p2]);
    await flush();
    expect(h.qa.state.loading).toBe(false);
  }, 20_000);
});
