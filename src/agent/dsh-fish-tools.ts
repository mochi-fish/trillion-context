// 「dsh-fish/tools」事件里答的一方：dsh-fish 收窄工具之前会现问一句「这条会话里
// 有哪些工具是给她用的」，trillion-context 在这里报上压缩用的那几个。
//
//   - compress、acp_status：只动她自己的上下文，登记好了就报；
//   - search_context、decompress：会把折起来的原话翻出来。群轮、弹幕轮里能不能
//     翻，要有人按轮判，所以只在 fish-bridge 挂的那道门在场时才报；
//   - 工具登记在宿主的全局层，每条活着的会话都看得见。问来的会话认不出来就不答。
//
// 名字以真的登记上的为准，少一个就少报一个。自己绝不抛错。

const ALWAYS = ["compress", "acp_status"] as const;
const NEEDS_TURN_GATE = ["search_context", "decompress"] as const;
/** fish-bridge 挂的按轮判的门（只读，看在不在）。 */
const TURN_GATE = Symbol.for("fish-ledger/bridge-gate");
const SESSION_PREFIX = "session-";

interface FishToolsDeps {
    /** 此刻真的登记在宿主里的工具名。 */
    registered: ReadonlySet<string>;
    /** 宿主里有没有这条会话（id 原样传进来）。 */
    hasSession: (id: string) => boolean;
}

export function answerFishTools(ask: unknown, deps: FishToolsDeps): void {
    try {
        const { sessionId, add } = (ask ?? {}) as { sessionId?: unknown; add?: unknown };
        if (typeof add !== "function" || typeof sessionId !== "string") return;
        const bare = sessionId.startsWith(SESSION_PREFIX) ? sessionId.slice(SESSION_PREFIX.length) : sessionId;
        if (bare.length === 0) return;
        if (!deps.hasSession(bare) && !deps.hasSession(SESSION_PREFIX + bare)) return;
        const gate = (globalThis as Record<PropertyKey, unknown>)[TURN_GATE];
        const gated = gate !== undefined && gate !== null;
        const names = [...ALWAYS, ...(gated ? NEEDS_TURN_GATE : [])].filter((n) => deps.registered.has(n));
        if (names.length > 0) (add as (from: string, names: string[]) => void).call(ask, "trillion-context", names);
    } catch {
        // 问的一方出什么事都不能带倒压缩这边；这一次就当没答。
    }
}
