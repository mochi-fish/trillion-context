// #2042 regression: stripKernelSummaries used to rescan the full post-kernel
// history once PER active block (O(B×N)) while looking up each block's carrier
// evidence. The fix indexes the evidence in a single pass. These tests pin the
// OLD semantics byte-for-byte (carrier hit/miss per branch, fail-safe
// directions, preflight/inactive handling, order preservation) plus two
// deterministic complexity probes: no per-block full scan, and each
// compress call's args parsed at most once.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, type CompressionBlock, type CompressionState } from "acp-kernel";
import type { TrillionMessage } from "acp-kernel/wire";
import { summaryFingerprintLine } from "../src/stream.ts";
import { stripKernelSummaries } from "../src/server.ts";

function msg(partial: Partial<TrillionMessage> & { id: string }): TrillionMessage {
    return { role: "user", contentType: "text", text: "x", ...partial } as TrillionMessage;
}
const summary = (blockId: string): TrillionMessage => msg({ id: `acp_summary_${blockId}`, role: "system", text: "summary" });
const tail = (n: string | number): TrillionMessage => msg({ id: `u${n}`, text: "tail" });
const toolCall = (toolCallId: string, toolName: string, args?: string): TrillionMessage =>
    msg({ id: `tc_${toolCallId}`, role: "assistant", contentType: "tool-call", toolCallId, toolName, ...(args !== undefined ? { text: args } : {}) });

function stateWith(blocks: Array<Partial<CompressionBlock>>): CompressionState {
    const s = createInitialState();
    s.blocks = blocks.map((b, i) => ({ blockId: `b${i}`, ...b }) as CompressionBlock);
    return s;
}
const ids = (msgs: TrillionMessage[]): string[] => msgs.map((m) => m.id);

test("plain block: carrier tool call present -> summary stripped", () => {
    const messages = [summary("b0"), toolCall("proxy_call_b0", "bash"), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "b0", active: true, compressCallId: "proxy_call_b0" }]));
    assert.deepEqual(ids(out), ["tc_proxy_call_b0", "u0"]);
});

test("plain block: no carrier -> fallback summary kept", () => {
    const messages = [summary("b0"), toolCall("other_call", "bash"), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "b0", active: true, compressCallId: "proxy_call_b0" }]));
    assert.deepEqual(ids(out), ids(messages));
});

test("plain block match ignores tool name (old semantics: any tool-call id)", () => {
    const messages = [summary("b0"), toolCall("proxy_call_b0", "compress", '{"content":[]}'), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "b0", active: true, compressCallId: "proxy_call_b0" }]));
    assert.deepEqual(ids(out), ["tc_proxy_call_b0", "u0"]);
});

test("non-tool-call message carrying the same toolCallId does not count", () => {
    const messages = [summary("b0"), msg({ id: "x1", role: "user", contentType: "text", toolCallId: "proxy_call_b0" }), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "b0", active: true, compressCallId: "proxy_call_b0" }]));
    assert.deepEqual(ids(out), ids(messages));
});

test("plugin block: exact range match via flat args -> stripped", () => {
    const messages = [summary("pb0"), toolCall("c1", "compress", '{"startId":"m1","endId":"m9"}'), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "pb0", active: true, compressCallId: "plugin_1", startRef: "m1", endRef: "m9" }]));
    assert.deepEqual(ids(out), ["tc_c1", "u0"]);
});

test("plugin block: exact range match via content array -> stripped", () => {
    const messages = [summary("pb0"), toolCall("c1", "compress", '{"content":[{"startId":"m1","endId":"m9"}]}'), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "pb0", active: true, compressCallId: "plugin_1", startRef: "m1", endRef: "m9" }]));
    assert.deepEqual(ids(out), ["tc_c1", "u0"]);
});

test("line-form plugin batch: remove only summaries fully carried by the visible call and receipt", () => {
    const footer = "[image index\nimage 1, see storage]";
    const draft = "Notes from the walk.";
    const spoken = "She said 「I will bring tea」.";
    const cited = "She said 「I will bring tea」（m00007）.";
    const content = `m00001..m00005 walk\n${draft}\nm00006..m00008 tea\n${spoken}`;
    const call = toolCall("native", "compress", JSON.stringify({ content }));
    const full = `${draft}\n\n${footer}`;
    const state = stateWith([
        { blockId: "b1", active: true, compressCallId: "plugin_1", startRef: "m00001", endRef: "m00005", topic: "walk", summary: full },
        { blockId: "b2", active: true, compressCallId: "plugin_1", startRef: "m00006", endRef: "m00008", topic: "tea", summary: cited },
    ]);
    const receipt = msg({ id: "ack", role: "tool", contentType: "tool-result", toolCallId: "native",
        text: ["[Compressed two ranges]", summaryFingerprintLine("b1", full, null, draft), footer, summaryFingerprintLine("b2", cited)].join("\n") });
    const messages = [summary("b1"), summary("b2"), call, receipt];
    assert.deepEqual(stripKernelSummaries(messages, state), messages.slice(1));
    assert.equal(call.text, JSON.stringify({ content }));
    // The same title elsewhere in the batch is not this range's title.
    state.blocks[0]!.topic = "tea";
    assert.deepEqual(stripKernelSummaries(messages, state), messages);
    state.blocks[0]!.topic = "walk";
    const missing = [...messages.slice(0, -1), { ...receipt, text: receipt.text!.replace(footer, "") }];
    assert.deepEqual(stripKernelSummaries(missing, state), missing);
});

