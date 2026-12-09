// Stale-context guard (D): every summary-writing contract asks for the
// done-state of requests, reminders and scheduled tasks.
//
// The failure: a summary folded a reminder's handling without saying it was
// done; the raw reminder, still sitting between two summaries, looked open and
// was run again. Each contract the model writes summaries under now says:
// handled items get "handled, when"; an unhandled one stays an open objective
// with its scheduled time. Pinned per surface so a later rewrite of one text
// cannot drop the rule silently.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { HOW_TO_COMPRESS_RULES, LEAN_HOW_TO_COMPRESS, LEAN_HOW_TO_COMPRESS_TIMESTAMPED, TIER2_DISTILL_RULES, TIER3_CONDENSE_RULES, defaultPrompts } from "acp-kernel";
import { CHAT_HOW_TO_COMPRESS } from "../src/chat-pack.ts";

test("default tier-1 rules: handled with when, unhandled stays open with its time", () => {
    assert.match(HOW_TO_COMPRESS_RULES, /Done-state of requests, reminders and scheduled tasks — for each one in the range, record that it was handled and when/);
    assert.match(HOW_TO_COMPRESS_RULES, /One still unhandled stays in `Open objectives:` with its scheduled time\./);
    assert.equal(defaultPrompts.howToCompressRules, HOW_TO_COMPRESS_RULES, "the default prompts carry the same text");
});

test("tier 2 and tier 3 keep the done-state", () => {
    assert.match(TIER2_DISTILL_RULES, /one line per handled item saying it was handled and when/);
    assert.match(TIER3_CONDENSE_RULES, /handled reminders\/scheduled tasks \(handled, when\)/);
    assert.match(TIER3_CONDENSE_RULES, /with the scheduled time of an unhandled reminder or task/);
});

test("lean and chat contracts carry the done-state line; the timestamped lean variant too", () => {
    for (const text of [LEAN_HOW_TO_COMPRESS, LEAN_HOW_TO_COMPRESS_TIMESTAMPED, CHAT_HOW_TO_COMPRESS]) {
        assert.match(text, /- Done-state: mark each request, reminder or scheduled (task|plan) in the range handled, with when/);
    }
});

test("shipped fish pack: 办了几点 / 还开着带时刻, at every tier", () => {
    const pack = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "packs", "fish.json"), "utf8")) as { version: string; prompts: Record<string, string> };
    assert.equal(pack.version, "0.4.1");
    assert.match(pack.prompts.howToCompressRules!, /提醒、定时任务和托你办的事：办了的写「办了（几点，m 编号）」；还没办的写进「还开着」，带上它定的时刻。/);
    assert.match(pack.prompts.tier2DistillRules!, /提醒和定时任务办了的留一句「办了（几点）」。/);
    assert.match(pack.prompts.tier3CondenseRules!, /提醒和定时任务写明办了没有、几点。/);
});

// Stale-context guard (E): the compress tool tells the model that raw messages
// left between two summaries are older history. One sentence, on every
// declaration the proxy serves (OpenAI / Anthropic / Responses / Google
// shapes, the lean pack override, the external-summary rewrite, the fish
// pack's Chinese override).
const STALE_RAW = "Raw messages left between summaries are older history; check their time before acting on them.";

test("compress tool description carries the stale-raw sentence on every served shape", async () => {
    const k = await import("acp-kernel");
    assert.ok(k.COMPRESS_TOOL.description.endsWith(`Use when content is genuinely consumed. ${STALE_RAW}`));
    for (const t of [k.COMPRESS_TOOL_OPENAI.function, k.COMPRESS_TOOL_RESPONSES, k.COMPRESS_TOOL_GOOGLE]) {
        assert.equal(t.description, k.COMPRESS_TOOL.description);
    }
    assert.ok(k.leanPack.surface.toolPrompts?.compress?.description?.endsWith(STALE_RAW));
});

test("external-summary rewrite keeps the sentence; fish pack says it in Chinese", async () => {
    const { withExternalSummaryTools } = await import("../src/external-summary-surface.ts");
    const { ACP_TOOLS_OPENAI } = await import("acp-kernel");
    const adapted = withExternalSummaryTools(ACP_TOOLS_OPENAI, true) as Array<{ function?: { name?: string; description?: string } }>;
    const compress = adapted.find((t) => t.function?.name === "compress");
    assert.ok(compress?.function?.description?.includes(STALE_RAW));
    const pack = JSON.parse(readFileSync(path.join(import.meta.dirname, "..", "packs", "fish.json"), "utf8")) as { toolPrompts: { compress: { description: string } } };
    assert.ok(pack.toolPrompts.compress.description.endsWith("两段摘要中间留着没压的原消息是旧事，照着办之前先看它是什么时候的。"));
});
