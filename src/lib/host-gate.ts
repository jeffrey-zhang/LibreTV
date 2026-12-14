/**
 * 全局按 host 限并发（跨请求共享的闸门）。
 *
 * 使用场景：服务端代替用户向采集站发探测类请求（直播测活 / 画质探测 / 聚合列表 / 详情）。
 * 同一运营商的几十个条目常共用一个 host，若只限单请求内的并发，
 * 「多用户 × 单请求并发」会叠加冲击同一弱源，被源站打挂甚至封掉本服务 IP。
 * 同一 host 最多 PER_HOST_CONCURRENCY 个在途请求，不同 host 互不影响；
 * 名额满时 FIFO 排队，空闲闸门及时清理避免 Map 无界增长。
 */

/** 同一 host 允许的最大在途请求数 */
const PER_HOST_CONCURRENCY = 3;

interface HostGate {
  active: number;
  waiters: (() => void)[];
}

interface HostGateGlobals {
  gates: Map<string, HostGate>;
}

/**
 * 闸门表挂在 `globalThis` 上，而不是模块作用域。
 *
 * 为什么必须这样：Next 有**两个编译层**（app/route 层与 instrumentation 层），同一个源文件
 * 会被编译成两份模块实例。`instrumentation` 侧（warm-discover → aggregate → host-gate）
 * 拿到的是 id 9887 那一份，路由层是 id 46342 那一份 —— 模块级 Map 因此是两份互不相通的内存，
 * 「同一 host 最多 3 个在途」实际变成 3+3=6，预热轮与用户请求同时打同一个弱源时正好翻倍。
 * 生产构建产物里能看到两份 id，这不是推断。
 *
 * 约定与 aggregate-cache / segment-cache / fetch-utils 一致：跨请求可变状态一律挂
 * `globalThis`，用 `Symbol.for` 取同一个键。注意 `waiters` 必须与 `active` 在**同一个对象**里
 * （见下方 release），否则唤醒会跨实例，出现名额泄漏。
 */
const GATE_KEY = Symbol.for('libretv.host-gate.v1');

function gateStore(): Map<string, HostGate> {
  const root = globalThis as unknown as Record<symbol, HostGateGlobals | undefined>;
  let slot = root[GATE_KEY];
  if (!slot) {
    slot = { gates: new Map<string, HostGate>() };
    root[GATE_KEY] = slot;
  }
  return slot.gates;
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 取一个该 host 的在途名额，返回释放函数；名额满时排队等待 */
export function acquireHostSlot(host: string): Promise<() => void> {
  const hostGates = gateStore();
  let gate = hostGates.get(host);
  if (!gate) {
    gate = { active: 0, waiters: [] };
    hostGates.set(host, gate);
  }
  const g = gate;
  return new Promise((resolve) => {
    const take = () => {
      g.active++;
      resolve(() => {
        g.active--;
        // 唤醒的等待者同步接管名额（active-- 后立即 ++），不留被新请求插队的竞态窗口
        const next = g.waiters.shift();
        if (next) next();
        else if (g.active === 0) hostGates.delete(host);
      });
    };
    if (g.active < PER_HOST_CONCURRENCY) take();
    else g.waiters.push(take);
  });
}

/** 在 host 闸门内执行 fn：排队等待的时间不占用 fn 内部的超时预算（超时在 fn 内自行起算） */
export async function withHostLimit<T>(url: string, fn: () => Promise<T>): Promise<T> {
  const release = await acquireHostSlot(hostOf(url));
  try {
    return await fn();
  } finally {
    release();
  }
}
