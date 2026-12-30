// Last step before an Anthropic body leaves: every tool_use must be answered by
// tool_result blocks at the very start of the next user turn, otherwise the
// upstream answers 400 on every retry and the conversation is stuck. The
// kernel's orphan strip and the invariant judge only check that a result exists
// SOMEWHERE later, so a message wedged between a call and its result passes both.
// Outbound copies only; a sound body is returned as the same array.

type Block = Record<string, unknown>;
interface WireMessage { role?: unknown; content?: unknown }

interface ToolPairRepair<T> {
    messages: T[];
    /** Results that were moved back to directly after their call. */
    moved: number;
    /** Calls without any result, answered with a short placeholder. */
    filled: number;
    /** Those calls as `name id`, for the log. */
    filledCalls: string[];
    /** Results without a call before them, kept as plain text. */
    unpaired: number;
}

export const MISSING_RESULT_TEXT = "[tool result unavailable]";

const blocksOf = (m: WireMessage): Block[] =>
    Array.isArray(m.content) ? (m.content as unknown[]).filter((b): b is Block => typeof b === "object" && b !== null)
        : typeof m.content === "string" && m.content !== "" ? [{ type: "text", text: m.content }] : [];
const isResult = (b: Block): boolean => b.type === "tool_result" && typeof b.tool_use_id === "string";
/** Per-turn effort directives carry no content and do not separate turns. */
const isTransparent = (m: WireMessage): boolean => m.role === "system" && Array.isArray(m.content) && m.content.length === 0;

interface Turn { role: unknown; members: number[] }

/** Consecutive same-role messages count as one turn, as they do upstream. */
function turnsOf(messages: readonly WireMessage[]): Turn[] {
    const turns: Turn[] = [];
    messages.forEach((m, i) => {
        if (isTransparent(m)) return;
        const last = turns[turns.length - 1];
        if (last && last.role === m.role && m.role !== "system") last.members.push(i);
        else turns.push({ role: m.role, members: [i] });
    });
    return turns;
}

function callIdsOf(messages: readonly WireMessage[], turn: Turn | undefined): string[] {
    if (turn?.role !== "assistant") return [];
    return turn.members.flatMap((i) => blocksOf(messages[i]!)).filter((b) => b.type === "tool_use" && typeof b.id === "string").map((b) => b.id as string);
}

function nameOfCall(messages: readonly WireMessage[], turn: Turn, id: string): string {
    const call = turn.members.flatMap((i) => blocksOf(messages[i]!)).find((b) => b.type === "tool_use" && b.id === id);
    return typeof call?.name === "string" ? call.name : "?";
}

function textOfResult(b: Block): Block[] {
    const kept = blocksOf({ content: b.content }).filter((c) => c.type !== "text" || c.text !== "");
    return kept.length > 0 ? kept : [{ type: "text", text: MISSING_RESULT_TEXT }];
}

