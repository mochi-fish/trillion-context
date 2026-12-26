// Re-anchoring after a model switch must not hand a block's place to the tool
// message next to it. Field case: two folds started right after a compress
// receipt; on the other model's wire their first (reasoning) cell was gone and
// the receipt had a new id, so "one cell missing, one cell free between the
// same neighbours" folded the receipt under a block it was never in, and its
// call stayed on the wire without a result.
import assert from "node:assert/strict";
import test from "node:test";
import type { CoreMessage } from "acp-kernel";
import { canonicalTextOf, normalizedIdentity, normalizedIdentityNoToolCallId, planReconciliation, positionalFingerprint, wordBagDigest, type FoldAnchor } from "../src/fold-reconcile.ts";
import { simhashHex } from "../src/affinity-simhash.ts";

const msg = (id: string, role: string, contentType: string, text: string, tool?: [id: string, name: string]): CoreMessage =>
    ({ id, role, contentType, text, ...(tool ? { toolCallId: tool[0], toolName: tool[1] } : {}) }) as CoreMessage;

function anchorOf(m: CoreMessage): FoldAnchor {
    const a: FoldAnchor = { n: normalizedIdentity(m), r: m.role, c: m.contentType, b: m.text?.length ?? 0 };
    if (m.toolCallId) Object.assign(a, { t: m.toolCallId, m: normalizedIdentityNoToolCallId(m) });
    if (m.text && m.contentType !== "reasoning") Object.assign(a, { sh: simhashHex(canonicalTextOf(m.text)), wh: wordBagDigest(canonicalTextOf(m.text)) });
    return a;
}

/** Four folds, each starting with the reasoning right after a compress receipt. */
function history(): { old: CoreMessage[]; covered: Set<string> } {
    const old = [msg("u0", "user", "text", "please look after the garden")];
    const covered = new Set<string>();
    for (let i = 0; i < 4; i++) {
        old.push(
            msg(`c${i}`, "assistant", "tool-call", `{"range":${i}}`, [`k${i}`, "compress"]),
            msg(`r${i}`, "tool", "tool-result", "[Compression no-op: nothing was folded]", [`k${i}`, "compress"]),
            msg(`t${i}`, "assistant", "reasoning", `private thought ${i}`),
            msg(`d${i}`, "assistant", "tool-call", `{"plant":${i}}`, [`w${i}`, "water"]),
            msg(`e${i}`, "tool", "tool-result", `plant number ${i} got its water and looks fine`, [`w${i}`, "water"]),
        );
        for (const id of [`t${i}`, `d${i}`, `e${i}`]) covered.add(id);
    }
    old.push(msg("u1", "user", "text", "thank you"));
    return { old, covered };
}

function plan(old: CoreMessage[], next: CoreMessage[], covered: Set<string>) {
    const order = old.map((m) => m.id);
    const anchors = Object.fromEntries(old.filter((m) => covered.has(m.id)).map((m) => [m.id, anchorOf(m)]));
    return planReconciliation(order, anchors, next, covered, { ids: order, canon: old.map(positionalFingerprint) });
}

test("a reasoning cell that vanished does not become the compress receipt before it", () => {
    const { old, covered } = history();
    const next = old.filter((m) => m.contentType !== "reasoning").map((m) => m.toolName === "compress" && m.contentType === "tool-result" ? { ...m, id: `${m.id}new`, text: `{"output":"${m.text}"}` } : m);
    const { claims, unmatched } = plan(old, next, covered);
    assert.deepEqual([...claims.values()].flat(), [], "nobody takes the place of the vanished cells");
    assert.deepEqual(unmatched, ["t0", "t1", "t2", "t3"]);
});

test("a reasoning cell that vanished does not become the call or text at its index", () => {
    const { old, covered } = history();
    // same count, ids of the folded calls re-minted (claimable), reasoning replaced by an unrelated new call
    const next = old.map((m) => m.contentType === "reasoning" ? msg(`n${m.id}`, "assistant", "tool-call", "{}", [`new-${m.id}`, "compress"]) : covered.has(m.id) ? { ...m, id: `${m.id}new` } : m);
    const { claims } = plan(old, next, covered);
    for (const i of [0, 1, 2, 3]) {
        assert.equal(claims.get(`t${i}`), undefined);
        assert.deepEqual([claims.get(`d${i}`), claims.get(`e${i}`)], [[`d${i}new`], [`e${i}new`]], "the rest of the fold is found again");
    }
});

test("equal receipts of different calls are not swapped when the history shifts", () => {
    const old = [msg("u0", "user", "text", "start")];
    for (let i = 0; i < 6; i++) old.push(msg(`c${i}`, "assistant", "tool-call", "{}", [`k${i}`, "run"]), msg(`r${i}`, "tool", "tool-result", "ok", [`k${i}`, "run"]));
    const covered = new Set(["c1", "r1", "c2", "r2"]);
    // one pair is gone from the middle, one new pair is at the end, every id is re-minted
    const next = [...old.slice(0, 3), ...old.slice(5), msg("c9", "assistant", "tool-call", "{}", ["k9", "run"]), msg("r9", "tool", "tool-result", "ok", ["k9", "run"])].map((m) => ({ ...m, id: `${m.id}new` }));
    const { claims } = plan(old, next, covered);
    assert.deepEqual([claims.get("c2"), claims.get("r2")], [["c2new"], ["r2new"]]);
});
