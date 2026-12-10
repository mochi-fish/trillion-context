// History API v1 (mochi-fish/trillion-context#2) on the real proxy: the
// admin-surface mount (loopback / tunnel / Host-Origin gates + token), the
// token file lifecycle, the knob (history.enabled / TRILLION_HISTORY), the
// 400/401/403/404/405/413/503 paths and that serving it writes nothing and
// loads nothing (store rows, session_ext, the session map). Synthetic data,
// temp dirs, port 0.
process.env.TRILLION_STORAGE_UNIFIED = "full";
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { listSessions, peekSession } from "../src/session.ts";
import { stateDir } from "../src/paths.ts";
import { serveHistory, historyRouteOf } from "../src/history/http.ts";
import { HistoryStoreError } from "../src/history/core.ts";
import type { UnifiedStore } from "../src/storage/store.ts";
import { seedHistoryFixture, T0 } from "./helpers/history-store-fixture.ts";

const root = mkdtempSync(path.join(tmpdir(), "history-endpoint-"));
const configPath = path.join(root, "trillion-context.json");
writeFileSync(configPath, "{\"providers\":{}}\n", "utf8");
process.env.TRILLION_CONFIG_FILE = configPath;
const store = new SessionStore({ enabled: true, dir: path.join(root, "sessions"), debounceMs: 0 });
_setStoreForTest(store);
setRegistryForTest({});
const unified = store.unifiedHistoryReads() as unknown as UnifiedStore;
assert.ok(unified, "full mode opens the unified store");
seedHistoryFixture(unified, { archiveDir: path.join(root, "archive") });
const tokenFile = (): string => path.join(stateDir(), "history-token");

test.after(async () => {
    await store.closeQuietly();
    _setStoreForTest(new SessionStore({ enabled: false }));
    delete process.env.TRILLION_CONFIG_FILE;
    delete process.env.TRILLION_HISTORY;
    rmSync(root, { recursive: true, force: true });
});

function proxyOpts(): ProxyOptions {
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1:1",
        routes: {},
        proxy: "",
        proxyMode: "direct",
        proxySource: "direct",
        modelContextLimit: 400_000,
        kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: false,
        debug: false,
        passthrough: false,
        autoUpdate: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        mitm: { enabled: false, domains: [] },
    } as ProxyOptions;
}

interface Reply { status: number; body: string; json: () => Record<string, unknown> }

function call(port: number, method: string, urlPath: string, headers: Record<string, string> = {}, body?: string | Buffer): Promise<Reply> {
    const { promise, resolve, reject } = Promise.withResolvers<Reply>();
    const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers: { host: `127.0.0.1:${port}`, ...headers }, agent: false }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            resolve({ status: res.statusCode ?? 0, body: text, json: () => JSON.parse(text) as Record<string, unknown> });
        });
    });
    req.once("error", reject);
    if (body !== undefined) req.end(body);
    else req.end();
    return promise;
}

async function start(): Promise<{ server: http.Server; port: number }> {
    const server = await startServer(proxyOpts());
    if (!server.listening) await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    // wait for boot (the generic health turns 200 after registration)
    for (let i = 0; i < 200; i++) {
        const h = await call(port, "GET", "/__bili/health");
        if (h.status === 200) break;
        await new Promise((r) => setTimeout(r, 25));
    }
    return { server, port };
}

async function stop(server: http.Server): Promise<void> {
    server.closeAllConnections?.();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
}

const snapshot = (): string => {
    const db = (unified as unknown as { db: { prepare(sql: string): { all(): unknown[]; get(): unknown } } }).db;
    return JSON.stringify({
        changes: db.prepare("SELECT total_changes() AS n").get(),
        sessions: db.prepare("SELECT * FROM sessions ORDER BY session_id").all(),
        ext: db.prepare("SELECT * FROM session_ext ORDER BY session_id, key").all(),
        blocks: db.prepare("SELECT session_id, block_id, active, payload_json FROM blocks ORDER BY session_id, block_id").all(),
    });
};

