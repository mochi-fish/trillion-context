// A DSH upgrade can change the wire format, the system prompt and one message of
// the history in one step. The prefix chain in src/session-resolve.ts then no
// longer matches, a message added or dropped shifts every index the fragment
// rungs compare, and an answer with thinking hashes differently per wire. The
// conversation forked onto a zero-state `|sub:<fp>` lane: all folds gone, full
// history on the wire, HTTP 413.
// The last rung before the fork compares per-message content ids with the
// newest rows stored under the raw key. Pinned here in both directions, on the
// resolver alone and through a real server with a real store.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.NODE_ENV = "test";

import { defaultConfig } from "acp-kernel";
import { anthropicToCore, openaiToCore, type AnthropicRequestBody, type OpenAIRequestBody } from "acp-kernel/wire";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { _resetSessionsForTest, listSessions } from "../src/session.ts";
import { longestSharedIdRun, resetSessionOrderForTest, resolveSessionOrder, type ContentIdEvidence, type SessionOrderResolution } from "../src/session-resolve.ts";
import { rmrf } from "./tmp-rm.ts";

type Turn = { ask: string; think: string; prose: string; call: string; result: string; reply: string };
type Wire = "openai" | "anthropic";

const long = (tag: string): string => `${tag} ` + `${tag}-detail `.repeat(60);
const turns = (from: number, to: number, tag = "main"): Turn[] => Array.from({ length: to - from }, (_, k) => {
    const i = from + k;
    return { ask: long(`${tag}-ask${i}x`), think: `${tag} thinking ${i}`, prose: `${tag} let me check ${i}`, call: `${tag}_call_${i}`, result: long(`${tag}-result${i}x`), reply: long(`${tag}-reply${i}x`) };
});

function openaiMessages(history: Turn[]): unknown[] {
    return history.flatMap((t) => [
        { role: "user", content: t.ask },
        { role: "assistant", content: t.prose, reasoning_content: t.think, tool_calls: [{ id: t.call, type: "function", function: { name: "run", arguments: JSON.stringify({ id: t.call }) } }] },
        { role: "tool", tool_call_id: t.call, content: t.result },
        { role: "assistant", content: t.reply, reasoning_content: `${t.think}, answering` },
    ]);
}
function anthropicMessages(history: Turn[]): unknown[] {
    return history.flatMap((t) => [
        { role: "user", content: [{ type: "text", text: t.ask }] },
        { role: "assistant", content: [{ type: "thinking", thinking: t.think, signature: "sig" }, { type: "text", text: t.prose }, { type: "tool_use", id: t.call, name: "run", input: { id: t.call } }] },
        { role: "user", content: [{ type: "tool_result", tool_use_id: t.call, content: t.result }] },
        { role: "assistant", content: [{ type: "thinking", thinking: `${t.think}, answering`, signature: "sig" }, { type: "text", text: t.reply }] },
    ]);
}
const next = { openai: { role: "user", content: "and now?" }, anthropic: { role: "user", content: [{ type: "text", text: "and now?" }] } };

// ------------------------------------------------------------ resolver alone

const RAW = "conv-upgrade";
const idsOf = (wire: Wire, messages: unknown[]): string[] =>
    (wire === "openai" ? openaiToCore({ messages } as OpenAIRequestBody) : anthropicToCore({ messages } as AnthropicRequestBody)).msgs
        .filter((m) => m.contentType !== "reasoning" && m.role !== "system").map((m) => m.id);

function resolve(messages: unknown[], prompt: string, evidence?: Partial<ContentIdEvidence>): SessionOrderResolution {
    const contentIds: ContentIdEvidence | undefined = evidence && { storedTail: () => [], incoming: () => idsOf("anthropic", messages), hasFolds: () => false, ...evidence };
    return resolveSessionOrder(RAW, messages, prompt, "model", undefined, undefined, undefined, undefined, "dsh", contentIds);
}
/** The conversation as the old DSH version left it: openai wire, old prompt. */
function seed(history: Turn[]): string[] {
    resetSessionOrderForTest();
    const messages = openaiMessages(history);
    assert.equal(resolveSessionOrder(RAW, [{ role: "system", content: "old" }, ...messages], "old", "model").action, "claim");
    return idsOf("openai", messages);
}

