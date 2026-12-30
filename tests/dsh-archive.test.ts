// Archiving folded dsh history (src/dsh-archive.ts, src/agent/dsh-archive.ts).
//
// Pins, on every wire dsh can speak: a planned checkpoint that dsh writes into
// its history takes the folded originals off the wire WITHOUT losing the fold
// ledger — decompress and the history API still reach them — while anything
// that is not exactly our archive keeps the existing rebase; a rewind to before
// the archive brings the folds back; withdrawn messages stay hidden. Plus the
// plugin half against a fake dsh session.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.NODE_ENV = "test";

import { defaultConfig, type CoreMessage } from "acp-kernel";
import type { ProxyOptions } from "../src/config.ts";
import { DSH_ARCHIVES_KEY, holdArchivedOriginals, planDshArchive } from "../src/dsh-archive.ts";
import { archiveSpan, createDshArchiver } from "../src/agent/dsh-archive.ts";
import { reconcileFoldCoverage } from "../src/fold-reconcile.ts";
import { _setInvariantJudgeFaultForTest, _setInvariantJudgeForTest, type JudgeVerdict } from "../src/invariant-judge.ts";
import { storeHistorySource } from "../src/history/store-source.ts";
import { expandHistory, parseExpandRequest, parseSearchRequest, searchHistory } from "../src/history/core.ts";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { SNAPSHOT_TAG_PREFIX } from "../src/server/dsh-authored-compaction.ts";
import { DSH_CHECKPOINT_OPEN_TAG } from "../src/server/dsh-compaction-guard.ts";
import { openSqliteDatabase } from "../src/storage/driver.ts";
import { UnifiedStore } from "../src/storage/store.ts";
import { _resetSessionsForTest, listSessions, markDirty, snapshotMessages, type Session } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

// ------------------------------------------------------------ proxy harness

type Step = { user: string } | { think: string } | { say: string } | { call: string; args: Record<string, unknown>; result: string; name?: string; failed?: true };
type Wire = "anthropic" | "openai" | "responses" | "google";

const sse = (data: unknown, event?: string): string => `${event ? `event: ${event}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
const REPLIES: Record<Wire, string> = {
    anthropic: sse({ type: "message_start", message: { id: "m", role: "assistant", usage: { input_tokens: 5 } } }, "message_start")
        + sse({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "content_block_start")
        + sse({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "ok" } }, "content_block_delta")
        + sse({ type: "content_block_stop", index: 0 }, "content_block_stop")
        + sse({ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } }, "message_delta")
        + sse({ type: "message_stop" }, "message_stop"),
    openai: sse({ id: "c", object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: "stop" }] }) + "data: [DONE]\n\n",
    responses: sse({ type: "response.completed", response: { id: "r", status: "completed", output: [], usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } } }, "response.completed"),
    google: sse({ candidates: [{ content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 1, totalTokenCount: 6 } }),
};

function render(wire: Wire, all: Step[]): unknown {
    // dsh does not send one model's thinking to another; only the Anthropic wire plays the model that wrote it
    const steps = all.filter((s): s is Exclude<Step, { think: string }> => wire === "anthropic" || !("think" in s));
    if (wire === "anthropic") {
        return { model: "test-model", max_tokens: 1024, stream: true, system: "sys", messages: all.flatMap((s): unknown[] => "user" in s ? [{ role: "user", content: [{ type: "text", text: s.user }] }]
            : "think" in s ? [{ role: "assistant", content: [{ type: "thinking", thinking: s.think }] }]
            : "say" in s ? [{ role: "assistant", content: [{ type: "text", text: s.say }] }]
            : [{ role: "assistant", content: [{ type: "tool_use", id: s.call, name: s.name ?? "run", input: s.args }] }, { role: "user", content: [{ type: "tool_result", tool_use_id: s.call, content: s.result, ...(s.failed ? { is_error: true } : {}) }] }]) };
    }
    if (wire === "openai") {
        return { model: "test-model", stream: true, messages: [{ role: "system", content: "sys" }, ...steps.flatMap((s): unknown[] => "user" in s ? [{ role: "user", content: s.user }]
            : "say" in s ? [{ role: "assistant", content: s.say }]
            : [{ role: "assistant", content: null, tool_calls: [{ id: s.call, type: "function", function: { name: s.name ?? "run", arguments: JSON.stringify(s.args) } }] }, { role: "tool", tool_call_id: s.call, content: s.result }])] };
    }
    if (wire === "responses") {
        return { model: "test-model", stream: true, instructions: "sys", input: steps.flatMap((s): unknown[] => "user" in s ? [{ type: "message", role: "user", content: [{ type: "input_text", text: s.user }] }]
            : "say" in s ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: s.say }] }]
            : [{ type: "function_call", call_id: s.call, name: s.name ?? "run", arguments: JSON.stringify(s.args) }, { type: "function_call_output", call_id: s.call, output: s.result }]) };
    }
    return { systemInstruction: { parts: [{ text: "sys" }] }, contents: steps.flatMap((s): unknown[] => "user" in s ? [{ role: "user", parts: [{ text: s.user }] }]
        : "say" in s ? [{ role: "model", parts: [{ text: s.say }] }]
        : [{ role: "model", parts: [{ functionCall: { id: s.call, name: s.name ?? "run", args: s.args } }] }, { role: "user", parts: [{ functionResponse: { id: s.call, name: s.name ?? "run", response: s.failed ? { error: s.result } : { output: s.result } } }] }]) };
}

const PATHS: Record<Wire, string> = {
    anthropic: "/v1/messages",
    openai: "/v1/chat/completions",
    responses: "/v1/responses",
    google: "/v1beta/models/gemini-4-test:streamGenerateContent?alt=sse",
};

interface Harness {
    send: (steps: Step[], as?: Wire) => Promise<string>;
    post: (route: string, body: Record<string, unknown>) => Promise<{ status: number; json: Record<string, unknown> }>;
    session: () => Session;
}

let harnesses = 0;

