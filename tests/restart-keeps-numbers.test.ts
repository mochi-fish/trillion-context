// The first restart of a conversation must not renumber what was already sent.
// The number is part of the message text on the wire, so a new one makes the
// provider read everything from there on again. A compress exchange takes two
// rows in the store and no number: from the first fold on the numbers and the
// rows differ, and the ledger alignment at a cold load (#4316 PR3/3) used to
// "correct" that once per conversation. It stays for sessions that were
// numbered before it existed.
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import test from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

process.env.NODE_ENV = "test";
process.env.TRILLION_STORAGE_UNIFIED = "full";

import { defaultConfig, type CompressionState } from "acp-kernel";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest, getStore } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { _resetSessionsForTest, listSessions, resetSessionCompression, type Session } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

type Msg = { role: "user" | "assistant"; content: Record<string, unknown>[] };
const CONV = "conv-restart-numbers";
const text = (role: Msg["role"], tag: string): Msg => ({ role, content: [{ type: "text", text: `${tag} ${`${tag}-detail `.repeat(60)}` }] });
const tool = (id: string, name: string, input: unknown, output: string): Msg[] => [
    { role: "assistant", content: [{ type: "tool_use", id, name, input }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: output }] },
];
const work = (from: number, to: number): Msg[] => Array.from({ length: to - from }, (_, k) => [text("user", `ask${from + k}x`), ...tool(`call_${from + k}`, "run", { n: from + k }, `result${from + k}x ok`), text("assistant", `reply${from + k}x`)]).flat();

interface Harness {
    send: (messages: Msg[]) => Promise<Msg[]>;
    compress: (messages: Msg[], first: string, last: string) => Promise<void>;
    /** Save, forget everything in memory, open the same files again. */
    restart: () => Promise<void>;
    session: () => Session;
}

async function withDsh(fn: (h: Harness) => Promise<void>): Promise<void> {
    const dir = mkdtempSync(path.join(tmpdir(), "restart-numbers-"));
    let last = "";
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            last = Buffer.concat(chunks).toString("utf8");
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "m", type: "message", role: "assistant", model: "test-model", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 5, output_tokens: 1 } }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const up = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
    const open = (): void => {
        _resetSessionsForTest();
        _setStoreForTest(new SessionStore({ dir, debounceMs: 0 }));
    };
    open();
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1", routes: { [up]: { models: { "test-model": { context: 400_000 } } } },
        modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000), compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" }, sessionHeader: "x-acp-session",
        log: false, debug: false, passthrough: false, passthroughSource: null, autoUpdate: false, autoRestartOnUpdate: false,
        updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false, compat: { roles: {} }, streamErrorShape: "protocol", mitm: { enabled: false, domains: [] },
    } as unknown as ProxyOptions);
    await once(proxy, "listening");
    const base = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const session = (): Session => listSessions().find((s) => s.id.includes(CONV))!;
    try {
        await fn({
            session,
            send: async (messages) => {
                const r = await fetch(`${base}/bili/${up}/v1/messages`, {
                    method: "POST", headers: { "content-type": "application/json", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": CONV },
                    body: JSON.stringify({ model: "test-model", max_tokens: 1024, system: "sys", messages }),
                });
                assert.equal(r.status, 200, await r.text());
                await getStore().writeNow(session());
                return (JSON.parse(last) as { messages: Msg[] }).messages;
            },
            compress: async (messages, first, lastTag) => {
                const s = session();
                const refs = s.transient!.pluginMessages!.original.filter((m) => m.text?.startsWith(first) || m.text?.startsWith(lastTag)).map((m) => s.state.messageRefs.byRaw[m.id]!);
                const input = { content: [{ startId: refs[0], endId: refs.at(-1), topic: "work", summary: `What was asked from ${first} to ${lastTag}, what the tools returned and what was answered` }] };
                const r = await fetch(`${base}/__bili/plugin/tool`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ conversationId: CONV, tool: "compress", args: input }) });
                const done = (await r.json()) as { blocksCreated?: number; result?: string };
                assert.equal(done.blocksCreated, 1, JSON.stringify(done));
                messages.push(...tool(`fold_${first}`, "compress", input, String(done.result)));
            },
            restart: async () => {
                await getStore().writeNow(session());
                getStore().closeQuietly();
                open();
            },
        });
    } finally {
        proxy.close();
        proxy.closeAllConnections?.();
        await once(proxy, "close");
        upstream.close();
        upstream.closeAllConnections?.();
        await once(upstream, "close");
        getStore().closeQuietly();
        rmrf(dir);
    }
}

/** Two folds with messages between and after them, sent once more after a restart. */
async function overRestart(h: Harness, before?: (session: Session) => void): Promise<{ sent: Msg[]; again: Msg[]; history: Msg[] }> {
    const history = work(0, 16);
    await h.send(history);
    await h.compress(history, "ask1x", "reply4x");
    history.push(...work(16, 20));
    await h.send(history);
    await h.compress(history, "ask8x", "reply11x");
    history.push(...work(20, 23));
    const sent = await h.send(history);
    before?.(h.session());
    await h.restart();
    history.push(...work(23, 24));
    return { sent, again: await h.send(history), history };
}

test("a restart sends every earlier message with the number it had", async () => {
    await withDsh(async (h) => {
        const { sent, again, history } = await overRestart(h);
        assert.match(JSON.stringify(sent), /ask22x/);
        assert.deepEqual(again.slice(0, sent.length), sent);
        assert.equal(h.session().restampSuperseded, undefined);
        // New messages go on counting, and the next restart changes nothing either.
        const numbers = (msgs: Msg[]): number[] => [...JSON.stringify(msgs).matchAll(/>m(\d{5})\x3c\/acp>/g)].map((m) => Number(m[1]));
        const used = numbers(again);
        assert.ok(used.length > 30 && used.every((n, i) => i === 0 || n > used[i - 1]!), `in order: ${used.join(" ")}`);
        await h.restart();
        history.push(...work(24, 25));
        assert.deepEqual((await h.send(history)).slice(0, again.length), again);
    });
});

test("a conversation that starts over keeps its new numbers as well", async () => {
    await withDsh(async (h) => {
        await h.send(work(0, 3));
        resetSessionCompression(h.session());
        const { sent, again } = await overRestart(h);
        assert.deepEqual(again.slice(0, sent.length), sent);
    });
});

test("a session numbered before the alignment existed is still aligned, once", async () => {
    await withDsh(async (h) => {
        // What an older version left on disk: the same state without the mark.
        const { sent, again, history } = await overRestart(h, (s) => { delete (s.state as CompressionState).refLedgerAligned; });
        assert.notDeepEqual(again.slice(0, sent.length), sent);
        assert.ok(h.session().restampSuperseded!.size > 0);
        assert.equal(h.session().state.refLedgerAligned, true);
        await h.restart();
        history.push(...work(24, 25));
        assert.deepEqual((await h.send(history)).slice(0, again.length), again);
    });
});