test("resolver: wire and prompt change together, stored content ids keep the raw key", () => {
    const stored = seed(turns(0, 6));
    const incoming = [...anthropicMessages(turns(0, 6)), next.anthropic];
    assert.equal(resolve(incoming, "new").action, "derived-persona", "without the evidence this is the reported fork");

    seed(turns(0, 6));
    const r = resolve(incoming, "new", { storedTail: () => stored });
    assert.deepEqual([r.key, r.action], [RAW, "reanchor"], r.reason);
    assert.equal(resolve([...incoming, { role: "assistant", content: [{ type: "text", text: "ok" }] }], "new").action, "continue", "the anchor moved, later requests are steady state");
});

test("resolver: a message more or less at the head does not matter", () => {
    const stored = seed(turns(0, 6));
    const incoming = anthropicMessages(turns(0, 6));
    assert.equal(resolve([{ role: "user", content: [{ type: "text", text: "injected" }] }, ...incoming], "new", { storedTail: () => stored }).key, RAW);
    seed(turns(0, 6));
    assert.equal(resolve(incoming.slice(1), "new", { storedTail: () => stored }).key, RAW);
});

test("resolver: a conversation that already forked comes back while its lane owns no folds", () => {
    const stored = seed(turns(0, 6));
    const incoming = [...anthropicMessages(turns(0, 6)), next.anthropic];
    const lane = resolve(incoming, "new").key;
    assert.notEqual(lane, RAW);
    const asked: string[] = [];
    const settled = resolve(incoming, "new", { storedTail: () => stored, hasFolds: (key) => { asked.push(key); return true; } });
    assert.deepEqual([settled.key, asked], [lane, [lane]], "a lane with folds of its own is never abandoned");
    assert.equal(resolve(incoming, "new", { storedTail: () => stored }).key, RAW);
});

test("resolver: a derived lane that continues (#6) is left alone when it owns folds", () => {
    const stored = seed(turns(0, 6));
    const incoming = [...anthropicMessages(turns(0, 6)), next.anthropic];
    const lane = resolve(incoming, "new").key;
    const r = resolve([...incoming, { role: "assistant", content: [{ type: "text", text: "ok" }] }], "newer", { storedTail: () => stored, hasFolds: (key) => key === lane });
    assert.deepEqual([r.key, r.action], [lane, "reanchor"]);
});

test("resolver: other personas under the same id still fork", () => {
    const stored = seed(turns(0, 6));
    const storedTail = (): string[] => stored;
    const review = [{ role: "user", content: [{ type: "text", text: JSON.stringify(openaiMessages(turns(0, 6))) }] }];
    const stranger = anthropicMessages(turns(0, 6, "other"));
    // five shared messages in a row: a reply, then ask, prose, call and result
    const short = [...stranger, ...anthropicMessages(turns(4, 6)).slice(3, -1)];
    const shuffled = anthropicMessages(turns(0, 6).reverse());
    for (const [name, messages] of Object.entries({ review, stranger, shuffled })) {
        seed(turns(0, 6));
        const r = resolve(messages, `persona ${name}`, { storedTail });
        assert.equal(r.action, "derived-persona", `${name}: ${r.reason}`);
        assert.ok(r.key.startsWith(`${RAW}|sub:`), name);
    }
    seed(turns(0, 6));
    const r = resolve(short, "persona short", { storedTail });
    assert.match(r.reason ?? "", /longest run of stored messages in the incoming: 5, need 8/, "the fork line says how close it was");
});