test("line-form plugin summary needs the exact range, text and its own successful receipt", () => {
    const text = "Talked about the ferry.";
    const state = stateWith([{ blockId: "b3", active: true, compressCallId: "plugin_1", startRef: "m00001", endRef: "m00003", summary: text }]);
    const call = toolCall("c", "compress", JSON.stringify({ content: `m00001..m00003\n${text}` }));
    const receipt = msg({ id: "ack", role: "tool", contentType: "tool-result", toolCallId: "c",
        text: "[Compressed one range]\n" + summaryFingerprintLine("b3", text) });
    const anchor = summary("b3");
    assert.deepEqual(stripKernelSummaries([anchor, call, receipt], state), [call, receipt]);
    for (const pair of [
        [call], [receipt, call], [call, { ...receipt, toolCallId: "other" }],
        [call, call, receipt], [call, receipt, receipt],
        [call, { ...receipt, toolIsError: true }],
        [call, receipt, { ...call, toolCallId: "second" }, { ...receipt, toolCallId: "second" }],
        [call, { ...receipt, text: receipt.text!.replace("[Compressed ", "[Compression FAILED: ") }],
        [call, { ...receipt, text: receipt.text!.replace("b3 ", "b30 ") }],
        [{ ...call, text: call.text!.replace("m00003", "m00004") }, receipt],
        [{ ...call, text: call.text!.replace("ferry", "train") }, receipt],
    ]) {
        const view = [anchor, ...pair];
        assert.deepEqual(stripKernelSummaries(view, state), view);
    }
    // A different topic or a newly known coverage window is unique to
    // the anchor until the visible pair carries that metadata too.
    const block = state.blocks[0]!;
    block.topic = "different crossing";
    assert.deepEqual(stripKernelSummaries([anchor, call, receipt], state), [anchor, call, receipt]);
    delete block.topic;
    block.effectiveMessageIds = ["source"];
    state.tsStamps = { source: 1700000000000 };
    assert.deepEqual(stripKernelSummaries([anchor, call, receipt], state), [anchor, call, receipt]);
    receipt.text = "[Compressed one range]\n" + summaryFingerprintLine("b3", text, { startTs: state.tsStamps.source!, endTs: state.tsStamps.source! });
    assert.deepEqual(stripKernelSummaries([anchor, call, receipt], state), [call, receipt]);
});

test("plugin block: range mismatch -> anchor kept", () => {
    const messages = [summary("pb0"), toolCall("c1", "compress", '{"startId":"m1","endId":"m8"}'), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "pb0", active: true, compressCallId: "plugin_1", startRef: "m1", endRef: "m9" }]));
    assert.deepEqual(ids(out), ids(messages));
});

test("plugin block: bad JSON args -> fail-safe keeps anchor", () => {
    const messages = [summary("pb0"), toolCall("c1", "compress", "{not json"), toolCall("c2", "compress", "null"), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "pb0", active: true, compressCallId: "plugin_1", startRef: "m1", endRef: "m9" }]));
    assert.deepEqual(ids(out), ids(messages));
});

test("plugin block: no compress call at all -> anchor kept", () => {
    const messages = [summary("pb0"), toolCall("c1", "bash"), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "pb0", active: true, compressCallId: "plugin_1", startRef: "m1", endRef: "m9" }]));
    assert.deepEqual(ids(out), ids(messages));
});

test("legacy plugin block without refs: any compress call present -> stripped (even unparseable)", () => {
    const withCall = [summary("lb0"), toolCall("c1", "compress", "{bad"), tail(0)];
    assert.deepEqual(
        ids(stripKernelSummaries(withCall, stateWith([{ blockId: "lb0", active: true, compressCallId: "plugin_1" }])),
    ), ["tc_c1", "u0"]);
    const withoutCall = [summary("lb0"), toolCall("c1", "bash"), tail(0)];
    assert.deepEqual(
        ids(stripKernelSummaries(withoutCall, stateWith([{ blockId: "lb0", active: true, compressCallId: "plugin_1" }])),
    ), ids(withoutCall));
});

test("preflight block (no compressCallId) always keeps its anchor", () => {
    const messages = [summary("pf0"), toolCall("proxy_call_pf0", "bash"), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "pf0", active: true }]));
    assert.deepEqual(ids(out), ids(messages));
});

