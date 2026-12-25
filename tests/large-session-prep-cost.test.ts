// Per-request work that used to scale with the whole history although its
// result only depends on part of it. Each pin compares against the full
// computation, so the shortcut cannot drift from the answer it replaces.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { mock } from "node:test";
import { neutralTurnCanonical, neutralTurns } from "../src/affinity-neutral.ts";
import { _setInvariantJudgeForTest, maybeRunInvariantJudge, type JudgeVerdict } from "../src/invariant-judge.ts";
import { PrefixAffinityResolver } from "../src/prefix-affinity.ts";

const pad = " and the surrounding context is long enough to count";
const anthropic = (n: number): unknown[] => Array.from({ length: n }, (_, i) => [
    { role: "user", content: [{ type: "text", text: `question ${i}${pad}` }] },
    { role: "assistant", content: [{ type: "thinking", thinking: `hm ${i}` }, { type: "text", text: `calling ${i}` }] },
    { role: "assistant", content: [{ type: "tool_use", id: `t${i}`, name: "read", input: { path: `f${i}`, a: 1 } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: `t${i}`, content: [{ type: "text", text: `out ${i}${pad}` }] }, { type: "text", text: `also ${i}` }] },
]).flat();
const tails: Record<string, unknown[]> = {
    "user text": [],
    "assistant run": [{ role: "assistant", content: "part one" }, { role: "assistant", content: [{ type: "text", text: "part two" }] }],
    "tool call": [{ role: "assistant", content: null, tool_calls: [{ function: { name: "ls", arguments: "{\"b\":1,\"a\":2}" } }] }],
    "tool result": [{ role: "tool", tool_call_id: "x", content: "done" }],
    "function call": [{ type: "function_call", name: "ls", arguments: "{}" }],
    "google parts": [{ role: "model", parts: [{ text: "hi" }, { functionCall: { name: "ls", args: {} } }] }],
    "dropped marker": [{ role: "user", content: "[model changed: x]" }],
    "raw": [null],
};

for (const [name, tail] of Object.entries(tails)) {
    test(`tailFragsOnly keeps the turns and the last turn's frags (${name})`, () => {
        const messages = [...anthropic(5), ...tail];
        const full = neutralTurns(messages);
        const lean = neutralTurns(messages, { tailFragsOnly: true });
        assert.deepEqual(lean.at(-1), full.at(-1));
        assert.deepEqual(lean.slice(0, -1), full.slice(0, -1).map(({ frags: _frags, ...turn }) => turn));
    });
}

test("chainFingerprint item hashes are the last 128 of the full list", () => {
    const messages = anthropic(100);
    const turns = neutralTurns(messages);
    assert.ok(turns.length > 128);
    const fp = new PrefixAffinityResolver().chainFingerprint(messages)!;
    const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
    assert.equal(fp.depth, turns.length);
    assert.deepEqual(fp.itemHashes, turns.map((t) => sha(`v2i\u0000${neutralTurnCanonical(t)}`)).slice(-128));
    assert.equal(fp.tailHash, turns.reduce((prev, t) => sha(`${prev}\u0000${neutralTurnCanonical(t)}`), "v2"));
    assert.deepEqual(fp.tailFrags, turns.at(-1)!.frags);
});

test("the invariant judge waits on a large body only, and still reports the violation", () => {
    mock.timers.enable({ apis: ["setTimeout"] });
    const verdicts: JudgeVerdict[] = [];
    _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
    try {
        const judge = (sent: string): void => maybeRunInvariantJudge({
            originalMessages: [{ id: "a", role: "user", contentType: "text", text: `original ${sent.length}` }],
            body: JSON.stringify({ messages: [{ role: "user", content: sent }] }),
            protocol: "openai",
        } as Parameters<typeof maybeRunInvariantJudge>[0]);
        judge("rewritten");
        assert.equal(verdicts.length, 1, "small body is judged inline");
        judge("rewritten".repeat(200_000));
        assert.equal(verdicts.length, 1, "large body does not hold up the send");
        mock.timers.tick(1_000);
        assert.equal(verdicts.length, 2);
        assert.equal(verdicts[1]!.ok, false);
    } finally {
        _setInvariantJudgeForTest(false);
        mock.timers.reset();
    }
});