test("resolver: no store, no projection or no DSH host means the old behavior", () => {
    const stored = seed(turns(0, 6));
    const incoming = [...anthropicMessages(turns(0, 6)), next.anthropic];
    const storedTail = (): string[] => stored;
    const cases: Record<string, Partial<ContentIdEvidence>> = {
        "store unavailable": { storedTail: () => null },
        "empty store": { storedTail: () => [] },
        "body not projectable": { storedTail, incoming: () => null },
    };
    for (const [name, evidence] of Object.entries(cases)) {
        seed(turns(0, 6));
        assert.equal(resolve(incoming, "new", evidence).action, "derived-persona", name);
    }
    seed(turns(0, 6));
    const other = resolveSessionOrder(RAW, incoming, "new", "model", undefined, undefined, undefined, undefined, undefined, { storedTail, incoming: () => idsOf("anthropic", incoming), hasFolds: () => false });
    assert.equal(other.action, "derived-persona", "other hosts are not covered");
});

test("resolver: a steady conversation never reads the store", () => {
    seed(turns(0, 6));
    const never = (): never => { throw new Error("read on the hot path"); };
    const r = resolve([{ role: "system", content: "old" }, ...openaiMessages(turns(0, 7))], "old", { storedTail: never, incoming: never, hasFolds: never });
    assert.equal(r.action, "continue");
});

test("longestSharedIdRun: repeated messages and host ids are no evidence", () => {
    const ids = Array.from({ length: 9 }, (_, i) => `h_${i}`);
    assert.equal(longestSharedIdRun(ids, ["h_f", ...ids.map((id) => `${id}_2`)]), 9, "offset and duplicate counter do not matter");
    assert.equal(longestSharedIdRun(ids, [...ids.slice(0, 4), "h_f", ...ids.slice(4)]), 5, "a gap ends the run");
    const ok = Array.from({ length: 20 }, (_, i) => (i ? `h_a_${i}` : "h_a"));
    assert.equal(longestSharedIdRun(ok, ok), 0, "twenty times the same message");
    assert.equal(longestSharedIdRun([...ids.slice(0, 4), "h_a", ...ids.slice(4), "h_a_1"], [...ids.slice(0, 4), "h_a", ...ids.slice(4)]), 9, "a repeated message inside a run does not end it");
    const uuids = Array.from({ length: 9 }, (_, i) => `1f0c-${i}`);
    assert.equal(longestSharedIdRun(uuids, uuids), 0);
    assert.equal(longestSharedIdRun([], ids), 0);
});

// ------------------------------------------------- real server, real store

