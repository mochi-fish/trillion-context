// Upstream answers 400 on every retry when a tool_use is not directly followed
// by its tool_result, so a wedged message leaves the conversation stuck.
import { test } from "node:test";
import assert from "node:assert/strict";
import { anthropicToCore, coreToAnthropic } from "acp-kernel/wire";
import { repairAnthropicToolPairs } from "../src/anthropic-tool-pairs.js";
import { createAnthropicAdapter } from "../src/loop/adapter-anthropic.js";

type Msg = Record<string, any>;
const use = (...ids: string[]): Msg => ({ role: "assistant", content: ids.map((id) => ({ type: "tool_use", id, name: "read", input: { id } })) });
const res = (id: string, content: unknown = `out ${id}`) => ({ type: "tool_result", tool_use_id: id, content });
const text = (t: string) => ({ type: "text", text: t });
const user = (...content: unknown[]): Msg => ({ role: "user", content });
const asst = (t: string): Msg => ({ role: "assistant", content: [text(t)] });

/** What the upstream checks. */
function assertSound(msgs: Msg[]): void {
    const turns: { role: string; blocks: any[] }[] = [];
    for (const m of msgs) {
        const blocks = typeof m.content === "string" ? [text(m.content)] : m.content;
        const last = turns[turns.length - 1];
        if (m.role === "system" && blocks.length === 0) continue;
        if (last?.role === m.role) last!.blocks.push(...blocks);
        else turns.push({ role: m.role, blocks: [...blocks] });
    }
    turns.forEach((t, i) => {
        const calls = t.role === "assistant" ? t.blocks.filter((b) => b.type === "tool_use").map((b) => b.id) : [];
        const next = turns[i + 1]?.blocks ?? [];
        const stop = next.findIndex((b) => b.type !== "tool_result");
        const leading = next.slice(0, stop < 0 ? undefined : stop).map((b) => b.tool_use_id);
        for (const id of calls) assert.ok(leading.includes(id), `tool_use ${id} not directly answered`);
        const open = i > 0 && turns[i - 1]!.role === "assistant" ? turns[i - 1]!.blocks.filter((b) => b.type === "tool_use").map((b) => b.id) : [];
        if (t.role === "user") for (const b of t.blocks) if (b.type === "tool_result") assert.ok(open.includes(b.tool_use_id), `stray result ${b.tool_use_id}`);
    });
}

test("a sound body is returned as the same array", () => {
    const msgs = [user(text("q")), use("a", "b"), user(res("a")), user(res("b"), text("more")), asst("x"), use("c"), { role: "system", content: [], output_config: { effort: "low" } }, user(res("c"))];
    assert.equal(repairAnthropicToolPairs(msgs).messages, msgs);
});

test("a text before the result in the same turn moves behind it", () => {
    for (const msgs of [
        [user(text("q")), use("a"), user(text("steer"), res("a")), asst("x")],
        [user(text("q")), use("a"), user(text("steer")), user(res("a")), asst("x")],
        [user(text("q")), use("a"), { role: "user", content: "steer" }, user(res("a")), asst("x")],
    ]) {
        const out = repairAnthropicToolPairs(msgs).messages;
        assertSound(out);
        assert.deepEqual(out.flatMap((m) => m.content).filter((b: any) => b.type === "text").map((b: any) => b.text), ["q", "steer", "x"]);
    }
});

test("a result several turns later moves back to its call", () => {
    const r = repairAnthropicToolPairs([user(text("q")), use("a", "b"), user(res("b"), text("steer")), asst("x"), user(res("a"), text("tail")), asst("y")]);
    assertSound(r.messages);
    assert.deepEqual([r.moved, r.filled, r.unpaired], [1, 0, 0]);
    assert.deepEqual(r.messages[2]!.content, [res("b"), res("a"), text("steer")]);
    assert.deepEqual(r.messages[4]!.content, [text("tail")]);
});

test("a call followed by an assistant-less gap or a system message still gets its result", () => {
    const r = repairAnthropicToolPairs([user(text("q")), use("a"), { role: "system", content: "note" }, user(res("a")), asst("x")]);
    assertSound(r.messages);
    assert.equal(r.messages[2]!.role, "user");
    assert.equal(r.messages[3]!.role, "system");
});

test("missing halves: a placeholder answers the call, a stray result stays readable", () => {
    const r = repairAnthropicToolPairs([user(res("gone", [text("kept text")])), use("a"), user(text("steer")), use("b")]);
    assertSound(r.messages);
    assert.deepEqual([r.moved, r.filled, r.unpaired], [0, 2, 1]);
    assert.match(JSON.stringify(r.messages), /kept text/);
});

test("a reused call id keeps each pair's own result", () => {
    const r = repairAnthropicToolPairs([user(text("q")), use("a"), user(text("s"), res("a", "first")), use("a"), user(res("a", "second"))]);
    assertSound(r.messages);
    assert.equal(r.messages[2]!.content[0].content, "first");
    assert.equal(r.messages[4]!.content[0].content, "second");
});

test("the round-2 rebuild repairs a wedged system message too", () => {
    const body = { model: "m", messages: [user(text("q")), use("a"), { role: "system", content: "prompt changed" }, user(res("a")), asst("x"), user(text("next"))] };
    const { msgs } = anthropicToCore(body as never);
    assert.throws(() => assertSound(coreToAnthropic(msgs) as Msg[]), /not directly answered/);
    const adapter = createAnthropicAdapter(body);
    const out = adapter.buildRequest(msgs, "sys", body) as { messages: Msg[] };
    assertSound(out.messages);
});