export function repairAnthropicToolPairs<T>(input: readonly T[]): ToolPairRepair<T> {
    const messages = input as readonly WireMessage[];
    const turns = turnsOf(messages);
    const sound = turns.every((turn, t) => {
        const calls = new Set(callIdsOf(messages, turn));
        if (calls.size > 0) {
            const next = turns[t + 1];
            const leading = new Set<string>();
            for (const b of next?.role === "user" ? next.members.flatMap((i) => blocksOf(messages[i]!)) : []) {
                if (!isResult(b)) break;
                leading.add(b.tool_use_id as string);
            }
            for (const id of calls) if (!leading.has(id)) return false;
        }
        if (turn.role !== "user") return true;
        const open = new Set(callIdsOf(messages, turns[t - 1]));
        return turn.members.every((i) => blocksOf(messages[i]!).every((b) => !isResult(b) || open.has(b.tool_use_id as string)));
    });
    if (sound) return { messages: input as T[], moved: 0, filled: 0, filledCalls: [], unpaired: 0 };

    // Every result by call id, in order, with the turn it sits in.
    const results = new Map<string, { turn: number; block: Block }[]>();
    turns.forEach((turn, t) => {
        if (turn.role !== "user") return;
        for (const block of turn.members.flatMap((i) => blocksOf(messages[i]!))) {
            if (!isResult(block)) continue;
            const id = block.tool_use_id as string;
            const list = results.get(id);
            if (list) list.push({ turn: t, block });
            else results.set(id, [{ turn: t, block }]);
        }
    });

    const taken = new Set<Block>();
    /** Blocks that must open the turn after assistant turn t. */
    const answers = new Map<number, Block[]>();
    let moved = 0;
    const filledCalls: string[] = [];
    // Results already in the right turn are claimed first, so that a reused
    // call id cannot take the result of another pair.
    turns.forEach((turn, t) => {
        const ids = new Set(callIdsOf(messages, turn));
        if (ids.size === 0) return;
        const own = [...ids].flatMap((id) => (results.get(id) ?? []).filter((r) => r.turn === t + 1));
        const inOrder = own.map((r) => r.block);
        inOrder.forEach((b) => taken.add(b));
        answers.set(t, inOrder);
    });
    turns.forEach((turn, t) => {
        const list = answers.get(t);
        if (!list) return;
        const have = new Set(list.map((b) => b.tool_use_id));
        for (const id of new Set(callIdsOf(messages, turn))) {
            if (have.has(id)) continue;
            const later = (results.get(id) ?? []).find((r) => r.turn > t && !taken.has(r.block));
            if (later) {
                taken.add(later.block);
                list.push(later.block);
                moved += 1;
            } else {
                list.push({ type: "tool_result", tool_use_id: id, content: MISSING_RESULT_TEXT, is_error: true });
                filledCalls.push(`${nameOfCall(messages, turn, id)} ${id}`);
            }
        }
    });

    let unpaired = 0;
    const opening = new Map<number, Block[]>(); // first message of a user turn -> blocks to put first
    const insertAfter = new Map<number, Block[]>(); // last message of an assistant turn -> new user message
    turns.forEach((turn, t) => {
        const list = answers.get(t);
        if (!list) return;
        const next = turns[t + 1];
        if (next?.role === "user") opening.set(next.members[0]!, list);
        else insertAfter.set(turn.members[turn.members.length - 1]!, list);
    });
    const out: WireMessage[] = [];
    messages.forEach((m, i) => {
        const first = opening.get(i);
        if (m.role === "user" && (first !== undefined || blocksOf(m).some(isResult))) {
            const rest = blocksOf(m).flatMap((b) => {
                if (!isResult(b)) return [b];
                if (taken.has(b)) return [];
                unpaired += 1;
                return textOfResult(b);
            });
            const content = [...(first ?? []), ...rest];
            if (content.length > 0) {
                const before = blocksOf(m);
                const same = Array.isArray(m.content) && content.length === before.length && content.every((b, k) => b === before[k]);
                out.push(same ? m : { ...m, content });
            }
        } else {
            out.push(m);
        }
        const extra = insertAfter.get(i);
        if (extra) out.push({ role: "user", content: extra });
    });
    return { messages: out as T[], moved, filled: filledCalls.length, filledCalls, unpaired };
}

export function repairAnthropicToolPairsLogged<T>(messages: T[], log: (level: string, msg: string) => void, sessionId: string): T[] {
    const r = repairAnthropicToolPairs(messages);
    if (r.messages !== messages) {
        log("warn", `[${sessionId}] [tool-pairs] outbound tool calls were not directly followed by their results: moved ${r.moved}, filled ${r.filled}, unpaired results kept as text ${r.unpaired}${r.filled > 0 ? `; no result: ${r.filledCalls.slice(0, 4).join(", ")}` : ""}`);
    }
    return r.messages;
}