const sse = (data: unknown, event?: string): string => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
const REPLIES: Record<Wire, string> = {
    anthropic: sse({ type: "message_start", message: { id: "m", role: "assistant", usage: { input_tokens: 5 } } }, "message_start")
        + sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start")
        + sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }, "content_block_delta")
        + sse({ type: "content_block_stop", index: 0 }, "content_block_stop")
        + sse({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, "message_delta")
        + sse({ type: "message_stop" }, "message_stop"),
    openai: sse({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n",
};
const TOOL = { name: "run", description: "run a command", schema: { type: "object", properties: {} } };

interface Proxy { send(wire: Wire, prompt: string, messages: unknown[]): Promise<string>; fold(first: string, last: string): Promise<void> }

/** One proxy process lifetime on `dir`. */
async function withProxy(dir: string, conversationId: string, fn: (p: Proxy) => Promise<void>): Promise<void> {
    let last = "";
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            last = Buffer.concat(chunks).toString("utf8");
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(REPLIES[(req.url ?? "").includes("/messages") ? "anthropic" : "openai"]);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const up = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    // The suite baseline (tests/preload-storage-baseline.mjs) pins "legacy"; content ids live in the store.
    const unified = process.env.TRILLION_STORAGE_UNIFIED;
    process.env.TRILLION_STORAGE_UNIFIED = "full";
    const store = new SessionStore({ dir, debounceMs: 0 });
    _setStoreForTest(store);
    _resetSessionsForTest();
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
        routes: { [up]: { models: { "test-model": { context: 400_000 } } } },
        modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, passthroughSource: null, autoUpdate: false, autoRestartOnUpdate: false,
        updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false, compat: { roles: {} }, streamErrorShape: "protocol", mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const base = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    try {
        await fn({
            send: async (wire, prompt, messages) => {
                const body = wire === "openai"
                    ? { model: "test-model", max_tokens: 4096, stream: true, messages: [{ role: "system", content: prompt }, ...messages], tools: [{ type: "function", function: { name: TOOL.name, description: TOOL.description, parameters: TOOL.schema } }] }
                    : { model: "test-model", max_tokens: 4096, stream: true, system: prompt, messages, tools: [{ name: TOOL.name, description: TOOL.description, input_schema: TOOL.schema }] };
                const r = await fetch(`${base}/bili/${up}/v1/${wire === "openai" ? "chat/completions" : "messages"}`, {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conversationId },
                    body: JSON.stringify(body),
                });
                const text = await r.text();
                assert.equal(r.status, 200, text);
                return last;
            },
            fold: async (first, lastTag) => {
                const s = listSessions().find((x) => x.id === conversationId)!;
                const ref = (tag: string): string => s.state.messageRefs.byRaw[(s.transient?.pluginMessages?.original ?? []).find((m) => (m.text ?? "").includes(tag))!.id]!;
                const args = { content: [{ startId: ref(first), endId: ref(lastTag), topic: "work", summary: "FOLDED-EARLY-WORK: what was asked, what the tools returned and what was answered" }] };
                const r = await fetch(`${base}/__bili/plugin/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId, tool: "compress", args }) });
                const json = (await r.json()) as Record<string, unknown>;
                assert.equal(json.blocksCreated, 1, JSON.stringify(json));
            },
        });
    } finally {
        proxy.close();
        proxy.closeAllConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeAllConnections?.();
        await once(upstream, "close");
        store.closeQuietly();
        if (unified === undefined) delete process.env.TRILLION_STORAGE_UNIFIED;
        else process.env.TRILLION_STORAGE_UNIFIED = unified;
    }
}

const RENDER = { openai: openaiMessages, anthropic: anthropicMessages };
const injected = { openai: { role: "user", content: "new runtime context" }, anthropic: { role: "user", content: [{ type: "text", text: "new runtime context" }] } };
const EDITS: Record<string, (messages: unknown[], wire: Wire) => unknown[]> = {
    "a message added at the head": (m, wire) => [injected[wire], ...m],
    "the first message dropped": (m) => m.slice(1),
    "the last message replaced": (m, wire) => [...m.slice(0, -1), injected[wire]],
};
const UPGRADES: [Wire, Wire, string][] = [
    ["openai", "anthropic", "a message added at the head"],
    ["openai", "anthropic", "the last message replaced"],
    ["anthropic", "openai", "the first message dropped"],
    ["anthropic", "anthropic", "a message added at the head"],
];
for (const [n, [before, after, edit]] of UPGRADES.entries()) {
    test(`server: folds survive a restart from ${before} to ${after} with a new prompt and ${edit}`, async () => {
        const dir = mkdtempSync(path.join(tmpdir(), "dsh-upgrade-"));
        const id = `conv-upgrade-${n}`;
        try {
            resetSessionOrderForTest();
            await withProxy(dir, id, async (p) => {
                await p.send(before, "old prompt", RENDER[before](turns(0, 10)));
                await p.fold("main-ask0x", "main-reply4x");
                const sent = await p.send(before, "old prompt", [...RENDER[before](turns(0, 10)), next[before]]);
                assert.ok(sent.includes("FOLDED-EARLY-WORK") && !sent.includes("main-result2x-detail"), "folded before the upgrade");
            });
            await withProxy(dir, id, async (p) => {
                const sent = await p.send(after, "new prompt", EDITS[edit]!([...RENDER[after](turns(0, 10)), next[after]], after));
                assert.deepEqual(listSessions().map((s) => s.id).filter((x) => x.startsWith(id)), [id], "no |sub: lane");
                assert.ok(sent.includes("FOLDED-EARLY-WORK"), "the summary is still on the wire");
                assert.ok(!sent.includes("main-result2x-detail"), "the folded originals are not");
                assert.ok(sent.includes("main-result8x-detail"));

                // another persona under the same id keeps its own lane
                await p.send(after, "another persona", RENDER[after](turns(0, 6, "other")));
                assert.equal(listSessions().filter((s) => s.id.startsWith(`${id}|sub:`)).length, 1);
            });
        } finally {
            rmrf(dir);
        }
    });
}