test("inactive block keeps its anchor even when its carrier rides along", () => {
    const messages = [summary("in0"), toolCall("proxy_call_in0", "bash"), tail(0)];
    const out = stripKernelSummaries(messages, stateWith([{ blockId: "in0", active: false, compressCallId: "proxy_call_in0" }]));
    assert.deepEqual(ids(out), ids(messages));
});

test("mixed branches: only blocks with carriers are stripped, order preserved", () => {
    const messages = [
        summary("p_hit"), summary("p_miss"), summary("pl_hit"), summary("pl_bad"),
        toolCall("proxy_call_p_hit", "bash"),
        toolCall("c1", "compress", '{"content":[{"startId":"m1","endId":"m2"},{"startId":"m3","endId":"m4"}]}'),
        toolCall("c2", "compress", "{bad json"),
        tail(0),
    ];
    const state = stateWith([
        { blockId: "p_hit", active: true, compressCallId: "proxy_call_p_hit" },
        { blockId: "p_miss", active: true, compressCallId: "proxy_call_gone" },
        { blockId: "pl_hit", active: true, compressCallId: "plugin_1", startRef: "m3", endRef: "m4" },
        { blockId: "pl_bad", active: true, compressCallId: "plugin_2", startRef: "m5", endRef: "m6" },
    ]);
    const out = stripKernelSummaries(messages, state);
    assert.deepEqual(ids(out), ["acp_summary_p_miss", "acp_summary_pl_bad", "tc_proxy_call_p_hit", "tc_c1", "tc_c2", "u0"]);
});

test("one content array serving two plugin blocks parses the args exactly once", () => {
    const messages = [
        summary("a0"), summary("a1"),
        toolCall("c1", "compress", '{"content":[{"startId":"m1","endId":"m2"},{"startId":"m3","endId":"m4"}]}'),
        tail(0),
    ];
    const state = stateWith([
        { blockId: "a0", active: true, compressCallId: "plugin_1", startRef: "m1", endRef: "m2" },
        { blockId: "a1", active: true, compressCallId: "plugin_2", startRef: "m3", endRef: "m4" },
    ]);
    let parses = 0;
    const origParse = JSON.parse.bind(JSON);
    JSON.parse = ((text: string, reviver?: (key: string, value: unknown) => unknown) => { parses++; return origParse(text, reviver); }) as typeof JSON.parse;
    try {
        assert.deepEqual(ids(stripKernelSummaries(messages, state)), ["tc_c1", "u0"]);
    } finally {
        JSON.parse = origParse as typeof JSON.parse;
    }
    assert.equal(parses, 1);
});

// Deterministic complexity probes (no timing thresholds): instrument element
// accesses through a Proxy and prove the scan cost is O(N+B), not O(B×N).
function instrument(messages: TrillionMessage[]) {
    const stats = { visits: 0, someCalls: 0 };
    const view: TrillionMessage[] = new Proxy(messages, {
        get(target, prop, receiver) {
            if (prop === Symbol.iterator) {
                return () => {
                    const it = (target as Iterable<TrillionMessage>)[Symbol.iterator]();
                    return { next: () => { stats.visits++; return it.next(); } };
                };
            }
            if (prop === "some") {
                return (cb: (m: TrillionMessage) => boolean) => { stats.someCalls++; return messages.some(cb); };
            }
            const v = Reflect.get(target, prop, receiver);
            return typeof v === "function" ? v.bind(target) : v;
        },
    });
    return { view, stats };
}

for (const B of [250, 500]) {
    test(`no-carrier fixture: ${B} blocks x ${4 * B} messages stay linear (both branches)`, () => {
        for (const mode of ["plain", "plugin"] as const) {
            const state = createInitialState();
            const messages: TrillionMessage[] = [];
            for (let i = 0; i < B; i++) {
                const callId = mode === "plain" ? `proxy_call_${i}` : `plugin_${i}`;
                state.blocks.push(mode === "plain"
                    ? { blockId: `b${i}`, active: true, compressCallId: callId } as CompressionBlock
                    : { blockId: `b${i}`, active: true, compressCallId: callId, startRef: `m${i}a`, endRef: `m${i}b` } as CompressionBlock);
                messages.push(summary(`b${i}`));
                for (let j = 0; j < 3; j++) messages.push(tail(`${i}_${j}`));
            }
            const { view, stats } = instrument(messages);
            const out = stripKernelSummaries(view, state);
            assert.deepEqual(out, messages.slice());
            assert.equal(stats.someCalls, 0);
            // old code: B*N + N element touches (>= 251,000 at B=250).
            // one index pass is N+1 (terminal next counted); allow generous slack.
            assert.ok(stats.visits <= 2 * messages.length + 4 * B, `visits=${stats.visits} exceeds O(N+B) bound`);
        }
    });
}