test("history API on the proxy: token file, auth, gates, contract paths, zero writes", async () => {
    const { server, port } = await start();
    try {
        // token file: one line of 64 lowercase hex, fresh per start, 0600 on POSIX
        const raw = readFileSync(tokenFile(), "utf8");
        assert.match(raw, /^[0-9a-f]{64}\n$/);
        if (process.platform !== "win32") assert.equal(statSync(tokenFile()).mode & 0o777, 0o600);
        const token = raw.trim();
        const auth = { "x-trillion-token": token };
        const post = (p: string, body: unknown, h: Record<string, string> = {}): Promise<Reply> =>
            call(port, "POST", p, { ...auth, "content-type": "application/json", ...h }, typeof body === "string" ? body : JSON.stringify(body));

        const before = snapshot();
        const sessionsBefore = listSessions().length;

        // 401: no token, wrong token (same length), legacy spelling of the header works
        assert.equal((await call(port, "GET", "/__trillion/v1/history/health")).status, 401);
        const wrong = await call(port, "GET", "/__trillion/v1/history/health", { "x-trillion-token": "0".repeat(64) });
        assert.equal(wrong.status, 401);
        assert.deepEqual(Object.keys(wrong.json()).sort(), ["error", "message"]);
        assert.equal((await call(port, "GET", "/__bili/v1/history/health", { "x-bili-token": token })).status, 200);

        // health
        const h = await call(port, "GET", "/__trillion/v1/history/health", auth);
        assert.equal(h.status, 200);
        assert.deepEqual(h.json(), { v: 1, ready: true, indexState: "ready" });

        // admin gates come first: foreign Host / Origin, tunnel marker → 403
        assert.equal((await call(port, "GET", "/__trillion/v1/history/health", { ...auth, host: `evil.example:${port}` })).status, 403);
        assert.equal((await call(port, "GET", "/__trillion/v1/history/health", { ...auth, origin: "http://evil.example" })).status, 403);
        assert.equal((await call(port, "GET", "/__trillion/v1/history/health", { ...auth, "x-trillion-tunnel": "1" })).status, 403);

        // search
        const s = await post("/__trillion/v1/history/search", { query: "帐篷", conversationIds: ["conv-a", "conv-b", "conv-a|sub:0123abcd"], audience: "owner" });
        assert.equal(s.status, 200);
        const sj = s.json() as { v: number; results: Array<{ conversationId: string; blockId: string; ref: { start: string; end: string } }>; perConversation: Array<{ state: string }> };
        assert.equal(sj.v, 1);
        assert.ok(sj.results.some((x) => x.conversationId === "conv-a" && x.blockId === "b1"));
        assert.deepEqual(sj.results.find((x) => x.blockId === "b1")!.ref, { start: "m00001", end: "m00006" });
        assert.ok(sj.results.some((x) => x.conversationId === "conv-b" && x.blockId === "c1"));
        assert.deepEqual(sj.perConversation.map((p) => p.state), ["ok", "ok", "unknown_conversation"]);
        assert.equal(s.json().tooBroad, undefined);
        const broad = await post("/__trillion/v1/history/search", { query: "怎么样", conversationIds: ["conv-a"], audience: "owner" });
        assert.equal(broad.status, 200);
        assert.deepEqual(broad.json().results, []);
        assert.equal(broad.json().tooBroad, true);
        assert.equal(typeof broad.json().notice, "string");
        const timeWindow = await post("/__trillion/v1/history/search", { conversationIds: ["conv-a", "conv-b"], audience: "owner", since: new Date(T0 + 4 * 86_400_000).toISOString() });
        assert.deepEqual((timeWindow.json().results as Array<{ blockId: string }>).map((x) => x.blockId), ["c1"]);

        // expand
        const e = await post("/__trillion/v1/history/expand", { conversationId: "conv-a", blockId: "b1", audience: "owner" });
        assert.equal(e.status, 200);
        assert.deepEqual((e.json().messages as Array<{ ref: string }>).map((m) => m.ref), ["m00001", "m00002", "m00004", "m00005", "m00006"]);
        assert.ok(!e.body.includes("PRIVATE-REASONING-SENTINEL"));
        const arch = await post("/__trillion/v1/history/expand", { conversationId: "conv-z", ref: { start: "m00001", end: "m00001" }, audience: "owner" });
        assert.deepEqual(arch.json().missing, [{ start: "m00001", end: "m00001", reason: "archived" }]);
        const byRef = await post("/__trillion/v1/history/expand", { conversationId: "conv-a", ref: { start: "m00001", end: "m00006" }, audience: "owner" });
        assert.deepEqual(byRef.json(), e.json(), "the block's m-ref range expands to the same messages");

        // aggregate
        const ag = await post("/__trillion/v1/history/aggregate", { mode: "by_day", query: "帐篷", conversationIds: ["conv-a", "conv-b"], audience: "owner" });
        assert.equal(ag.status, 200, ag.body);
        const agj = ag.json() as { v: number; mode: string; summary: { totalMessages: number; distinctDays: number; maxDayGap: number }; buckets: Array<{ count: number }> };
        assert.equal(agj.v, 1);
        assert.equal(agj.mode, "by_day");
        assert.equal(agj.summary.totalMessages, 3);
        assert.equal(agj.summary.distinctDays, 2);
        assert.equal(agj.summary.maxDayGap, 5);
        assert.deepEqual(agj.buckets.map((b) => b.count), [1, 2]);

        // 400 / 403 / 404 / 405 / 413
        const nine = Array.from({ length: 9 }, (_, i) => `c${i}`);
        const cases: Array<[Promise<Reply>, number, string]> = [
            [post("/__trillion/v1/history/search", { conversationIds: nine, audience: "owner" }), 400, "bad_request"],
            [post("/__trillion/v1/history/search", { conversationIds: ["conv-a"], audience: "owner", limit: 21 }), 400, "bad_request"],
            [post("/__trillion/v1/history/search", "{not json"), 400, "bad_request"],
            [post("/__trillion/v1/history/expand", { conversationId: "conv-a", ref: { start: "m00009", end: "m00002" }, audience: "owner" }), 400, "bad_request"],
            [post("/__trillion/v1/history/expand", { conversationId: "conv-a", ref: { start: "b1", end: "m00002" }, audience: "owner" }), 400, "bad_request"],
            [post("/__trillion/v1/history/search", { conversationIds: ["conv-a"], audience: "group" }), 403, "forbidden_audience"],
            [post("/__trillion/v1/history/aggregate", { conversationIds: ["conv-a"], audience: "group" }), 403, "forbidden_audience"],
            [post("/__trillion/v1/history/aggregate", { conversationIds: ["conv-a"], audience: "owner", mode: "bogus" }), 400, "bad_request"],
            [post("/__trillion/v1/history/search", { conversationIds: ["conv-a"] }), 403, "forbidden_audience"],
            [post("/__trillion/v1/history/expand", { conversationId: "conv-a", blockId: "nope", audience: "owner" }), 404, "block_not_found"],
            [call(port, "GET", "/__trillion/v1/history/search", auth), 405, "method_not_allowed"],
            [post("/__trillion/v1/history/search", JSON.stringify({ conversationIds: ["conv-a"], audience: "owner", query: "x".repeat(70_000) })), 413, "payload_too_large"],
        ];
        for (const [p, status, error] of cases) {
            const r = await p;
            assert.equal(r.status, status, r.body);
            const j = r.json();
            assert.equal(j.error, error);
            assert.equal(typeof j.message, "string");
        }
        // unknown history path → the generic management 404
        assert.equal((await call(port, "GET", "/__trillion/v1/history/nope", auth)).status, 404);

        // nothing written, nothing loaded
        assert.equal(snapshot(), before, "store rows, session_ext, blocks and the change counter unchanged");
        assert.equal(listSessions().length, sessionsBefore);
        for (const id of ["conv-a", "conv-b", "conv-z", "conv-a|sub:0123abcd"]) assert.equal(peekSession(id), undefined, `${id} not loaded into the session map`);

        // history.enabled: false in the config file → the routes are gone (read per request)
        writeFileSync(configPath, "{\"providers\":{},\"history\":{\"enabled\":false}}\n", "utf8");
        assert.equal((await call(port, "GET", "/__trillion/v1/history/health", auth)).status, 404);
        writeFileSync(configPath, "{\"providers\":{}}\n", "utf8");
        assert.equal((await call(port, "GET", "/__trillion/v1/history/health", auth)).status, 200);
    } finally {
        await stop(server);
    }
    assert.equal(existsSync(tokenFile()), false, "token file removed at close");
});

