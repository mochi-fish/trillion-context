// Stale-context guard (B): the compress receipt names raw runs left between
// two summary blocks when they hold user messages.
//
// The failure this pins: one compress call folds an older stretch, a later
// one folds a newer stretch, and the messages in between stay raw. A user
// message there (say an old scheduled reminder already handled) then reads
// like a fresh request. The receipt now says where the gap is, how big it is,
// which blocks it sits between, and how much older its newest user message is
// than the latest message — from stored stamps, never the wall clock.
import { test, before } from "node:test";
import assert from "node:assert/strict";
import type { CompressionState, CoreMessage } from "acp-kernel";
import { assignRefs, createCore, createInitialState, defaultConfig, emptyRefMap, summaryMessageId } from "acp-kernel";
import { parseCompressInput } from "../src/compress-tool.ts";
import { applyRanges, type RewriteCtx } from "../src/stream.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { describeRawIslands, findRawIslands, formatAge, type RawIsland } from "../src/raw-islands.ts";

before(() => _setStoreForTest(new SessionStore({ enabled: false })));

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 7, 23, 0, 0);

// 60 messages, user/assistant alternating, one minute apart — except that
// messages 0..27 happened a day earlier than 28..59. Message 24 is a
// reminder-shaped user message inside the stretch that will stay raw.
const MESSAGES: CoreMessage[] = Array.from({ length: 60 }, (_, i) => ({
    id: `raw${i}`,
    role: i % 2 ? "assistant" : "user",
    contentType: "text",
    text: i === 24 ? "[SCHEDULED REMINDER] water the plants at 08:00" : "lorem ipsum dolor sit amet conseq ".repeat(8) + i,
}));
const stampOf = (i: number): number => T0 + i * 60_000 + (i >= 28 ? 24 * HOUR : 0);

type Ctx = Omit<RewriteCtx, "log"> & { log: (m: string) => void };

function makeCtx(): Ctx {
    const state = createInitialState();
    state.messageRefs = assignRefs(MESSAGES, { existing: emptyRefMap(), nextIndex: 0 }).map;
    state.tsStamps = Object.fromEntries(MESSAGES.map((m, i) => [m.id, stampOf(i)]));
    return {
        core: createCore(),
        config: defaultConfig(200000, { preserveRecentMessages: 5, preserveRecentTokens: 0 }),
        messages: MESSAGES,
        session: {
            id: "raw-islands",
            meta: {},
            stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
            metadata: {},
            state,
            createdAt: 0,
            lastSeen: 0,
            blockContents: new Map(),
            inFlight: 0,
            persisted: false,
            pendingRetrievals: [],
        },
        log: () => {},
    };
}

function fold(ctx: Ctx, startId: string, endId: string, opts?: { loopTracking?: boolean }) {
    const parsed = parseCompressInput({ content: [{ startId, endId, summary: `Folded ${startId} to ${endId}: ` + "y".repeat(100) }] });
    const result = applyRanges(parsed, ctx, opts);
    assert.ok(result.outcome === "applied", `fold ${startId}-${endId} applied, got: ${result.text.slice(0, 200)}`);
    return result;
}

const ISLAND_LINE = /m00021–m00026 \(6 messages\) stays raw between (b\d+) and (b\d+) and holds 3 user messages, the newest from ~25 h before the latest one\. If it is history already handled, fold it too \(a \1–\2 range takes it in\); don't treat it as a new request\./;

test("two folds leaving a gap with user messages: the receipt names it", () => {
    const ctx = makeCtx();
    const first = fold(ctx, "m00001", "m00020");
    assert.equal(first.rawIslands, undefined, "one block, no gap between blocks yet");
    const second = fold(ctx, "m00027", "m00050");
    const m = ISLAND_LINE.exec(second.text);
    assert.ok(m, `receipt names the island:\n${second.text}`);
    assert.notEqual(m[1], m[2]);
    assert.equal(second.rawIslands?.length, 1);
    const island = second.rawIslands![0]!;
    assert.deepEqual(
        { ...island, before: "", after: "" },
        { startRef: "m00021", endRef: "m00026", count: 6, userCount: 3, before: "", after: "", newestUserAgeMs: stampOf(59) - stampOf(24) },
    );
});

test("the receipt line is the same on a rerun (stored stamps only)", () => {
    const a = makeCtx();
    fold(a, "m00001", "m00020");
    const lineA = ISLAND_LINE.exec(fold(a, "m00027", "m00050").text)?.[0];
    const b = makeCtx();
    fold(b, "m00001", "m00020");
    const lineB = ISLAND_LINE.exec(fold(b, "m00027", "m00050").text)?.[0];
    assert.ok(lineA);
    assert.equal(lineA, lineB);
});

test("bili's own folds (loopTracking:false) carry no island note", () => {
    const ctx = makeCtx();
    fold(ctx, "m00001", "m00020", { loopTracking: false });
    const second = fold(ctx, "m00027", "m00050", { loopTracking: false });
    assert.doesNotMatch(second.text, /stays raw between/);
    assert.equal(second.rawIslands, undefined);
});

test("folding the gap too clears the note", () => {
    const ctx = makeCtx();
    fold(ctx, "m00001", "m00020");
    fold(ctx, "m00027", "m00050");
    // Alone the gap is under the fold minimum; the block-to-block range the
    // receipt suggests takes it in.
    const third = fold(ctx, "b1", "b2");
    assert.doesNotMatch(third.text, /stays raw between/);
    assert.equal(third.rawIslands, undefined);
});

