// A block's range can end between a compress call and its receipt. The kernel
// must not leave the lone call on the wire (strict upstreams answer 400 on
// every retry), and a fold whose call is hidden needs its summary rendered.
import { test } from "node:test";
import assert from "node:assert/strict";
import { prune } from "../src/prune.js";
import { createInitialState } from "../src/state.js";
import type { CompressionBlock, CompressionState, CoreMessage } from "../src/types.js";

const text = (id: string, role: CoreMessage["role"], body: string): CoreMessage => ({ id, role, contentType: "text", text: body });
const call = (id: string, toolCallId: string): CoreMessage => ({ id, role: "assistant", contentType: "tool-call", toolName: "compress", toolCallId, text: "{}" });
const receipt = (id: string, toolCallId: string): CoreMessage => ({ id, role: "tool", contentType: "tool-result", toolName: "compress", toolCallId, text: `done ${toolCallId}` });

const history: CoreMessage[] = [
  text("u0", "user", "hi"),
  text("a1", "assistant", "old work"),
  call("c1", "k1"),
  receipt("r1", "k1"),
  text("a2", "assistant", "later work"),
  text("u1", "user", "now"),
];

function folded(...blocks: Array<[id: string, covers: string[], callId: string]>): CompressionState {
  const state = createInitialState();
  state.blocks = blocks.map(([blockId, ids, compressCallId]) => ({
    blockId,
    active: true,
    summary: `summary of ${blockId}`,
    effectiveMessageIds: ids,
    directMessageIds: ids,
    compressCallId,
  }) as unknown as CompressionBlock);
  return state;
}

const idsOf = (messages: CoreMessage[]): string[] => messages.map((m) => m.id);

test("a compress call whose receipt was folded leaves with it, and its summary is rendered", () => {
  const view = prune(history, folded(["b1", ["a1"], "k1"], ["b2", ["r1", "a2"], "k9"]));
  assert.deepEqual(idsOf(view), ["u0", "acp_summary_b1", "acp_summary_b2", "u1"]);
});

test("a compress receipt whose call was folded leaves with it, and its summary is rendered", () => {
  const view = prune(history, folded(["b1", ["a1"], "k1"], ["b2", ["c1"], "k9"]));
  assert.deepEqual(idsOf(view), ["u0", "acp_summary_b1", "acp_summary_b2", "a2", "u1"]);
});

test("folding a whole compress exchange keeps the summary it had made", () => {
  const view = prune(history, folded(["b1", ["a1"], "k1"], ["b2", ["c1", "r1", "a2"], "k9"]));
  assert.deepEqual(idsOf(view), ["u0", "acp_summary_b1", "acp_summary_b2", "u1"]);
});

test("a compress call still waiting for its receipt stays", () => {
  const view = prune([...history, call("c2", "k2")], folded(["b1", ["a1"], "k1"]));
  assert.deepEqual(idsOf(view), ["u0", "c1", "r1", "a2", "u1", "c2"]);
});

test("a reused call id counts per exchange: the pending call after a folded one stays", () => {
  const view = prune([...history, call("c2", "k1")], folded(["b2", ["r1", "a2"], "k9"]));
  assert.deepEqual(idsOf(view), ["u0", "a1", "acp_summary_b2", "u1", "c2"]);
});