test("a new start issues a new token; TRILLION_HISTORY=0 writes no token file and 404s", async () => {
    const first = await start();
    const t1 = readFileSync(tokenFile(), "utf8").trim();
    await stop(first.server);
    const second = await start();
    const t2 = readFileSync(tokenFile(), "utf8").trim();
    await stop(second.server);
    assert.notEqual(t1, t2);

    process.env.TRILLION_HISTORY = "0";
    try {
        const off = await start();
        try {
            assert.equal(existsSync(tokenFile()), false);
            assert.equal((await call(off.port, "GET", "/__trillion/v1/history/health", { "x-trillion-token": t2 })).status, 404);
            assert.equal((await call(off.port, "POST", "/__trillion/v1/history/search", { "x-trillion-token": t2, "content-type": "application/json" }, "{}")).status, 404);
        } finally {
            await stop(off.server);
        }
    } finally {
        delete process.env.TRILLION_HISTORY;
    }
});

test("serveHistory: 503 while starting and when the store cannot be read", async () => {
    const token = "a".repeat(64);
    let ready = false;
    let fail: HistoryStoreError | null = null;
    const server = http.createServer((req, res) => {
        const route = historyRouteOf(req.url);
        if (!route) {
            res.writeHead(404);
            res.end();
            return;
        }
        void serveHistory(route, req, res, {
            token: () => token,
            ready: () => ready,
            source: () => {
                if (fail) throw fail;
                return { scope: "empty", open: () => null };
            },
        });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const port = (server.address() as { port: number }).port;
    const auth = { "x-trillion-token": token, "content-type": "application/json" };
    const body = JSON.stringify({ conversationIds: ["x"], audience: "owner" });
    try {
        const h0 = await call(port, "GET", "/__trillion/v1/history/health", auth);
        assert.equal(h0.status, 503);
        assert.deepEqual(h0.json(), { ready: false, reason: "starting" });
        const s0 = await call(port, "POST", "/__trillion/v1/history/search", auth, body);
        assert.equal(s0.status, 503);
        assert.equal(s0.json().error, "index_unavailable");
        ready = true;
        fail = new HistoryStoreError("index_unavailable");
        const h1 = await call(port, "GET", "/__trillion/v1/history/health", auth);
        assert.equal(h1.status, 503);
        assert.deepEqual(h1.json(), { ready: false, reason: "index_unavailable" });
        fail = new HistoryStoreError("storage_busy");
        const s1 = await call(port, "POST", "/__trillion/v1/history/search", auth, body);
        assert.equal(s1.status, 503);
        assert.equal(s1.json().error, "storage_busy");
        const e1 = await call(port, "POST", "/__trillion/v1/history/expand", auth, JSON.stringify({ conversationId: "x", blockId: "b", audience: "owner" }));
        assert.equal(e1.status, 503);
        assert.equal(e1.json().error, "storage_busy");
        fail = null;
        const ok = await call(port, "POST", "/__trillion/v1/history/search", auth, body);
        assert.equal(ok.status, 200);
        assert.equal((ok.json().perConversation as Array<{ state: string }>)[0]!.state, "unknown_conversation");
    } finally {
        server.closeAllConnections?.();
        await new Promise<void>((r) => server.close(() => r()));
    }
});
