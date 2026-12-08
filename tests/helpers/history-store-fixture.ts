// History API v1 (mochi-fish/trillion-context#2): a small synthetic unified
// store for the store-source and endpoint tests. Every sentence is made up.
import { createHash } from "node:crypto";
import type { UnifiedStore } from "../../src/storage/store.ts";

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const mref = (n: number): string => `m${String(n).padStart(5, "0")}`;

export const DAY = 86_400_000;
export const T0 = Date.UTC(2026, 9, 1, 3, 0, 0);

export interface FixtureMsg {
    ref: number;
    role: "user" | "assistant" | "tool";
    kind?: "text" | "reasoning" | "tool-call" | "tool-result";
    text: string;
    /** First-sight stamp (kstate tsStamps + row ts); null = none. */
    at: number | null;
    toolName?: string;
}

interface FixtureBlock {
    id: string;
    tier: 1 | 2 | 3;
    refs: number[];
    topic: string;
    summary: string;
    active?: boolean;
    createdAt: number;
}

function rawIdOf(sessionId: string, ref: number): string {
    return `${sessionId}-raw-${ref}`;
}

export function seedSession(store: UnifiedStore, opts: { id: string; msgs: FixtureMsg[]; blocks: FixtureBlock[]; parentSessionId?: string; metadata?: Record<string, unknown>; updatedAt?: number }): void {
    const raw = (ref: number): string => rawIdOf(opts.id, ref);
    const seqOf = new Map<number, number>();
    opts.msgs.forEach((m, i) => seqOf.set(m.ref, i + 1));
    const tsStamps: Record<string, number> = {};
    for (const m of opts.msgs) if (m.at !== null) tsStamps[raw(m.ref)] = m.at;
    const messages = opts.msgs.map((m, i) => {
        const kind = m.kind ?? "text";
        const content = JSON.stringify({ id: raw(m.ref), role: m.role, contentType: kind, text: m.text, ...(m.toolName ? { toolName: m.toolName } : {}) });
        return { seq: i + 1, msgId: raw(m.ref), ref: mref(m.ref), refNum: m.ref, role: m.role, kind, content, ts: m.at };
    });
    const blocks = opts.blocks.map((b, ord) => {
        const ids = b.refs.map(raw);
        const lo = Math.min(...b.refs);
        const hi = Math.max(...b.refs);
        const payload = {
            blockId: b.id, runId: "run-1", tier: b.tier, topic: b.topic, summary: b.summary,
            directMessageIds: ids, effectiveMessageIds: ids, directBlockIds: [], compressedTokens: 10,
            createdAt: b.createdAt, survivedCount: 0, generation: "young", active: b.active !== false,
            startRef: mref(lo), endRef: mref(hi),
        };
        const view = JSON.stringify({ text: b.summary, count: ids.length });
        return {
            blockId: b.id, ord, startSeq: seqOf.get(lo) ?? 1, endSeq: seqOf.get(hi) ?? 1, startRef: lo, endRef: hi, tier: b.tier,
            summary: view, summaryHash: sha(view), one: null, oneHash: null, supersedesBlockId: null,
            active: b.active !== false, createdAt: b.createdAt, coveredHash: sha(JSON.stringify(ids)), payloadJson: JSON.stringify(payload),
        };
    });
    store.ingestSession({
        session: {
            sessionId: opts.id,
            parentSessionId: opts.parentSessionId ?? null,
            createdAt: T0,
            updatedAt: opts.updatedAt ?? T0 + 10 * DAY,
            nextBlockId: blocks.length + 1,
            nextRunId: 2,
            metaJson: "{}",
            statsJson: JSON.stringify({ requests: 3 }),
            metadataJson: JSON.stringify(opts.metadata ?? {}),
            kstateJson: JSON.stringify({ tsStamps }),
            tailJson: "{\"tailSeqs\":null,\"tailFolded\":false}",
            ccrJson: null,
        },
        blocks,
        deadRefs: [],
        refs: opts.msgs.map((m, ord) => ({ ord, rawId: raw(m.ref), ref: mref(m.ref), refNum: m.ref })),
        ccrEntries: [],
        messages,
    });
}