// ── findRawIslands on hand-built states ─────────────────────────────────────

function stateWith(blocks: Array<{ id: string; ids: string[] }>, msgs: CoreMessage[], stamps?: Record<string, number>): CompressionState {
    const state = createInitialState();
    state.messageRefs = assignRefs(msgs, { existing: emptyRefMap(), nextIndex: 0 }).map;
    if (stamps) state.tsStamps = stamps;
    state.blocks = blocks.map((b, i) => ({
        blockId: b.id,
        active: true,
        summary: "s",
        startRef: "",
        endRef: "",
        directMessageIds: b.ids,
        effectiveMessageIds: b.ids,
        createdAt: i,
    })) as unknown as CompressionState["blocks"];
    return state;
}

const mk = (id: string, role: CoreMessage["role"], contentType: CoreMessage["contentType"] = "text"): CoreMessage => ({ id, role, contentType, text: id });

test("a gap with only the model's messages and tool results is not reported", () => {
    const msgs = [mk("a", "user"), mk("b", "assistant"), mk("c", "assistant", "tool-call"), mk("d", "tool", "tool-result"), mk("e", "user", "tool-result"), mk("f", "user")];
    const state = stateWith([{ id: "b1", ids: ["a", "b"] }, { id: "b2", ids: ["f"] }], msgs);
    assert.deepEqual(findRawIslands(msgs, state), []);
});

test("raw messages inside one block's span are the kernel's exclusions, not an island", () => {
    const msgs = [mk("a", "user"), mk("b", "user"), mk("c", "user")];
    const state = stateWith([{ id: "b1", ids: ["a", "c"] }], msgs);
    assert.deepEqual(findRawIslands(msgs, state), []);
});

test("a raw tail after the last block is not an island", () => {
    const msgs = [mk("a", "user"), mk("b", "user"), mk("c", "user")];
    const state = stateWith([{ id: "b1", ids: ["a"] }], msgs);
    assert.deepEqual(findRawIslands(msgs, state), []);
});

test("a view with rendered summaries in place of folded messages reads the same", () => {
    const msgs = [mk("a", "user"), mk("b", "user"), mk("c", "user")];
    const state = stateWith([{ id: "b1", ids: ["x1"] }, { id: "b2", ids: ["x2"] }], [...msgs, mk("x1", "user"), mk("x2", "user")]);
    const view = [mk(summaryMessageId("b1"), "system"), mk("b", "user"), mk(summaryMessageId("b2"), "system"), mk("c", "user")];
    const islands = findRawIslands(view, state);
    assert.equal(islands.length, 1);
    assert.equal(islands[0]!.before, "b1");
    assert.equal(islands[0]!.after, "b2");
    assert.equal(islands[0]!.newestUserAgeMs, undefined, "no stamps, no age");
});

test("one unstamped user message voids the age (no understated age)", () => {
    const msgs = [mk("a", "user"), mk("b", "user"), mk("c", "user"), mk("d", "user")];
    const state = stateWith([{ id: "b1", ids: ["a"] }, { id: "b2", ids: ["d"] }], msgs, { a: 0, b: 1000, d: 5000 });
    assert.equal(findRawIslands(msgs, state)[0]!.newestUserAgeMs, undefined);
    state.tsStamps!["c"] = 2000;
    assert.equal(findRawIslands(msgs, state)[0]!.newestUserAgeMs, 3000);
});

// ── wording ─────────────────────────────────────────────────────────────────

const island = (over: Partial<RawIsland>): RawIsland => ({ startRef: "m00241", endRef: "m00252", count: 12, userCount: 1, before: "b7", after: "b8", newestUserAgeMs: 20 * HOUR, ...over });

test("one island: the suggested wording", () => {
    assert.equal(
        describeRawIslands([island({})]),
        "m00241–m00252 (12 messages) stays raw between b7 and b8 and holds a user message from ~20 h before the latest one. If it is history already handled, fold it too (a b7–b8 range takes it in); don't treat it as a new request.",
    );
    assert.equal(
        describeRawIslands([island({ newestUserAgeMs: undefined, userCount: 2 })]),
        "m00241–m00252 (12 messages) stays raw between b7 and b8 and holds 2 user messages. If it is history already handled, fold it too (a b7–b8 range takes it in); don't treat it as a new request.",
    );
    assert.equal(describeRawIslands([]), "");
});

test("several islands: two lines, capped list", () => {
    const many = [1, 2, 3, 4, 5].map((n) => island({ startRef: `m0000${n}`, endRef: `m0000${n}`, count: 1, before: `b${n}`, after: `b${n + 1}` }));
    const text = describeRawIslands(many);
    const lines = text.split("\n");
    assert.equal(lines.length, 2);
    assert.match(lines[0]!, /^5 raw runs stay between summaries and hold user messages: m00001 \(1 message, between b1 and b2, holds a user message from ~20 h before the latest one\); /);
    assert.match(lines[0]!, /; \+2 more\.$/);
    assert.equal(lines[1], "If they are history already handled, fold them too (a range from the block before to the block after takes each in); don't treat them as new requests.");
});

test("formatAge", () => {
    assert.equal(formatAge(20_000), "<1 min");
    assert.equal(formatAge(45 * 60_000), "~45 min");
    assert.equal(formatAge(20 * HOUR), "~20 h");
    assert.equal(formatAge(72 * HOUR), "~3 d");
});
