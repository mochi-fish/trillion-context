// trillion-context（DSH 线）：codex 那条线缺省先开 WebSocket，不经过 fetch，
// trillion 改写不到，整段对话就不会压缩（DSH 自带的压缩这时已经让出来了）。
//
// pi-ai 的 codex 实现自己有退路：WebSocket 没建成，就改走 fetch 发同一个请求，
// 而且这条会话以后都走 fetch。fetch 那条路上会话身份和压缩都是齐的。所以这里
// 只做一件事：trillion 能接的时候，让「连到 …/codex/responses」的那一次构造
// 抛错，由 pi-ai 自己退回去。
//
//   - 只认 ws(s) 而且路径以 /codex/responses 结尾的地址，别的 WebSocket 原样放行；
//   - trillion 接不了的时候（代理没起来、工具没登记好、认不出是哪条会话）不拦；
//   - 不用 pi 线的 native-ws-intercept.ts：那边的会话身份头是 pi 自己盖的，DSH 的
//     身份头只在 fetch 上加，直接套过来会变成认不出会话的请求，照样不压缩。
//
// 包装只装一次，拦不拦每次现问全局槽里的那一份；插件停用时把槽清掉，包装就
// 等于没有。

const SLOT = Symbol.for("trillion-context.dsh-codex-ws.slot");
const WRAPPED = Symbol.for("trillion-context.dsh-codex-ws.wrapped");

interface GuardSlot {
    /** trillion 现在能不能接下这一个请求。 */
    canTakeOver: () => boolean;
    /** 拦下了一次（用来记日志）。 */
    onRefuse: (url: string) => void;
}

type SocketConstructor = new (...args: unknown[]) => object;

/** codex 的 Responses WebSocket 地址：ws(s)，路径以 /codex/responses 结尾。 */
export function isCodexSocketUrl(raw: unknown): boolean {
    let url: URL;
    try {
        url = new URL(String(raw));
    } catch {
        return false;
    }
    return (url.protocol === "wss:" || url.protocol === "ws:") && /\/codex\/responses\/?$/.test(url.pathname);
}

function refusedBy(slot: GuardSlot | undefined, raw: unknown): boolean {
    if (slot === undefined || !isCodexSocketUrl(raw)) return false;
    try {
        if (!slot.canTakeOver()) return false;
        slot.onRefuse(String(raw));
        return true;
    } catch {
        // 判断本身出错就当接不了：放行，对话照常走。
        return false;
    }
}

/** 装上（或改绑到新的一份）。返回的函数把槽清掉；槽已经换成别人的就不动。 */
export function installDshCodexWsGuard(slot: GuardSlot): () => void {
    const g = globalThis as Record<PropertyKey, unknown>;
    g[SLOT] = slot;
    const release = (): void => {
        if (g[SLOT] === slot) delete g[SLOT];
    };
    const base = g.WebSocket;
    if (typeof base !== "function" || (base as unknown as Record<PropertyKey, unknown>)[WRAPPED] === true) return release;
    const wrapped = new Proxy(base as unknown as SocketConstructor, {
        construct(target, args: unknown[], newTarget) {
            if (refusedBy(g[SLOT] as GuardSlot | undefined, args[0])) {
                throw new Error("trillion-context: Codex WebSocket skipped so this request can go through the compression proxy over HTTP (expected, not a network failure)");
            }
            return Reflect.construct(target, args, newTarget) as object;
        },
        get(target, prop, receiver) {
            return prop === WRAPPED ? true : (Reflect.get(target, prop, receiver) as unknown);
        },
    });
    Object.defineProperty(g, "WebSocket", { value: wrapped, configurable: true, enumerable: false, writable: true });
    return release;
}