/** The standard data set. `tombstonesDir`: put on conv-a's runtime stamp. */
export function seedHistoryFixture(store: UnifiedStore, opts: { tombstonesDir?: string; archiveDir: string }): void {
    const D2 = T0 + 2 * DAY;
    seedSession(store, {
        id: "conv-a",
        metadata: opts.tombstonesDir ? { fishRuntime: { tombstonesDir: opts.tombstonesDir } } : {},
        msgs: [
            { ref: 1, role: "user", text: "周末去湖边露营吧，记得带蓝色帐篷", at: T0 },
            { ref: 2, role: "assistant", text: "好呀，我来准备睡袋和手电筒", at: T0 + 60_000 },
            { ref: 3, role: "assistant", kind: "reasoning", text: "PRIVATE-REASONING-SENTINEL", at: T0 + 61_000 },
            { ref: 4, role: "user", text: "天气预报说周六可能下雨", at: T0 + 120_000 },
            { ref: 5, role: "assistant", kind: "tool-call", toolName: "web_search", text: "{\"query\":\"湖边 天气\"}", at: T0 + 130_000 },
            { ref: 6, role: "tool", kind: "tool-result", toolName: "web_search", text: "周六小雨，周日放晴", at: T0 + 140_000 },
            { ref: 7, role: "user", text: "那就改到周日出发", at: D2 },
            { ref: 8, role: "assistant", text: "好的，周日早上八点集合", at: D2 + 60_000 },
            { ref: 9, role: "user", text: "火山口探险计划先别告诉别人", at: D2 + 120_000 },
            { ref: 10, role: "assistant", text: "收到，我们去湖边看日落", at: D2 + 180_000 },
            { ref: 11, role: "user", text: "notes about kayak paddles", at: null },
            { ref: 12, role: "user", text: "another note about canoe rental", at: null },
        ],
        blocks: [
            { id: "b1", tier: 1, refs: [1, 2, 3, 4, 5, 6], topic: "露营计划", summary: "约好周末去湖边露营；查了天气，周六小雨。", createdAt: T0 + 200_000 },
            { id: "b2", tier: 1, refs: [7, 8, 9, 10], topic: "改期", summary: "露营改到周日出发，早上八点集合。", createdAt: D2 + 200_000 },
            { id: "b3", tier: 1, refs: [11, 12], topic: "gear", summary: "Kayak paddles and canoe rental.", createdAt: T0 + 3 * DAY },
            { id: "b4", tier: 2, refs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], topic: "整体", summary: "湖边露营的全部安排", active: false, createdAt: T0 + 3 * DAY + 1 },
        ],
    });
    seedSession(store, {
        id: "conv-b",
        msgs: [
            { ref: 1, role: "user", text: "帐篷的防水涂层需要重新喷一遍", at: T0 + 5 * DAY },
            { ref: 2, role: "assistant", text: "我记下了，下次出发前处理帐篷", at: T0 + 5 * DAY + 60_000 },
        ],
        blocks: [{ id: "c1", tier: 1, refs: [1, 2], topic: "装备保养", summary: "防水涂层要重喷。", createdAt: T0 + 5 * DAY + 100_000 }],
    });
    // a sub-agent lane of conv-a: never served
    seedSession(store, {
        id: "conv-a|sub:0123abcd",
        parentSessionId: "conv-a",
        msgs: [{ ref: 1, role: "user", text: "帐篷 helper lane text", at: T0 + DAY }],
        blocks: [{ id: "s1", tier: 1, refs: [1], topic: "helper", summary: "帐篷 helper summary", createdAt: T0 + DAY }],
    });
    // a conversation derived from conv-a (resume): served as its own conversation
    seedSession(store, {
        id: "conv-d",
        parentSessionId: "conv-a",
        msgs: [{ ref: 1, role: "user", text: "继续上次的露营话题", at: T0 + 6 * DAY }],
        blocks: [{ id: "d1", tier: 1, refs: [1], topic: "继续", summary: "继续露营话题", createdAt: T0 + 6 * DAY }],
    });
    // archived: rows and blocks are gone
    seedSession(store, {
        id: "conv-z",
        msgs: [{ ref: 1, role: "user", text: "帐篷 archived text", at: T0 }],
        blocks: [{ id: "z1", tier: 1, refs: [1], topic: "old", summary: "archived", createdAt: T0 }],
    });
    const r = store.archiveSession("conv-z", { archiveDir: opts.archiveDir });
    if (!r.ok) throw new Error(`fixture: archive failed: ${r.reason ?? "?"}`);
}
