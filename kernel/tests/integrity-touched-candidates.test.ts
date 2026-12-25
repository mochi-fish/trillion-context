// computeIntegrityWithdrawals visits only the turns and pairs a unit touches.
// Compare it with a full scan over randomized histories and folds, including
// orphan results, duplicate call ids and covered (invisible) messages.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildIntegrityPre,
  computeIntegrityWithdrawals,
} from "../src/turn-integrity.js";
import type { CoreMessage } from "../src/types.js";

function rng(seed: number): () => number {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function history(rand: () => number, n: number): CoreMessage[] {
  const out: CoreMessage[] = [];
  for (let i = 0; i < n; i++) {
    const r = rand();
    const toolCallId = `t${Math.floor(rand() * (n / 3))}`;
    if (r < 0.2) out.push({ id: `m${i}`, role: "user", contentType: "text", text: "u" });
    else if (r < 0.45) out.push({ id: `m${i}`, role: "assistant", contentType: "reasoning", text: "r" });
    else if (r < 0.7) out.push({ id: `m${i}`, role: "assistant", contentType: "tool-call", toolCallId, text: "{}" });
    else if (r < 0.9) out.push({ id: `m${i}`, role: "tool", contentType: "tool-result", toolCallId, text: "o" });
    else out.push({ id: `m${i}`, role: "assistant", contentType: "text", text: "a" });
  }
  return out;
}

test("touched candidates give the same withdrawals as a full scan", () => {
  const rand = rng(42);
  let withdrew = 0;
  let turns = 0;
  for (let round = 0; round < 1500; round++) {
    const messages = history(rand, 40);
    const start = Math.floor(rand() * 40);
    const folded = new Set(
      messages
        .slice(start, start + 1 + Math.floor(rand() * 20))
        .filter(() => rand() > 0.15)
        .map((m) => m.id),
    );
    const invisible = new Set(
      messages.filter(() => rand() < 0.1).map((m) => m.id),
    );
    const pre = buildIntegrityPre(messages);
    // Every id mapped to every candidate = the full scan.
    const all = (length: number): Map<string, number[]> =>
      new Map(messages.map((m) => [m.id, Array.from({ length }, (_, i) => i)]));
    const fullScan = {
      ...pre,
      groupIndexesByMemberId: all(pre.groups.length),
      callIndexesByMemberId: all(pre.callMessages.length),
    };
    const actual = computeIntegrityWithdrawals(messages, folded, pre, invisible);
    assert.deepEqual(
      actual,
      computeIntegrityWithdrawals(messages, folded, fullScan, invisible),
    );
    if (actual.withdrawn.size > 0) withdrew++;
    turns += actual.splitTurnCount;
  }
  assert.ok(withdrew > 100 && turns > 50, "the random folds exercise both gates");
});
