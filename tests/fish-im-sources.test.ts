import { test } from "node:test";
import { createHash } from "node:crypto";
import { anchorImQuotes, imSendEvidence } from "../src/fish/im-sources.ts";
import assert from "node:assert/strict";
import { assignRefs, createCore, defaultConfig, type CoreMessage } from "acp-kernel";
import { createSession } from "../src/session.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { fishRowSource } from "../src/fish/store-readers.ts";
import { applyRanges } from "../src/stream.ts";

const chat = "qq:private:10000";
const phrase = "两句我都念了一遍，定了，用我写的那句。";
const summary = `配乐排在后面。我发「${phrase}」`;
const sent = `已发到 ${chat}。`;

function fold(pack: string, receipt = sent, repeated = false) {
    const session = createSession("im-source");
    session.meta.activePack = pack;
    const messages: CoreMessage[] = [
        { id: "intro", role: "user", contentType: "text", text: "前文".repeat(500) + (repeated ? phrase : "") },
        { id: "out", role: "assistant", contentType: "tool-call", toolName: "im_send", toolCallId: "a", text: JSON.stringify({ chat, text_zh_cn: phrase, text_ja_jp: "" }) },
        { id: "ack", role: "tool", contentType: "tool-result", toolName: "im_send", toolCallId: "a", text: receipt },
        { id: "next", role: "user", contentType: "text", text: "后文" },
    ];
    const original = structuredClone(messages);
    session.state.messageRefs = assignRefs(messages, { existing: session.state.messageRefs, nextIndex: 0 }).map;
    const config = defaultConfig(200000, { preserveRecentMessages: 0, preserveRecentTokens: 0, isToolProtected: () => false });
    config.compress.minCompressRange = 0;
    config.compress.minSummaryLength = 0;
    const args = { content: [{ startId: "m00001", endId: "m00003", summary }] };
    const result = applyRanges(parseCompressInput(args), { core: createCore(), session, config, messages, log() {} });
    assert.match(result.text, /^\[Compressed /);
    assert.deepEqual(messages, original);
    return session.state.blocks[0]!.summary;
}

test("fish compress anchors a quoted confirmed im_send at the call, not the receipt", () => {
    assert.equal(fold("fish"), summary + "（m00002）");
    assert.equal(fold("companion", sent + "分成 2 条发的。"), summary + "（m00002）");
    assert.equal(fold("fish", sent + "分成 2 条发的。想配张表情包就接着发；没别的要发就停，不用再写什么。"), summary + "（m00002）");
    assert.equal(fold("fish", sent + "说完了就直接停，不用再写什么。"), summary + "（m00002）");
    assert.equal(fold("default"), summary);
});

test("a draft, another chat, a rewritten message or ambiguous speaker cannot prove the quote", () => {
    for (const receipt of [
        "等待放行", "已发到 qq:group:20000。", sent + "发出去的是：「换过的话」。",
        "交给兔看了，还没发出去（教学模式开着，这条是 t-1206-2358）。兔放行了就照你写的发到 " + chat + "；兔有别的写法会另外告诉你，不用等。",
    ]) {
        assert.equal(fold("fish", receipt), summary);
    }
    assert.equal(fold("fish", sent, true), summary);
});

test("an immediate self echo can corroborate a sent quote, never a competing speaker or a later turn", () => {
    const rows: CoreMessage[] = [
        { id: "c", role: "assistant", contentType: "tool-call", toolName: "im_send", toolCallId: "a", text: JSON.stringify({ chat, text: phrase + "\n我还画了一张。" }) },
        { id: "a", role: "tool", contentType: "tool-result", toolCallId: "a", text: sent },
        { id: "r", role: "assistant", contentType: "reasoning" },
        { id: "echo", role: "assistant", contentType: "text", text: "刚说的「" + phrase + "」" },
    ];
    const mark = () => anchorImQuotes(summary, rows.map(m => m.id), new Map(rows.map(m => [m.id, m])),
        assignRefs(rows, { existing: { byRaw: {}, byRef: {} }, nextIndex: 0 }).map, null);
    assert.equal(mark(), summary + "（亦见已发 m00001）");
    rows[3]!.role = "user";
    assert.equal(mark(), summary);
    rows[3]!.role = "assistant";
    rows.splice(3, 0, { id: "next", role: "user", contentType: "text", text: "然后呢" });
    assert.equal(mark(), summary);
});

test("the first bridge acknowledged only the exact chat and sent trimmed text", () => {
    const call: CoreMessage = { id: "out", role: "assistant", contentType: "tool-call", toolName: "im_send", toolCallId: "a", text: JSON.stringify({ chat, text: " " + phrase + "\n" }) };
    const ack: CoreMessage = { id: "ack", role: "tool", contentType: "tool-result", toolName: "im_send", toolCallId: "a", text: `已发到 ${chat}` };
    const refs = assignRefs([call, ack], { existing: { byRaw: {}, byRef: {} }, nextIndex: 0 }).map;
    assert.deepEqual(imSendEvidence([call, ack], refs, null).get("m00001"), { text: phrase, status: "sent", ack });
    for (const suffix of ["0", "。发出去的是：「另一句」。"]) {
        assert.equal(imSendEvidence([call, { ...ack, text: ack.text + suffix }], refs, null).size, 0);
    }
    const modern = { ...call, text: JSON.stringify({ chat, text_zh_cn: phrase, text_ja_jp: "別の形式" }) };
    assert.equal(imSendEvidence([modern, ack], refs, null).size, 0);
});

test("stale, ambiguous and withdrawn deliveries never certify a draft", () => {
    const call: CoreMessage = { id: "out", role: "assistant", contentType: "tool-call", toolName: "im_send", toolCallId: "a", text: JSON.stringify({ chat, text: phrase }) };
    const ack: CoreMessage = { id: "ack", role: "tool", contentType: "tool-result", toolName: "im_send", toolCallId: "a", text: sent };
    const refs = { byRaw: { out: "m00001", ack: "m00002" }, byRef: { m00001: "out", m00002: "ack" } };
    for (const rows of [[ack, call], [call, ack, ack], [call, call, ack], [call, { ...ack, toolCallId: "other" }]]) {
        assert.equal(imSendEvidence(rows, refs, null).size, 0);
    }
    const mixed = { ...call, text: JSON.stringify({ chat, text: phrase, text_zh_cn: "另一句" }) };
    assert.equal(imSendEvidence([mixed, ack], refs, null).size, 0);
    const withdrawn = {
        filePath: "", size: 1, refs: new Set<string>(), refNums: new Set<number>(), rawIds: new Set<string>(), sourceMsgIds: new Set<string>(), markers: [],
        sha256s: new Set([createHash("sha256").update(phrase).digest("hex")]),
    };
    assert.equal(imSendEvidence([call, ack], refs, withdrawn).size, 0);
    const padded = { ...call, text: JSON.stringify({ chat, text: " " + phrase }) };
    assert.equal(imSendEvidence([padded, { ...ack, text: `已发到 ${chat}` }], refs, withdrawn).size, 0);
    refs.byRef.m00002 = "superseded";
    assert.equal(imSendEvidence([call, ack], refs, null).size, 0);
});

test("paged decompress retains im_send and its receipt labels after both rows leave the live window", (t) => {
    const session = createSession("im-restore");
    session.meta.activePack = "fish";
    const messages: CoreMessage[] = [
        { id: "out", role: "assistant", contentType: "tool-call", toolName: "im_send", toolCallId: "a", text: JSON.stringify({ chat, text: phrase }) },
        { id: "ack", role: "tool", contentType: "tool-result", toolName: "im_send", toolCallId: "a", text: sent },
    ];
    session.state.messageRefs = assignRefs(messages, { existing: session.state.messageRefs, nextIndex: 0 }).map;
    session.state.blocks = [{
        blockId: "b1", tier: 1, active: true, runId: "run_1", topic: "配乐", summary,
        effectiveMessageIds: ["out", "ack"], directMessageIds: ["out", "ack"], directBlockIds: [],
        compressedTokens: 30, createdAt: Date.now(), survivedCount: 1, generation: "young",
    }];
    t.mock.method(fishRowSource, "byRefRange", () => messages.map((m, i) => ({
        seq: i + 1, refNum: i + 1, role: m.role, kind: m.contentType, content: JSON.stringify(m), retired: false,
    })));
    const ctx = { session, config: defaultConfig(200000), core: createCore(), log() {} };
    const page = (live: CoreMessage[]) => resolveDecompress({ blockId: "b1", offset: 0, limit: 2 }, { ...ctx, messages: live }).text;
    const live = page(messages);
    assert.match(live, /\[m00001\] assistant tool_call im_send/);
    assert.match(live, /\[m00002\] tool_result im_send/);
    assert.equal(page([]), live);
});
