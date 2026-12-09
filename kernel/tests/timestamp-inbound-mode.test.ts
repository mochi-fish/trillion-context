/** Stale-context follow-up (C): `timestamps: "inbound"` puts the time
 *  attribute only on messages the model did not write.
 *
 *  Why: a model that sees `time="…"` on its own earlier replies starts writing
 *  a timestamp into new replies (the 1.0.3 echo strip catches the leaks
 *  afterwards). Users then turned timestamps off and lost the dates that tell
 *  an old request from a new one. "inbound" keeps the dates on what came in —
 *  user messages and tool results — and leaves the model's own messages bare.
 *
 *  Pinned here:
 *   - "inbound": user / tool / system messages carry the time, assistant
 *     messages (text and tool calls) do not;
 *   - true and "all" render the same bytes (true keeps the pre-follow-up
 *     behavior);
 *   - the pipeline honours the Ports value, and two turns over the same
 *     history render the same bytes;
 *   - stamping and summary-header spans work the same under "inbound".
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { assignRefs } from "../src/refs.js";
import { formatTagTime, renderWithSnapshot } from "../src/render-refs.js";
import { defaultConfig } from "../src/config.js";
import { SUMMARY_HEADER } from "../src/prune.js";
import type { CoreMessage } from "../src/types.js";

process.env.TZ = "Asia/Shanghai";

const T = Date.UTC(2026, 11, 8, 0, 0, 0); // 2026-12-08 08:00:00 local
const TIME_RE = / time="\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}"/;

const mixed = (): CoreMessage[] => [
  { id: "u1", role: "user", contentType: "text", text: "please check the build", ts: T },
  { id: "a1", role: "assistant", contentType: "text", text: "checking now", ts: T + 1000 },
  { id: "c1", role: "assistant", contentType: "tool-call", toolName: "bash", toolCallId: "call1", text: "{\"cmd\":\"make\"}", ts: T + 2000 },
  { id: "r1", role: "tool", contentType: "tool-result", toolName: "bash", toolCallId: "call1", text: "build ok", ts: T + 3000 },
  { id: "a2", role: "assistant", contentType: "text", text: "the build passes", ts: T + 4000 },
];

function render(timestamps: boolean | "inbound" | "all") {
  const state = createInitialState();
  state.messageRefs = assignRefs(mixed(), { existing: state.messageRefs, nextIndex: 1 }).map;
  return renderWithSnapshot(mixed(), state, (t) => Math.ceil(t.length / 4), "all", timestamps)
    .messages.map((m) => m.text ?? "");
}

test("inbound: user and tool messages carry the time, assistant messages do not", () => {
  const [u1, a1, c1, r1, a2] = render("inbound");
  assert.ok(u1!.includes(` time="${formatTagTime(T)}"`), "user message dated");
  assert.ok(r1!.includes(` time="${formatTagTime(T + 3000)}"`), "tool result dated");
  for (const own of [a1, c1, a2]) assert.ok(!TIME_RE.test(own!), `no time on the model's own message: ${own}`);
});

test("true and \"all\" render the same bytes; every tagged message is dated", () => {
  const all = render("all");
  assert.deepEqual(render(true), all);
  for (const text of all) assert.ok(TIME_RE.test(text), text);
});

test("inbound differs from all only by the time attribute on assistant messages", () => {
  const inbound = render("inbound");
  const all = render("all");
  const strip = (s: string) => s.replace(TIME_RE, "");
  assert.deepEqual(inbound.map(strip), all.map(strip));
  assert.equal(inbound[0], all[0]);
  assert.equal(inbound[3], all[3]);
});

test("pipeline: Ports timestamps \"inbound\" renders inbound bytes, stable turn over turn", () => {
  const core = createCore({ timestamps: "inbound" });
  const t1 = core.processTurn({ messages: mixed(), state: createInitialState(), config: defaultConfig(100000), tokenCount: 50 });
  const texts = t1.messages.map((m) => m.text ?? "");
  assert.ok(TIME_RE.test(texts[0]!), "user dated");
  assert.ok(!TIME_RE.test(texts[1]!), "assistant bare");
  assert.ok(t1.state.tsStamps && t1.state.tsStamps["a1"] === T + 1000, "assistant messages are still stamped in state");
  const t2 = core.processTurn({ messages: mixed(), state: t1.state, config: defaultConfig(100000), tokenCount: 50 });
  assert.deepEqual(t2.messages.map((m) => m.text), t1.messages.map((m) => m.text));
});

test("summary-header spans work the same under \"inbound\"", () => {
  const body = "payload ".repeat(500);
  const long = (): CoreMessage[] =>
    ["a", "b", "c", "d", "e", "f", "g", "h"].map((id, i) => ({
      id,
      role: i % 2 === 0 ? "user" : "assistant",
      contentType: "text",
      text: `${id} ${body}`,
      ts: T + i * 60_000,
    }));
  const core = createCore({ timestamps: "inbound" });
  const turn = core.processTurn({ messages: long(), state: createInitialState(), config: defaultConfig(100000), tokenCount: 20 });
  const applied = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00005", summary: "Messages a through e carry identical payload bodies and decided nothing at all." }],
    messages: long(),
    state: turn.state,
    config: defaultConfig(100000),
  });
  assert.equal(applied.result.errors.length, 0, applied.result.errors.join("; "));
  const out = core.processTurn({ messages: long(), state: applied.state, config: defaultConfig(100000), tokenCount: 20 });
  const summary = out.messages.find((m) => m.id.startsWith("acp_summary_"))!;
  assert.equal(
    summary.text!.split("\n")[0],
    `${SUMMARY_HEADER} [${formatTagTime(T)} – ${formatTagTime(T + 4 * 60_000)}]`,
    "the span covers assistant messages too (it dates the block, it is not a tag on a model line)",
  );
});

test("inbound ACP TAGS wording: same example tag, says the model's replies carry no time", async () => {
  const { FUNCTION_ACP_TAGS_TIMESTAMPED, FUNCTION_ACP_TAGS_TIMESTAMPED_INBOUND } = await import("../src/compress-tools.js");
  const tag = '\x3cacp tokens="2.1K" type="tool:bash" time="2026-10-30 09:02:11"\x3em00175\x3c/acp\x3e';
  assert.ok(FUNCTION_ACP_TAGS_TIMESTAMPED_INBOUND.includes(tag));
  assert.ok(FUNCTION_ACP_TAGS_TIMESTAMPED_INBOUND.includes("Your own replies carry no time"));
  assert.ok(!FUNCTION_ACP_TAGS_TIMESTAMPED.includes("Your own replies carry no time"), "\"all\" wording unchanged");
  // Same tail as the "all" variant from the Ordering sentence on.
  const tail = (s: string) => s.slice(s.indexOf("Ordering:"));
  assert.equal(tail(FUNCTION_ACP_TAGS_TIMESTAMPED_INBOUND), tail(FUNCTION_ACP_TAGS_TIMESTAMPED));
});