async function withHarness(wire: Wire, fn: (h: Harness) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(tmpdir(), "dsh-archive-"));
    // One id per harness: a late save of the previous store looks its session up by id.
    const conversationId = `conv-archive-${++harnesses}`;
    let last = "";
    let speaking = wire;
    let stamp: string | null = null; // the dsh plugin sends it back; it only does something on the OpenAI fast path
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            last = Buffer.concat(chunks).toString("utf8");
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(REPLIES[speaking]);
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const up = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    // The suite baseline (tests/preload-storage-baseline.mjs) pins "legacy"; the history API needs the store.
    const unified = process.env.TRILLION_STORAGE_UNIFIED;
    process.env.TRILLION_STORAGE_UNIFIED = "full";
    const store = new SessionStore({ dir, debounceMs: 0 });
    _setStoreForTest(store);
    _resetSessionsForTest();
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
        routes: { [up]: { models: { "test-model": { context: 400_000 }, "gemini-4-test": { context: 400_000 } } } },
        modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, passthroughSource: null, autoUpdate: false, autoRestartOnUpdate: false,
        updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false, compat: { roles: {} }, streamErrorShape: "protocol", mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const base = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const session = (): Session => listSessions().find((s) => s.id.includes(conversationId))!;
    try {
        await fn({
            send: async (steps, as = wire) => {
                speaking = as;
                const r = await fetch(`${base}/bili/${up}${PATHS[as]}`, {
                    method: "POST",
                    headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conversationId, ...(stamp ? { "x-bili-pf-count": stamp } : {}) },
                    body: JSON.stringify(render(as, steps)),
                });
                stamp = r.headers.get("x-bili-pf-seq");
                const text = await r.text();
                assert.equal(r.status, 200, text);
                // Saves run behind the replies, one after another. Real turns are
                // seconds apart; here a slow disk lets several requests pass before
                // the first save, and the store misses what was said in between.
                // writeNow queues up last and saves the session as it is now.
                await store.writeNow(session());
                return last;
            },
            post: async (route, body) => {
                const r = await fetch(`${base}/__bili/plugin/${route}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId, ...body }) });
                return { status: r.status, json: (await r.json()) as Record<string, unknown> };
            },
            session,
        });
    } finally {
        proxy.close();
        proxy.closeAllConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeAllConnections?.();
        await once(upstream, "close");
        store.closeQuietly();
        delete process.env.TRILLION_DSH_AUTHORED_COMPACTION;
        if (unified === undefined) delete process.env.TRILLION_STORAGE_UNIFIED;
        else process.env.TRILLION_STORAGE_UNIFIED = unified;
        rmrf(dir);
    }
}

const filler = (tag: string): string => `${tag} ` + `${tag}-detail `.repeat(60);
function work(from: number, to: number): Step[] {
    const out: Step[] = [];
    for (let i = from; i < to; i++) out.push({ user: i === 2 ? `今天收到了天体望远镜的赤道仪包裹 ${filler("ask2x")}` : filler(`ask${i}x`) }, { call: `call_${i}`, args: { n: i }, result: filler(`result${i}x`) }, { say: filler(`reply${i}x`) });
    return out;
}
const checkpoint = (text: string): Step => ({ user: `This is an automatically generated checkpoint.\n\n${DSH_CHECKPOINT_OPEN_TAG}\n${text}\n\x3c/compacted-summary>` });

/** Refs of the messages whose text carries one of `tags`, from the last request. */
function refsOf(h: Harness, tags: string[]): string[] {
    const s = h.session();
    const original = s.transient?.pluginMessages?.original ?? [];
    return original.filter((m) => tags.some((t) => (m.text ?? "").includes(t))).map((m) => s.state.messageRefs.byRaw[m.id]!).sort();
}

/** Fold everything from `first` through `last` and append the call pair dsh records. */
async function fold(h: Harness, steps: Step[], first: string, last: string, summary: string): Promise<void> {
    const args = { content: [{ startId: refsOf(h, [first])[0], endId: refsOf(h, [last]).at(-1), topic: "work", summary: `${summary}: what was asked, what the tools returned and what was answered` }] };
    const r = await h.post("tool", { tool: "compress", args });
    assert.equal(r.json.blocksCreated, 1, JSON.stringify(r.json));
    steps.push({ call: `fold_${first}`, name: "compress", args, result: String(r.json.result) });
}

/** What dsh does with a plan: drop everything through the anchor result. */
function applyPlan(steps: Step[], plan: Record<string, unknown>): Step[] {
    const at = steps.findIndex((s) => "call" in s && s.call === plan.anchorCallId);
    assert.ok(at >= 0, "anchor is a tool call of this history");
    return [checkpoint(String(plan.text)), ...steps.slice(at + 1)];
}

/** decompress; a long block comes back as the path of a file. */
async function open(h: Harness, blockId: string): Promise<string> {
    const result = String((await h.post("tool", { tool: "decompress", args: { blockId } })).json.result);
    const file = /written to: (\S+)/.exec(result)?.[1];
    return file ? readFileSync(file, "utf8") : result;
}

async function historyOf(h: Harness, tag: string): Promise<{ hits: string; expanded: string }> {
    const reads = getStore().unifiedHistoryReads();
    assert.ok(reads, "unified store is on");
    const source = storeHistorySource(reads, { scope: "test" });
    const id = h.session().id;
    const sp = parseSearchRequest({ audience: "owner", conversationIds: [id], query: tag, limit: 5, includeUnfolded: true });
    assert.ok(sp.ok);
    const ep = parseExpandRequest({ audience: "owner", conversationId: id, ref: { start: "m00001", end: "m00006" } });
    assert.ok(ep.ok);
    return { hits: JSON.stringify(await searchHistory(source, sp.value)), expanded: JSON.stringify(await expandHistory(source, ep.value)) };
}

for (const wire of ["anthropic", "openai", "responses", "google"] as const) {
    test(`${wire}: an archive takes folded originals off the wire and keeps the ledger`, async () => {
        await withHarness(wire, async (h) => {
            const steps = work(0, 14);
            await h.send(steps);
            await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
            await h.send(steps);
            const before = structuredClone(steps);
            const refs = Object.keys(h.session().state.messageRefs.byRaw).length;

            const { json: plan } = await h.post("archive", {});
            assert.equal(plan.ok, true, JSON.stringify(plan));
            assert.equal(plan.anchorCallId, "call_4");
            assert.deepEqual(plan.blocks, ["b1"]);
            assert.ok(String(plan.text).startsWith(SNAPSHOT_TAG_PREFIX));
            assert.ok(String(plan.text).includes("[b1]") && String(plan.text).includes("SUMMARY-ONE"));
            assert.ok(!String(plan.text).includes("result4x-detail"), "no originals in the checkpoint");

            const after = applyPlan(steps, plan);
            const sent = await h.send(after);
            const s = h.session();
            assert.equal(sent.split("[Compressed conversation section]").length - 1, 1, "the summary is in the checkpoint and not rendered a second time");
            assert.ok(!sent.includes("result2x-detail"));
            assert.ok(sent.includes("result9x-detail"));
            assert.deepEqual((s.metadata[DSH_ARCHIVES_KEY] as { blocks: string[] }[]).map((a) => a.blocks), [["b1"]]);
            assert.equal(s.state.blocks.length, 1, "ledger kept");
            assert.equal(s.state.blocks[0]!.active, false);
            assert.ok(Object.keys(s.state.messageRefs.byRaw).length >= refs, "refs kept");

            assert.ok((await open(h, "b1")).includes("result2x-detail"));
            const found = await h.post("tool", { tool: "search_context", args: { query: "result2x" } });
            assert.ok(String(found.json.result).includes("result2x"), String(found.json.result).slice(0, 300));
            const history = await historyOf(h, "赤道仪包裹");
            assert.ok(history.hits.includes('"blockId":"b1"'), history.hits.slice(0, 400));
            assert.ok(history.expanded.includes("ask0x-detail"), history.expanded.slice(0, 400));

            // the next request is an ordinary one
            const landedAt = JSON.stringify(s.metadata[DSH_ARCHIVES_KEY]);
            after.push(...work(14, 15));
            await h.send(after);
            assert.equal(JSON.stringify(h.session().metadata[DSH_ARCHIVES_KEY]), landedAt);
            assert.equal(h.session().state.blocks[0]!.active, false);

            // rewind to before the archive: the originals are back, so is the fold
            const rewound = await h.send(before);
            assert.equal(h.session().state.blocks[0]!.active, true);
            assert.ok(!rewound.includes("result2x-detail"), "folded again, not sent in full");
        });
    });
}

test("a second archive carries the first one and the fold numbers go on", async () => {
    await withHarness("anthropic", async (h) => {
        let steps = work(0, 14);
        await h.send(steps);
        await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
        await h.send(steps);
        steps = applyPlan(steps, (await h.post("archive", {})).json);
        steps.push(...work(14, 24));
        await h.send(steps);
        // reply4x stays between the two folds: short enough to be copied
        await fold(h, steps, "ask5x", "result12x", "SUMMARY-TWO of the later work");
        await h.send(steps);
        const { json: plan } = await h.post("archive", {});
        assert.equal(plan.ok, true, JSON.stringify(plan));
        assert.deepEqual(plan.blocks, ["b1", "b2"]);
        const text = String(plan.text);
        assert.ok(text.indexOf("SUMMARY-ONE") < text.indexOf("reply4x-detail") && text.indexOf("reply4x-detail") < text.indexOf("SUMMARY-TWO"), "in order");
        assert.equal(text.split(SNAPSHOT_TAG_PREFIX).length - 1, 1, "one identity header");
        await h.send(applyPlan(steps, plan));
        assert.deepEqual((h.session().metadata[DSH_ARCHIVES_KEY] as { blocks: string[] }[]).map((a) => a.blocks), [["b1"], ["b1", "b2"]]);
        for (const [blockId, tag] of [["b1", "result2x-detail"], ["b2", "result9x-detail"]] as const) {
            assert.ok((await open(h, blockId)).includes(tag), blockId);
        }
    });
});

/** The two halves of a save: the session file, and the index the history API reads. */
function saving(): { file: { writeNow: (id: string, build: () => unknown) => Promise<void> }; index: { record: (...args: unknown[]) => void } } {
    const { store, shadow } = getStore() as unknown as { store: ReturnType<typeof saving>["file"]; shadow: ReturnType<typeof saving>["index"] };
    return { file: store, index: shadow };
}

test("the plan is not given before the originals it takes away are saved", async () => {
    await withHarness("anthropic", async (h) => {
        const { file } = saving();
        const writeNow = file.writeNow.bind(file);
        const steps = work(0, 14);
        await h.send(steps);
        await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
        await h.send(steps);
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        let started!: () => void;
        const saveStarted = new Promise<void>((resolve) => { started = resolve; });
        file.writeNow = async (id, build) => { started(); await held; return writeNow(id, build); };
        let answered = false;
        const asked = h.post("archive", {}).finally(() => { answered = true; });
        await saveStarted;
        for (let i = 0; i < 3; i++) assert.equal((await h.post("archive", { conversationId: "nobody" })).status, 404); // answers do get through meanwhile
        const early = answered;
        release();
        assert.equal(early, false);
        assert.equal((await asked).json.ok, true);
        assert.match((await historyOf(h, "赤道仪包裹")).hits, /"blockId":"b1"/, "in the store before dsh drops anything");
    });
});

for (const [last, savedBefore] of [["result4x", 0], ["reply4x", 5]] as const) {
    // reply4x: the archive ends after the next tool result, so it also takes messages no fold covers; only the folded ones are saved
    test(`no plan while the originals up to ${last} cannot be saved: dsh keeps them and asks again later`, async () => {
        await withHarness("anthropic", async (h) => {
            const { file, index } = saving();
            const writeNow = file.writeNow.bind(file);
            const record = index.record.bind(index);
            const steps = work(0, 14);
            if (savedBefore > 0) await h.send(steps.slice(0, savedBefore * 3));
            index.record = () => undefined; // a failed index write is only logged, the save goes through
            await h.send(steps);
            await fold(h, steps, "ask0x", last, "SUMMARY-ONE of the early work");
            await h.send(steps);
            assert.deepEqual((await h.post("archive", {})).json, { ok: false, reason: "not-saved" });
            index.record = record;
            file.writeNow = () => Promise.reject(new Error("disk full"));
            assert.deepEqual((await h.post("archive", {})).json, { ok: false, reason: "not-saved" });
            file.writeNow = writeNow;
            const { json: plan } = await h.post("archive", {});
            assert.equal(plan.ok, true, JSON.stringify(plan));
            await h.send(applyPlan(steps, plan));
            assert.match((await historyOf(h, "赤道仪包裹")).hits, /"blockId":"b1"/);
        });
    });
}

test("openai: the originals are found after an archive when the last request brought only its newest messages", async () => {
    const rollout = process.env.TRILLION_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK;
    process.env.TRILLION_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK = "1";
    try {
        await withHarness("openai", async (h) => {
            const steps = work(0, 14);
            await h.send(steps);
            await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
            await h.send(steps);
            const [ask, call] = work(14, 15);
            for (const step of [ask!, call!]) await h.send((steps.push(step), steps));
            const held = h.session().lastMessages!;
            assert.ok(held.length < 5, `the fast path keeps only the last window, got ${held.length}`);
            const { json: plan } = await h.post("archive", {});
            assert.equal(plan.ok, true, JSON.stringify(plan));
            await h.send(applyPlan(steps, plan));
            assert.match((await historyOf(h, "赤道仪包裹")).hits, /"blockId":"b1"/);
        });
    } finally {
        if (rollout === undefined) delete process.env.TRILLION_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK;
        else process.env.TRILLION_ROLLOUT_PLUGIN_FULL_RESEND_WATERMARK = rollout;
    }
});

for (const answered of [true, false]) {
    test(`messages withdrawn before the archive stay hidden from the history API${answered ? "" : ", also when the request without them got no answer"}`, async () => {
        await withHarness("anthropic", async (h) => {
            const steps = work(0, 14);
            const inside = { user: "把紫水晶吊坠藏在阁楼里了" };
            steps.splice(3, 0, inside);
            await h.send(steps);
            assert.match((await historyOf(h, "紫水晶吊坠")).hits, /"blockId"/, "found while it is there");
            await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
            await h.send(steps);
            steps.splice(steps.indexOf(inside), 1);
            if (answered) await h.send(steps);
            else {
                // what such a request leaves behind: its messages, but no view of it
                const session = h.session();
                snapshotMessages(session, session.transient!.pluginMessages!.original.filter((m) => m.text !== inside.user));
                markDirty(session);
                await getStore().writeNow(session);
            }
            await h.send(applyPlan(steps, (await h.post("archive", {})).json));
            assert.match((await historyOf(h, "赤道仪包裹")).hits, /"blockId":"b1"/);
            assert.doesNotMatch((await historyOf(h, "紫水晶吊坠")).hits, /"blockId"/);
        });
    });
}

for (const wire of ["anthropic", "openai", "responses", "google"] as const) {
    test(`${wire}: saying again what was said before the archive is a new message`, async () => {
        await withHarness(wire, async (h) => {
            const steps = work(0, 14);
            steps.splice(3, 0, { user: "晚安" }, { say: "好梦" });
            steps.splice(-2, 0, { user: "晚安" }, { say: "好梦" }); // also in the part that stays
            await h.send(steps);
            const refOf = (): string => refsOf(h, ["晚安"]).at(-1)!;
            const kept = refOf();
            await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
            await h.send(steps);
            const after = applyPlan(steps, (await h.post("archive", {})).json);
            await h.send(after);
            assert.equal((h.session().metadata[DSH_ARCHIVES_KEY] as unknown[]).length, 1, "landed although a repeat is still on the wire");
            assert.equal(refOf(), kept, "the one that stayed keeps its number");
            after.push({ user: "晚安" });
            const sent = await h.send(after);
            assert.equal(h.session().state.blocks[0]!.active, false, "b1 is not taken for live again");
            assert.equal(sent.split("晚安").length - 1, 2, "both reach the model");
            assert.notEqual(refOf(), kept);
        });
    });
}

for (const wire of ["anthropic", "openai", "responses", "google"] as const) {
    test(`${wire}: an archive lands although most of what it folded is said again later`, async () => {
        await withHarness(wire, async (h) => {
            const chat = (): Step[] => Array.from({ length: 10 }, (): Step[] => [{ user: "晚安" }, { say: "好梦" }]).flat();
            const steps = [...work(0, 2), ...chat(), ...work(2, 4), ...work(4, 14), ...chat(), ...work(14, 16)];
            await h.send(steps);
            await fold(h, steps, "ask0x", "result3x", "SUMMARY-ONE of the early work");
            await h.send(steps);
            const plan = (await h.post("archive", {})).json;
            assert.equal(plan.ok, true, JSON.stringify(plan));
            const after = applyPlan(steps, plan);
            for (let i = 0; i < 2; i++) {
                const sent = await h.send(after);
                assert.equal((h.session().metadata[DSH_ARCHIVES_KEY] as unknown[] | undefined)?.length, 1, "landed");
                assert.equal(h.session().state.blocks[0]!.active, false);
                assert.equal(sent.split("晚安").length - 1, 10, "what was said again is not folded with the first time");
                after.push({ user: filler("later1x") });
            }
        });
    });
}

test("switching to Gemini and back keeps folds, call pairs and what is visible", async () => {
    await withHarness("anthropic", async (h) => {
        const steps: Step[] = [];
        for (let i = 0; i < 6; i++) {
            // each fold starts with the thinking right after a compress receipt
            steps.push({ user: filler(`ask${i}x`) }, { call: `noop_${i}`, name: "compress", args: { content: [] }, result: "[Compression FAILED: range already covered]", failed: true });
            steps.push({ think: filler(`thought${i}x`) }, ...work(i + 10, i + 12).slice(1));
        }
        steps.push(...work(40, 44));
        await h.send(steps);
        for (let i = 0; i < 4; i++) {
            await fold(h, steps, `thought${i}x`, `result${i + 11}x`, `SUMMARY-${i} of the work`);
            await h.send(steps);
        }
        const covered = (): string => JSON.stringify(h.session().state.blocks.map((b) => [b.blockId, b.active, b.effectiveMessageIds]));
        const before = covered();
        const pairs = (body: string): void => {
            const { messages } = JSON.parse(body) as { messages: { content: { type: string; id?: string; tool_use_id?: string }[] | string }[] };
            const blocks = messages.flatMap((m) => typeof m.content === "string" ? [] : m.content);
            assert.deepEqual(blocks.filter((b) => b.type === "tool_use").map((b) => b.id).sort(), blocks.filter((b) => b.type === "tool_result").map((b) => b.tool_use_id).sort());
            assert.ok(!body.includes("[tool result unavailable]"));
        };
        for (let k = 0; k < 3; k++) {
            steps.push({ user: filler(`switch${k}x`) });
            const gemini = JSON.parse(await h.send(steps, "google")) as { contents: { role: string; parts: { functionCall?: unknown; thoughtSignature?: string }[] }[] };
            for (const c of gemini.contents) {
                const first = c.parts.find((p) => p.functionCall !== undefined);
                if (c.role === "model" && first) assert.equal(first.thoughtSignature, "skip_thought_signature_validator");
            }
            steps.push({ user: filler(`back${k}x`) });
            const sent = await h.send(steps);
            pairs(sent);
            assert.ok(!sent.includes("result11x-detail") && !sent.includes("thought0x-detail"), "what was folded stays folded");
            assert.equal(covered(), before, "every fold covers what it covered before the switch");
        }
        assert.ok((await open(h, "b1")).includes("result11x-detail"));
    });
});

for (const wire of ["anthropic", "openai", "responses", "google"] as const) {
    test(`${wire}: an archive landing with a lot of new history is not taken for a client rewrite`, async () => {
        await withHarness(wire, async (h) => {
            const steps = work(0, 24);
            await h.send(steps);
            await fold(h, steps, "ask0x", "result15x", "SUMMARY-ONE of the early work");
            await h.send(steps);
            const refs = structuredClone(h.session().state.messageRefs.byRaw);
            const after = applyPlan(steps, (await h.post("archive", {})).json);
            await h.send([...after, ...work(30, 60)]);
            const s = h.session();
            assert.deepEqual((s.metadata[DSH_ARCHIVES_KEY] as { blocks: string[] }[]).map((a) => a.blocks), [["b1"]]);
            assert.deepEqual([s.metadata.compactionBoundary, s.metadata.conflictEvents], [undefined, undefined]);
            for (const [id, ref] of Object.entries(refs)) assert.equal(s.state.messageRefs.byRaw[id], ref, "every number is kept");
            assert.ok((await open(h, "b1")).includes("result2x-detail"));
        });
    });
}

for (const wire of ["anthropic", "openai", "responses", "google"] as const) {
    test(`${wire}: a fold that reaches past the cut goes on folding what stays`, async () => {
        await withHarness(wire, async (h) => {
            const steps = work(0, 30);
            steps[42] = { user: `[image 1] ${filler("ask14x")}` };
            await h.send(steps);
            await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
            await h.send(steps);
            await fold(h, steps, "ask5x", "result9x", "SUMMARY-SMALL of some later work");
            await h.send(steps);
            await fold(h, steps, "ask5x", "result17x", "SUMMARY-TWO of the later work"); // merges b2
            await h.send(steps);
            assert.deepEqual(h.session().state.blocks.map((b) => [b.blockId, b.active, b.directBlockIds]), [["b1", true, []], ["b2", false, []], ["b3", true, ["b2"]]]);
            // the kernel never folds images: this one stays visible in the middle of b3
            const b3 = h.session().state.blocks[2]!;
            const image = h.session().transient!.pluginMessages!.original.find((m) => m.text?.startsWith("[image 1]"))!.id;
            for (const key of ["effectiveMessageIds", "directMessageIds"] as const) b3[key] = b3[key].filter((id) => id !== image);
            await h.send(steps);

            const opened = [await open(h, "b2"), await open(h, "b3")];
            const { json: plan } = await h.post("archive", {});
            assert.deepEqual([plan.ok, plan.blocks, plan.anchorCallId], [true, ["b1"], "call_13"], JSON.stringify(plan));
            assert.ok(!String(plan.text).includes("SUMMARY-TWO"));
            const after = applyPlan(steps, plan);
            for (const more of [[], [{ user: filler("later1x") }], [{ user: filler("later2x") }]]) {
                after.push(...more);
                const sent = await h.send(after);
                assert.equal(sent.split("[Compressed conversation section]").length - 1, 1, "only the archived one moved into the checkpoint");
                assert.ok(sent.includes("SUMMARY-ONE") && sent.includes("SUMMARY-TWO") && sent.includes("[image 1]"));
                assert.ok(!sent.includes("result8x-detail") && !sent.includes("result15x-detail"));
                const s = h.session();
                assert.deepEqual(s.state.blocks.map((b) => b.active), [false, false, true]);
                assert.equal(reconcileFoldCoverage(s, s.transient!.pluginMessages!.original as CoreMessage[]).missing, 0, "nobody looks for archived messages");
                assert.deepEqual([s.metadata.compactionBoundary, s.metadata.conflictEvents], [undefined, undefined]);
            }
            // b2 went whole, b3 in part: both still open as they did before the archive
            assert.deepEqual([await open(h, "b2"), await open(h, "b3")], opened);
            assert.ok(opened[0]!.includes("result8x-detail") && opened[1]!.includes("result15x-detail"));
            const found = await h.post("tool", { tool: "search_context", args: { query: "result8x" } });
            assert.ok(String(found.json.result).includes("result8x"));
            const reads = getStore().unifiedHistoryReads()!;
            const ep = parseExpandRequest({ audience: "owner", conversationId: h.session().id, ref: { start: "m00033", end: "m00034" } });
            assert.ok(ep.ok);
            assert.match(JSON.stringify(await expandHistory(storeHistorySource(reads, { scope: "test" }), ep.value)), /x-detail/);
        });
    });
}

for (const wire of ["anthropic", "openai", "responses", "google"] as const) {
    test(`${wire}: the outbound judge is quiet before a fold, behind folds and after an archive, and names every fault there`, async () => {
        const verdicts: JudgeVerdict[] = [];
        let fault: ((exit: CoreMessage[]) => CoreMessage[]) | undefined;
        let sent: CoreMessage[] = [];
        _setInvariantJudgeForTest(true, (v) => verdicts.push(v));
        _setInvariantJudgeFaultForTest((exit) => { sent = exit; return fault ? fault([...exit]) : exit; });
        try {
            await withHarness(wire, async (h) => {
                const judged = async (steps: Step[]): Promise<JudgeVerdict> => {
                    verdicts.length = 0;
                    await h.send(steps);
                    assert.equal(verdicts.length, 1);
                    return verdicts[0]!;
                };
                /** Every message still on the wire is compared, none is reported; then one is lost, changed or moved. */
                const probe = async (stage: string, steps: Step[]): Promise<void> => {
                    const quiet = await judged(steps);
                    assert.deepEqual(quiet.violations, [], stage);
                    assert.equal(quiet.folded, h.session().state.blocks.some((b) => b.active), stage);
                    const live = sent.map((m, at) => ({ at, tag: /\b(?:ask|reply)\d+x/.exec(m.text ?? "")?.[0], m }))
                        .filter(({ tag, m }) => tag && m.contentType === "text" && !m.text!.includes("SUMMARY-"));
                    assert.ok(live.length >= 10 && quiet.matched >= live.length, `${stage}: ${quiet.matched} compared of ${live.length}`);
                    const spots = [...new Set([0, 1, 2, Math.floor(live.length / 2), live.length - 2, live.length - 1])];
                    for (const spot of spots) {
                        const { at, tag } = live[spot]!;
                        fault = (exit) => exit.filter((_, i) => i !== at);
                        const lost = await judged(steps);
                        assert.deepEqual([lost.violations.length, lost.violations[0]?.kind], [1, "mid-history-drop"], `${stage}: ${tag} lost`);
                        assert.ok(lost.violations[0]!.detail.includes(tag!), lost.violations[0]!.detail);
                        fault = (exit) => exit.map((m, i) => (i === at ? { ...m, text: m.text!.replace("-detail", "-changed") } : m));
                        const changed = await judged(steps);
                        assert.deepEqual([changed.violations.length, changed.violations[0]?.kind], [1, "mid-history-rewrite"], `${stage}: ${tag} changed`);
                        assert.ok(changed.violations[0]!.detail.includes(tag!), changed.violations[0]!.detail);
                        const other = live[spot === live.length - 1 ? spot - 1 : spot + 1]!.at;
                        fault = (exit) => { [exit[at], exit[other]] = [exit[other]!, exit[at]!]; return exit; };
                        assert.equal((await judged(steps)).ok, false, `${stage}: ${tag} swapped with its neighbour`);
                        fault = undefined;
                    }
                };
                const steps = work(0, 24);
                await probe("nothing folded", steps);
                await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
                await probe("one fold", steps);
                await fold(h, steps, "ask8x", "result12x", "SUMMARY-TWO of the later work");
                steps.push(...work(24, 27));
                await probe("two folds with messages between them", steps);
                for (const own of ["SUMMARY-ONE", "SUMMARY-TWO"]) {
                    // Whatever carries it: a message, or the compress call and its answer.
                    fault = (exit) => {
                        const calls = new Set(exit.filter((m) => m.toolCallId && m.text?.includes(own)).map((m) => m.toolCallId));
                        return exit.filter((m) => !m.text?.includes(own) && !(m.toolCallId && calls.has(m.toolCallId)));
                    };
                    const { violations } = await judged(steps);
                    assert.deepEqual(violations.map((v) => v.kind), ["mid-history-drop"], `${own} lost`);
                    assert.match(violations[0]!.detail, /no summary stands in/);
                }
                fault = undefined;
                const { json: plan } = await h.post("archive", {});
                assert.equal(plan.ok, true, JSON.stringify(plan));
                const after = [...applyPlan(steps, plan), ...work(27, 30)];
                await probe("archived", after);
                fault = (exit) => exit.filter((m) => !m.text?.includes("SUMMARY-ONE"));
                assert.equal((await judged(after)).ok, false, "the checkpoint itself went missing");
            });
        } finally {
            _setInvariantJudgeFaultForTest(null);
            _setInvariantJudgeForTest(false);
        }
    });
}

test("the history API reads tens of thousands of archived messages without scanning them against each other", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "dsh-archive-rows-"));
    const store = UnifiedStore.open(path.join(dir, "index.db"));
    const raw = openSqliteDatabase(path.join(dir, "index.db")).db as unknown as { exec(sql: string): void; close(): void };
    try {
        // m1 was withdrawn long before the archive, m2..m30000 left with it, the rest is live; m2 has an older version.
        raw.exec(`
            INSERT INTO sessions (session_id, created_at, updated_at) VALUES ('s', 1, 1);
            INSERT INTO content (hash, byte_len, refcount, bytes) VALUES ('h', 2, 40000, x'7b7d'), ('old', 2, 1, x'7b7d');
            INSERT INTO messages (session_id, seq, msg_id, ref_num, role, content_hash, retired_at) VALUES ('s', 0, 'm2', 2, 'user', 'old', 1);
            WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 31000)
            INSERT INTO messages (session_id, seq, msg_id, ref_num, role, content_hash, retired_at)
            SELECT 's', i, 'm' || i, i, 'user', 'h', CASE WHEN i = 1 THEN 5 WHEN i <= 30000 THEN 200 END FROM n;`);
        const since = new Map(Array.from({ length: 30_001 }, (_, i) => [`m${i + 1}`, 100] as const));
        const began = performance.now();
        const archived = store.historyRetiredSince("s", since);
        assert.equal(archived.length, 29_999);
        assert.deepEqual(store.historyRefBounds("s", archived), { min: 2, max: 31_000 });
        assert.deepEqual(store.historyRows("s", -1, 3, archived).map((r) => r.seq), [2, 3, 4], "the last version of m2, and never m1");
        assert.deepEqual(store.historyRowsByRefRange("s", 29_999, 30_002, archived).map((r) => r.msgId), ["m29999", "m30000", "m30001", "m30002"]);
        assert.deepEqual(store.historyRefBounds("s"), { min: 30_001, max: 31_000 });
        assert.ok(performance.now() - began < 5000, `took ${Math.round(performance.now() - began)} ms`);
    } finally {
        raw.close();
        store.close();
        rmrf(dir);
    }
});

test("an archived block without a snapshot still opens, from the index", async () => {
    await withHarness("anthropic", async (h) => {
        const steps = work(0, 14);
        await h.send(steps);
        await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
        await h.send(steps);
        h.session().blockContents.delete("b1"); // what a storage migration leaves of old folds
        const before = await open(h, "b1");
        assert.ok(before.includes("result2x-detail"));
        await h.send(applyPlan(steps, (await h.post("archive", {})).json));
        assert.equal(h.session().state.blocks[0]!.active, false);
        const after = await open(h, "b1");
        for (const i of [0, 1, 2, 3, 4]) assert.ok(after.includes(`ask${i}x-detail`) && after.includes(`result${i}x-detail`) && before.includes(`ask${i}x-detail`));
        assert.ok(after.indexOf("ask0x") < after.indexOf("result0x") && after.indexOf("result0x") < after.indexOf("ask4x"), "in order");
        assert.ok(!after.includes("ask9x"));
    });
});

test("after a rewind the same fold can be archived again", async () => {
    await withHarness("anthropic", async (h) => {
        const steps = work(0, 14);
        await h.send(steps);
        await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
        await h.send(steps);
        for (let i = 0; i < 2; i++) {
            const { json: plan } = await h.post("archive", {});
            assert.equal(plan.ok, true);
            await h.send(applyPlan(steps, plan));
            assert.equal(h.session().state.blocks[0]!.active, false);
            assert.equal((h.session().metadata[DSH_ARCHIVES_KEY] as unknown[]).length, 1);
            await h.send(steps);
            assert.equal(h.session().state.blocks[0]!.active, true);
        }
    });
});

test("a checkpoint that is not exactly this session's archive does not count as one", async () => {
    await withHarness("anthropic", async (h) => {
        const steps = work(0, 14);
        await h.send(steps);
        await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
        await h.send(steps);
        const { json: plan } = await h.post("archive", {});
        const tail = applyPlan(steps, plan).slice(1);
        const id = h.session().id;
        // originals still on the wire: someone quoted the tag
        await h.send([checkpoint(String(plan.text)), ...steps]);
        assert.equal(h.session().metadata[DSH_ARCHIVES_KEY], undefined);
        // another session's header, then an unknown block
        await h.send([checkpoint(String(plan.text).replace(`conv="${id}"`, 'conv="someone-else"')), ...tail]);
        assert.equal(h.session().metadata[DSH_ARCHIVES_KEY], undefined);
        await h.send([checkpoint(String(plan.text).replace('blocks="b1"', 'blocks="b99"')), ...tail]);
        assert.equal(h.session().metadata[DSH_ARCHIVES_KEY], undefined);
    });
});

test("no plan: nothing folded, authored compaction off, or too much unfolded text in between", async () => {
    await withHarness("anthropic", async (h) => {
        assert.equal((await h.post("archive", {})).status, 404);
        const steps: Step[] = [{ user: `BIGx ${"unfolded text ".repeat(5000)}` }, ...work(0, 14)];
        await h.send(steps);
        assert.deepEqual((await h.post("archive", {})).json, { ok: false, reason: "nothing-folded" });
        await fold(h, steps, "ask0x", "result4x", "SUMMARY-ONE of the early work");
        await h.send(steps);
        const { json } = await h.post("archive", {});
        assert.deepEqual([json.ok, json.reason], [false, "no-safe-cut"]);
        assert.match(String(json.at), /^m00001 \(\d+ of \d+: too much unfolded text\)$/);
        const view = h.session().transient!.pluginMessages!;
        view.original.find((m) => m.text?.includes("BIGx"))!.text = "short";
        assert.equal(planDshArchive(h.session()).ok, true);
        view.original.find((m) => m.text === "short")!.text = "look [image: a.png]";
        assert.equal(planDshArchive(h.session()).ok, false, "a picture cannot be copied as text");
        process.env.TRILLION_DSH_AUTHORED_COMPACTION = "0";
        assert.deepEqual((await h.post("archive", {})).json, { ok: false, reason: "disabled" });
    });
});

test("folds that share messages are archived together or not at all", () => {
    const call = (n: number) => [
        { id: `c${n}`, role: "assistant", contentType: "tool-call", toolCallId: `t${n}`, text: "{}" },
        { id: `r${n}`, role: "tool", contentType: "tool-result", toolCallId: `t${n}`, text: `out ${n}` },
    ];
    const block = (blockId: string, effectiveMessageIds: string[]) => ({ blockId, active: true, summary: `sum ${blockId}`, effectiveMessageIds, directBlockIds: [] });
    const plan = (blocks: ReturnType<typeof block>[]) => {
        const original = [1, 2, 3, 4, 5, 6].flatMap(call);
        const covered = new Set(blocks.flatMap((b) => b.effectiveMessageIds));
        const session = { id: "s", metadata: {}, state: { blocks, messageRefs: { byRaw: {} } }, transient: { pluginMessages: { original, processed: original.filter((m) => !covered.has(m.id)) } } };
        return planDshArchive(session as unknown as Session);
    };
    const apart = plan([block("b1", ["c1", "r1", "c2", "r2"]), block("b2", ["c3", "r3", "c4"])]);
    assert.ok(apart.ok);
    // b2 ends on a call: its result is copied and the cut goes behind it
    assert.deepEqual([apart.anchorCallId, apart.blocks], ["t4", ["b1", "b2"]]);
    assert.ok(apart.text.includes("out 4") && !apart.text.includes("out 5"));
    const shared = plan([block("b1", ["c1", "r1", "c2", "r2", "c6"]), block("b2", ["c3", "r3"])]);
    assert.ok(shared.ok);
    assert.equal(shared.anchorCallId, "t6", "not before the last message of b1");
    const overlap = plan([block("b1", ["c1", "r1", "c2", "r2", "c3"]), block("b2", ["c3", "r3", "c4", "r4"])]);
    assert.ok(overlap.ok);
    assert.deepEqual([overlap.anchorCallId, overlap.blocks], ["t4", ["b1", "b2"]], "no cut between r2 and c3");
});

test("a tool call nobody answered does not keep an archive from happening", () => {
    const ids = ["c1", "lost", "c2", "r2", "r1", "c3", "r3"];
    const original = ids.map((id) => id === "lost" || id.startsWith("c")
        ? { id, role: "assistant", contentType: "tool-call", toolCallId: id.replace("c", "t"), text: "{}" }
        : { id, role: "tool", contentType: "tool-result", toolCallId: id.replace("r", "t"), text: "out" });
    const session = { id: "s", metadata: {}, state: { blocks: [{ blockId: "b1", active: true, summary: "sum", effectiveMessageIds: ids.slice(0, 4), directBlockIds: [] }], messageRefs: { byRaw: {} } }, transient: { pluginMessages: { original, processed: original.slice(4) } } };
    const plan = planDshArchive(session as unknown as Session);
    assert.ok(plan.ok, JSON.stringify(plan));
    assert.equal(plan.anchorCallId, "t1", "still not before the result of c1");
});

test("the last request is put back for the save, but only while it is the session's newest and still has the anchor", () => {
    const original = ["c1", "r1", "c2", "r2"].map((id) => ({ id, role: id.startsWith("c") ? "assistant" : "tool", contentType: id.startsWith("c") ? "tool-call" : "tool-result", toolCallId: `t${id[1]}`, text: "x" }));
    const hold = (anchor: string, over: { inFlight?: number; snapshots?: number } = {}): { ids: string[] | null; putBack: boolean } => {
        const session = { inFlight: over.inFlight ?? 0, lastMessages: [], lastMessagesFolded: true, transient: { pluginMessages: { original, processed: original, snapshot: 1 }, snapshots: over.snapshots ?? 1 } } as unknown as Session;
        const ids = holdArchivedOriginals(session, anchor);
        return { ids, putBack: session.lastMessages === (original as unknown) && session.lastMessagesFolded === false };
    };
    assert.deepEqual(hold("t1"), { ids: ["c1", "r1"], putBack: true });
    assert.deepEqual(hold("t1", { inFlight: 1 }), { ids: ["c1", "r1"], putBack: false }, "a running request has its own messages there");
    assert.deepEqual(hold("t1", { snapshots: 2 }), { ids: ["c1", "r1"], putBack: false }, "a later request got no answer");
    assert.deepEqual(hold("gone"), { ids: null, putBack: false }, "an anchor nobody knows is not an archive without originals");
});

// -------------------------------------------------------------- plugin half

type Event = { seq: number; type: string; data: Record<string, unknown>; options?: { surfaceOp?: { startSeq: number; endSeq: number } } };

function fakeAgent(rounds: number) {
    const events: Event[] = [];
    const surface = { nodes: [] as number[] };
    const session = {
        id: "s1",
        surface,
        eventAt: (seq: number) => events[seq],
        append(type: string, data: unknown, options?: unknown) {
            const event = { seq: events.length, type, data: data as Record<string, unknown>, options: options as Event["options"] };
            events.push(event);
            const op = event.options?.surfaceOp;
            if (op) surface.nodes.splice(surface.nodes.indexOf(op.startSeq), surface.nodes.indexOf(op.endSeq) - surface.nodes.indexOf(op.startSeq) + 1, event.seq);
            else if (/message$|result$/.test(type)) surface.nodes.push(event.seq);
            return event;
        },
    };
    session.append("system/message", {});
    for (let i = 0; i < rounds; i++) {
        session.append("assistant/message", { message: { content: [{ type: "tool-call", id: `c${i}` }] } });
        session.append("tool/result", { message: { toolCallId: `c${i}`, content: [] } });
    }
    return { session, events, runMaintenance: (job: (signal: AbortSignal) => Promise<void>) => job(new AbortController().signal) };
}

async function withPlanner(reply: () => unknown | Promise<unknown>, fn: (base: string, asked: () => number) => Promise<void>): Promise<void> {
    let asked = 0;
    const server = http.createServer(async (req, res) => {
        req.resume();
        asked++;
        const body = JSON.stringify(await reply());
        res.writeHead(200, { "content-type": "application/json" });
        res.end(body);
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
        await fn(`http://127.0.0.1:${(server.address() as { port: number }).port}`, () => asked);
    } finally {
        server.close();
        server.closeAllConnections();
    }
}

test("plugin: turning compression off cancels a pending archive and prevents new ones", async () => {
    let enabled = true;
    await withPlanner(() => {
        enabled = false;
        return { ok: true, anchorCallId: "c14", text: "TEXT", tokens: 12 };
    }, async (base, asked) => {
        const agent = fakeAgent(20);
        const raw = agent.events.length;
        const onStatus = createDshArchiver({ base: () => base, flush: () => assert.fail(), minNodes: 20, enabled: () => enabled });
        await onStatus({ agent, status: "idle" });
        await onStatus({ agent, status: "idle" });
        assert.equal(asked(), 1);
        assert.equal(agent.events.length, raw);
    });
});

test("plugin: an idle, long session gets one closed compaction transaction", async () => {
    await withPlanner(() => ({ ok: true, anchorCallId: "c14", text: "TEXT", tokens: 12.4 }), async (base, asked) => {
        const agent = fakeAgent(20);
        const flushed: unknown[] = [];
        const onStatus = createDshArchiver({ base: () => base, flush: (s) => flushed.push(s), minNodes: 20, retryGrowth: 10 });
        await onStatus({ agent, status: "running" });
        assert.equal(asked(), 0);
        const raw = agent.events.length;
        await onStatus({ agent, status: "idle" });
        assert.deepEqual(agent.events.slice(raw).map((e) => e.type), ["compaction/start", "compaction/summary", "user/message", "compaction/end"]);
        const [start, summary, message, end] = agent.events.slice(raw) as [Event, Event, Event, Event];
        assert.equal(new Set([start, summary, end].map((e) => e.data.compactionId)).size, 1);
        assert.deepEqual(summary.data.shadowedSeqs, Array.from({ length: 30 }, (_, i) => i + 1), "everything after the system prompt through c14's result");
        assert.equal(summary.data.shadowedTokenCount, 12);
        assert.equal(end.data.error, undefined);
        assert.equal((message.data.content as unknown[]).length, 1);
        assert.ok(agent.events.slice(0, raw).every((e, i) => e.seq === i), "originals keep their place in the log");
        assert.deepEqual(agent.session.surface.nodes, [0, message.seq, ...Array.from({ length: 10 }, (_, i) => i + 31)]);
        assert.deepEqual(flushed, [agent.session]);
        await onStatus({ agent, status: "idle" });
        assert.equal(asked(), 1, "short again");
    });
});

test("plugin: leaves the session alone when it cannot archive, and does not ask every turn", async () => {
    await withPlanner(() => ({ ok: false, reason: "no-safe-cut" }), async (base, asked) => {
        const agent = fakeAgent(20);
        const raw = agent.events.length;
        const onStatus = createDshArchiver({ base: () => base, flush: () => undefined, minNodes: 20, retryGrowth: 10 });
        await onStatus({ agent, status: "idle" });
        await onStatus({ agent, status: "idle" });
        assert.equal(asked(), 1);
        for (let i = 0; i < 10; i++) agent.session.append("user/message", {});
        await onStatus({ agent, status: "idle" });
        assert.equal(asked(), 2);
        assert.equal(agent.events.length, raw + 10);
    });
    // busy agent, unknown anchor, too little to archive
    for (const plan of [{ ok: true, anchorCallId: "nope", text: "T" }, { ok: true, anchorCallId: "c3", text: "T" }]) {
        await withPlanner(() => plan, async (base) => {
            const agent = fakeAgent(20);
            const raw = agent.events.length;
            await createDshArchiver({ base: () => base, flush: () => undefined, minNodes: 20 })({ agent, status: "idle" });
            await createDshArchiver({ base: () => base, flush: () => undefined, minNodes: 20 })({ agent: { ...agent, runMaintenance: () => Promise.reject(new Error("already has active work")) }, status: "idle" });
            assert.equal(agent.events.length, raw);
        });
    }
});

test("plugin: a slow plan holds up nobody, and a missed one is asked for again at the next idle", async () => {
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    await withPlanner(async () => { await gate; return { ok: true, anchorCallId: "c14", text: "TEXT", tokens: 1 }; }, async (base, asked) => {
        const agent = fakeAgent(20);
        let windows = 0;
        const runMaintenance = agent.runMaintenance;
        agent.runMaintenance = (job) => { windows++; return runMaintenance(job); };
        const onStatus = createDshArchiver({ base: () => base, flush: () => undefined, minNodes: 20, retryGrowth: 10, planTimeoutMs: 300 });
        const raw = agent.events.length;
        await onStatus({ agent, status: "idle" });
        assert.deepEqual([asked(), windows, agent.events.length], [1, 0, raw], "timed out without ever holding the agent");

        const pending = onStatus({ agent, status: "idle" });
        await onStatus({ agent, status: "idle" });
        agent.session.append("user/message", {});
        release();
        await pending;
        assert.deepEqual([asked(), agent.events.length], [2, raw + 1], "one plan at a time; a session that moved on is left alone");

        await onStatus({ agent, status: "idle" });
        assert.equal(asked(), 3);
        assert.equal(agent.events.at(-1)!.type, "compaction/end");
    });
});

test("plugin: a cut never separates a tool call from its result", () => {
    const { session } = fakeAgent(2);
    session.append("assistant/message", { message: { content: [{ type: "tool-call", id: "x" }, { type: "tool-call", id: "y" }] } });
    session.append("tool/result", { message: { toolCallId: "x", content: [] } });
    session.append("tool/result", { message: { toolCallId: "y", content: [] } });
    assert.equal(archiveSpan(session, "x"), null);
    assert.equal(archiveSpan(session, "y")?.length, 7);
    session.append("assistant/message", { message: { content: [{ type: "tool-call", id: "lost" }] } });
    session.append("assistant/message", { message: { content: [{ type: "tool-call", id: "z" }] } });
    session.append("tool/result", { message: { toolCallId: "z", content: [] } });
    assert.equal(archiveSpan(session, "z")?.length, 10, "a call without any result goes with the rest");
});

test("plugin: a failed write still closes the compaction it opened", async () => {
    await withPlanner(() => ({ ok: true, anchorCallId: "c14", text: "TEXT", tokens: 1 }), async (base) => {
        const agent = fakeAgent(20);
        const raw = agent.events.length;
        const append = agent.session.append;
        agent.session.append = function (type: string, data: unknown, options?: unknown) {
            if (type === "user/message") throw new Error("refused");
            return append.call(this, type, data, options);
        };
        await createDshArchiver({ base: () => base, flush: () => undefined, minNodes: 20 })({ agent, status: "idle" });
        assert.deepEqual(agent.events.slice(raw).map((e) => e.type), ["compaction/start", "compaction/summary", "compaction/end"]);
        assert.match(String(agent.events.at(-1)!.data.error), /refused/);
    });
});
