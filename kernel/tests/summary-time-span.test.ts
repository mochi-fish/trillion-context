/** Stale-context guard (A): a rendered block summary states the time span of
 *  the messages it covers, right after the summary header.
 *
 *  Why: a raw message left between two summaries (the model folded around it)
 *  reads like a fresh request unless something near it says how old it is. The
 *  header span gives the summary after the gap a date, built only from stored
 *  first-sight stamps.
 *
 *  Pinned here:
 *   - timestamps on: `[Compressed conversation section] [start – end] — topic`,
 *     start/end in the <acp> time attribute's format;
 *   - the bytes are identical turn over turn and across a restart (state JSON
 *     round-trip into a fresh core): no wall clock at render time;
 *   - one covered id without a stamp voids the span (never a narrowed range);
 *   - timestamps off: the legacy header bytes exactly.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCore } from "../src/compress.js";
import { createInitialState } from "../src/state.js";
import { defaultConfig } from "../src/config.js";
import { formatTagTime } from "../src/render-refs.js";
import { SUMMARY_HEADER, blockCoverageTimes, summaryTimeSpan } from "../src/prune.js";
import type { CompressionState, CoreMessage } from "../src/types.js";

process.env.TZ = "Asia/Shanghai";

const T0 = Date.UTC(2026, 11, 7, 23, 0, 0); // 2026-12-08 07:00:00 local
const STEP = 7 * 60_000;
const body = "payload ".repeat(500);
const ids = ["a", "b", "c", "d", "e", "f", "g", "h"];
const history = (): CoreMessage[] =>
  ids.map((id, i) => ({
    id,
    role: i % 2 === 0 ? "user" : "assistant",
    contentType: "text",
    text: `${id} ${body}`,
    ts: T0 + i * STEP,
  }));

function folded(core = createCore({ timestamps: true })): CompressionState {
  const turn = core.processTurn({ messages: history(), state: createInitialState(), config: defaultConfig(100000), tokenCount: 20 });
  const applied = core.applyCompression({
    ranges: [{ startRef: "m00001", endRef: "m00005", topic: "Morning plans", summary: "Messages a through e settled the morning plan for the whole week." }],
    messages: history(),
    state: turn.state,
    config: defaultConfig(100000),
  });
  assert.equal(applied.result.errors.length, 0, applied.result.errors.join("; "));
  return applied.state;
}

function summaryText(core: ReturnType<typeof createCore>, state: CompressionState, messages = history()): string {
  const out = core.processTurn({ messages, state, config: defaultConfig(100000), tokenCount: 20 });
  const summary = out.messages.find((m) => m.id.startsWith("acp_summary_"));
  assert.ok(summary?.text, "the fold renders a summary message");
  return summary.text;
}

test("timestamps on: the header carries the covered span, before the topic", () => {
  const core = createCore({ timestamps: true });
  const text = summaryText(core, folded(core));
  const span = `[${formatTagTime(T0)} – ${formatTagTime(T0 + 4 * STEP)}]`;
  assert.equal(span, "[2026-12-08 07:00:00 – 2026-12-08 07:28:00]");
  assert.equal(text.split("\n")[0], `${SUMMARY_HEADER} ${span} — Morning plans`);
  assert.ok(text.startsWith(SUMMARY_HEADER), "startsWith(SUMMARY_HEADER) guards still match");
});

test("bytes are stable turn over turn and across a restart", () => {
  const core = createCore({ timestamps: true });
  const state = folded(core);
  const first = summaryText(core, state);
  assert.equal(summaryText(core, state), first, "second render, same core");
  // Restart: persisted state is JSON; a fresh core renders from it.
  const revived = JSON.parse(JSON.stringify(state)) as CompressionState;
  assert.equal(summaryText(createCore({ timestamps: true }), revived), first, "fresh core over the revived state");
});

test("one covered id without a stamp voids the span (no narrowed range)", () => {
  const core = createCore({ timestamps: true });
  const state = folded(core);
  const block = state.blocks.find((b) => b.active)!;
  assert.deepEqual(blockCoverageTimes(block, state), { startTs: T0, endTs: T0 + 4 * STEP });
  const holed: CompressionState = { ...state, tsStamps: { ...state.tsStamps } };
  delete holed.tsStamps!["c"];
  assert.equal(blockCoverageTimes(block, holed), null);
  assert.equal(summaryTimeSpan(block, holed), "");
  // An already-known id is never backfilled from the wall clock, so with no
  // carried ts the hole stays and the pipeline renders the legacy header.
  const uncarried = history().map((m) => (m.id === "c" ? { ...m, ts: undefined } : m));
  assert.equal(summaryText(core, holed, uncarried).split("\n")[0], `${SUMMARY_HEADER} — Morning plans`);
});

test("a large block includes both boundary refs without quadratic deduplication", () => {
  const state = folded();
  const stamps = state.tsStamps!;
  const ids = Array.from({ length: 48_000 }, (_, i) => `covered-${i}`);
  for (const id of ids) stamps[id] = T0 + 2 * STEP;
  const block = { ...state.blocks.find((b) => b.active)!, effectiveMessageIds: [...ids, ids[0]!] };

  // Only the boundary refs supply the extremes. A scan of all earlier ids
  // for every message would do over a billion comparisons in this one span.
  const started = process.cpuUsage();
  const range = blockCoverageTimes(block, state);
  const { user, system } = process.cpuUsage(started);
  assert.deepEqual(range, { startTs: T0, endTs: T0 + 4 * STEP });
  assert.ok(user + system < 750_000, `coverage took ${user + system} µs of CPU`);

  delete stamps["e"];
  assert.equal(blockCoverageTimes(block, state), null);
});

test("legacy blocks with a first sight after their creation have no trustworthy span", () => {
  const state = folded();
  const block = state.blocks[0]!;
  state.tsStamps!.c = block.createdAt + 1;
  assert.equal(blockCoverageTimes(block, state), null);
  assert.equal(summaryTimeSpan(block, state), "");
});

test("distilling a re-anchored block uses its original span and the other block's stamps", () => {
  const core = createCore({ timestamps: "inbound" });
  const config = defaultConfig(100000, {
    preserveRecentMessages: 0,
    preserveRecentTokens: 0,
  });
  const messages = history();
  const state = core.applyCompression({
    messages,
    state: folded(core),
    config,
    ranges: [
      {
        startRef: "m00006",
        endRef: "m00007",
        summary:
          "The afternoon plan changed again during the last conversation.",
      },
    ],
  }).state;
  const first = state.blocks[0]!;
  first.createdAt = T0 + 10 * STEP;
  const original = blockCoverageTimes(first, state);
  assert.ok(original);
  messages[2] = { ...messages[2]!, id: "c-new", ts: T0 + 100 * STEP };
  first.effectiveMessageIds[2] = first.directMessageIds[2] = "c-new";
  state.tsStamps!["c-new"] = messages[2].ts!;
  // A legacy child without a saved span must not regain a plausible
  // date merely because the new parent was created after the re-anchor.
  for (const span of [undefined, null, original]) {
    if (span === undefined) delete first.originalSpan;
    else first.originalSpan = span;
    const merged = core.applyCompression({
      messages,
      state,
      config,
      ranges: [
        {
          startRef: "b1",
          endRef: "b2",
          summary:
            "The morning plan held but the afternoon plan changed again.",
        },
      ],
    });
    assert.deepEqual(merged.result.errors, []);
    const parent = merged.state.blocks.find((b) => b.active)!;
    assert.equal(parent.tier, 2);
    assert.deepEqual(
      blockCoverageTimes(parent, merged.state),
      span ? { startTs: T0, endTs: T0 + 6 * STEP } : null,
    );
  }
});

test("timestamps off: the legacy header bytes exactly", () => {
  const on = createCore({ timestamps: true });
  const state = folded(on);
  // Same folded state (stamps present), rendered by a core with the gate off.
  const text = summaryText(createCore(), state);
  assert.equal(text, `${SUMMARY_HEADER} — Morning plans\nMessages a through e settled the morning plan for the whole week.`);
});

test("lint: the summary renderer reads no wall clock", () => {
  const src = readFileSync(new URL("../src/prune.ts", import.meta.url), "utf8");
  assert.ok(!/Date\.now\s*\(\s*\)/.test(src), "prune never calls Date.now()");
  assert.ok(!/\bnew Date\s*\(/.test(src), "prune builds no Date (formatTagTime formats stored ms)");
});
