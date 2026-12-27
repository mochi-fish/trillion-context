/**
 * #4313: the compress-receipt fingerprint line carries the covered time
 * range when — and ONLY when — every covered message carries a persisted
 * first-sight stamp. Assertions are exact-string: the line is a pure
 * function of (block, state) with no wall clock, so two calls on the same
 * input must be byte-identical (prefix-cache discipline).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { googleToCore } from "acp-kernel/wire";
import { reconcileFoldCoverage } from "../src/fold-reconcile.ts";
import { createSession } from "../src/session.ts";
import { createCore, defaultConfig, formatTagTime, type CompressionBlock, type CompressionState } from "acp-kernel";
import { summaryFingerprintLine, blockCoverageTimes } from "../src/stream.ts";

const T0 = 1760000000000; // fixed epochs; local formatting is delegated to formatTagTime
const T1 = 1760009999000;

function stubBlock(ids: string[]): CompressionBlock {
    return {
        blockId: "b1",
        runId: "r",
        tier: 1,
        summary: "S",
        directMessageIds: ids,
        effectiveMessageIds: ids,
        directBlockIds: [],
        compressedTokens: 10,
        createdAt: T1,
        survivedCount: 0,
        generation: "young",
        active: true,
        startRef: "m00002",
        endRef: "m00005",
    } as unknown as CompressionBlock;
}

function stubState(stamps?: Record<string, number>): CompressionState {
    return { messageRefs: { byRaw: {}, byRef: {} }, tsStamps: stamps } as unknown as CompressionState;
}

test("summaryFingerprintLine: pre-feature bytes without a range", () => {
    assert.equal(summaryFingerprintLine("b1", "S"), ' · b1 full summary 1ch · head "S" … tail "S"');
    // explicit null behaves like absent (same pre-feature shape)
    assert.equal(summaryFingerprintLine("b1", "S", null), ' · b1 full summary 1ch · head "S" … tail "S"');
});

test("summaryFingerprintLine: appends the local-time span; pure and byte-stable across calls", () => {
    const expected = ` · b1 full summary 1ch [${formatTagTime(T0)} – ${formatTagTime(T1)}] · head "S" … tail "S"`;
    const a = summaryFingerprintLine("b1", "S", { startTs: T0, endTs: T1 });
    const b = summaryFingerprintLine("b1", "S", { startTs: T0, endTs: T1 });
    assert.equal(a, expected, "appends ' [<local start> – <local end>]' after the fingerprint");
    assert.equal(a, b, "no wall-clock read: identical input ⇒ identical bytes");
});

test("blockCoverageTimes: min/max over stamped effective ids", () => {
    const state = stubState({ idA: T1, idB: T0 });
    assert.deepEqual(blockCoverageTimes(stubBlock(["idA", "idB"]), state), { startTs: T0, endTs: T1 });
});

test("blockCoverageTimes: null when any covered id has no stamp (never invent a range)", () => {
    const block = stubBlock(["idA", "idB"]);
    assert.equal(blockCoverageTimes(block, stubState({ idA: T0 })), null);
    assert.equal(blockCoverageTimes(block, stubState(undefined)), null);
});

test("re-anchoring a result preserves the receipt span without backdating a new raw id", () => {
    const history = (output: string) => googleToCore({ contents: [
        { role: "user", parts: [{ text: "start" }] },
        { role: "model", parts: [{ functionCall: { name: "check", id: "c", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "check", id: "c", response: { output } } }] },
        ...Array.from({ length: 9 }, (_, i) => ({ role: i % 2 ? "user" : "model", parts: [{ text: `turn ${i}` }] })),
    ] }).msgs;
    const core = createCore({ timestamps: "inbound" });
    const config = defaultConfig(100000);
    const session = createSession("replay");
    const before = history("details.receipt");
    session.state = core.processTurn({
        messages: before.map((m, i) => ({ ...m, ts: i < 3 ? T0 : T1 })),
        state: session.state, config, tokenCount: 100,
    }).state;
    const block = stubBlock(before.slice(1, 5).map(m => m.id));
    session.state.blocks.push(block);
    reconcileFoldCoverage(session, before, { mode: "repair" });
    const receipt = summaryFingerprintLine("b1", "S", blockCoverageTimes(block, session.state));

    const unknown = structuredClone(session);
    delete unknown.state.tsStamps![before[2].id];
    const rewrapped = history("details.\nreceipt");
    rewrapped[2].ts = T1;
    reconcileFoldCoverage(unknown, rewrapped, { mode: "repair" });
    const { state } = core.processTurn({ messages: rewrapped, state: unknown.state, config, tokenCount: 100 });
    assert.equal(blockCoverageTimes(state.blocks[0], state), null);

    for (const output of ["details.\nreceipt", "[image omitted]"]) {
        const after = history(output);
        const later = T1 + 86400000;
        after[2].ts = later;
        assert.equal(reconcileFoldCoverage(session, after, { mode: "repair" }).byTool, 1);
        const turn = core.processTurn({ messages: after, state: session.state, config, tokenCount: 100 });
        session.state = JSON.parse(JSON.stringify(turn.state));
        assert.equal(session.state.tsStamps?.[after[2].id], later);
        const range = blockCoverageTimes(session.state.blocks[0], session.state);
        assert.equal(summaryFingerprintLine("b1", "S", range), receipt);
        assert.ok(turn.messages.find(m => m.id === "acp_summary_b1")?.text?.includes(`[${formatTagTime(T0)} – ${formatTagTime(T1)}]`));
    }
});
