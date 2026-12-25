// #6335 / #3905 (upstream PR #3915 was closed unmerged): the
// proxy's own request headers used to ride every forward to the model
// endpoint — the whole x-bili-plugin* family, with x-bili-plugin-conversation
// carrying the HOST's session id (dsh's conversation id), and that same id
// copied once more into x-session-id. A third-party endpoint could string one
// long conversation together by it. These cases send the plugin-lane shape
// through the /bili/ tunnel to a fake upstream and pin what arrives there:
// no x-bili-* / x-trillion-* except the three trillion→trillion markers
// (hop / tunnel / ws-lane), and no x-session-id unless the operator opted into
// relay affinity (promptCache.routing auto / enabled).
//
// Only symbols that existed before the fix are imported statically, so this
// file also runs against the code before it (every egress case fails there).
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { _resetSessionsForTest } from "../src/session.ts";
import { finalizeResponsesWsUpstreamHeaders } from "../src/responses-ws.ts";
import { TRILLION_HOP_HEADER } from "../src/server/context-window.ts";
import { TRILLION_TUNNEL_HEADER } from "../src/tunnel-guard.ts";
import type { ProxyOptions } from "../src/config.ts";

const KEPT = new Set(["x-bili-hop", "x-bili-tunnel", "x-bili-ws-lane"]);

interface Captured {
    headers: http.IncomingHttpHeaders;
    body: Record<string, unknown>;
}

function chatSse(): string {
    return (
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-test", choices: [{ index: 0, delta: { content: "pong" }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "gpt-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n` +
        "data: [DONE]\n\n"
    );
}

async function startHarness(routing: "disabled" | "auto" | undefined): Promise<{ base: string; captured: Captured[]; close(): Promise<void> }> {
    const captured: Captured[] = [];
    const upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            let body: Record<string, unknown> = {};
            try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* keep {} */ }
            captured.push({ headers: req.headers, body });
            res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
            res.end(chatSse());
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;
    _resetSessionsForTest();
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1", routes: {},
        modelContextLimit: 100_000,
        kernelConfig: defaultConfig(100_000),
        compress: { injectTool: false, injectNudge: false },
        ...(routing !== undefined ? { promptCache: { routing } } : {}),
        log: false, sessionHeader: "x-acp-session", debug: false, passthrough: false, autoUpdate: false,
        mitm: { enabled: false, domains: [] },
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
    } as ProxyOptions);
    await once(proxy, "listening");
    const proxyPort = (proxy.address() as { port: number }).port;
    return {
        base: `http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
        captured,
        close: async () => {
            proxy.close();
            proxy.closeIdleConnections?.();
            await once(proxy, "close");
            upstream.close();
            upstream.closeIdleConnections?.();
            await once(upstream, "close");
        },
    };
}

/** The dsh plugin-lane request shape, plus every other private spelling. */
function pluginHeaders(sid: string): Record<string, string> {
    return {
        "content-type": "application/json",
        "x-bili-plugin": "dsh",
        "x-bili-plugin-conversation": sid,
        "x-bili-plugin-model": "gpt-test",
        "x-bili-plugin-context-window": "100000",
        "x-bili-plugin-max-output": "4096",
        "x-bili-plugin-fish-request": "fq-abc-def-7",
        "x-bili-plugin-prompt-ledger": "1.abcdef.ghijkl",
        "x-bili-plugin-instructions-mutable": "1",
        "x-bili-custom-probe": "private",
        // canonicalised to x-bili-plugin-agent at ingress (own-route.ts)
        "x-trillion-plugin-agent": "main",
        // the client's own header rides as before
        "x-client-probe": "kept",
    };
}

function chatBody(): Record<string, unknown> {
    return { model: "gpt-test", stream: true, messages: [{ role: "user", content: "hello " + Math.random() }] };
}

function assertNoPrivateHeaders(h: http.IncomingHttpHeaders, sid: string): void {
    const leaked = Object.keys(h).filter((k) => (k.startsWith("x-bili-") || k.startsWith("x-trillion-")) && !KEPT.has(k));
    assert.deepEqual(leaked, [], `proxy-private headers reached the model endpoint: ${leaked.join(", ")}`);
    for (const [k, v] of Object.entries(h)) {
        const s = Array.isArray(v) ? v.join(",") : String(v);
        assert.ok(!s.includes(sid), `the host session id rode out in ${k}`);
    }
}

test("#6335: the plugin lane reaches the endpoint without x-bili-plugin* / x-trillion-* and without the host session id (default routing)", async () => {
    const h = await startHarness(undefined);
    try {
        const sid = `dsh-sid-${process.pid}-a`;
        const r = await fetch(h.base, { method: "POST", headers: pluginHeaders(sid), body: JSON.stringify(chatBody()) });
        assert.equal(r.status, 200, await r.text());
        assert.equal(h.captured.length, 1);
        const got = h.captured[0]!;
        assertNoPrivateHeaders(got.headers, sid);
        assert.equal(got.headers["x-session-id"], undefined, "no x-session-id minted from the host conversation id");
        assert.equal(got.body.prompt_cache_key, undefined, "no body key either (#5079 default)");
        assert.equal(got.headers["x-client-probe"], "kept", "the client's own headers ride as before");
        // the trillion→trillion markers still ride (a downstream instance reads them)
        assert.equal(got.headers[TRILLION_TUNNEL_HEADER], "1");
        assert.match(String(got.headers[TRILLION_HOP_HEADER]), /^[0-9a-f-]{36}$/, "this instance's hop marker");
    } finally {
        await h.close();
    }
});

test("#6335: routing \"disabled\" spelled out behaves like the default", async () => {
    const h = await startHarness("disabled");
    try {
        const sid = `dsh-sid-${process.pid}-b`;
        const r = await fetch(h.base, { method: "POST", headers: pluginHeaders(sid), body: JSON.stringify(chatBody()) });
        assert.equal(r.status, 200, await r.text());
        assertNoPrivateHeaders(h.captured[0]!.headers, sid);
        assert.equal(h.captured[0]!.headers["x-session-id"], undefined);
    } finally {
        await h.close();
    }
});

test("#6335: with relay affinity opted in (routing auto) the id goes out as x-session-id only; the private family still stops", async () => {
    const h = await startHarness("auto");
    try {
        const sid = `dsh-sid-${process.pid}-c`;
        const r = await fetch(h.base, { method: "POST", headers: pluginHeaders(sid), body: JSON.stringify(chatBody()) });
        assert.equal(r.status, 200, await r.text());
        const got = h.captured[0]!;
        assert.equal(got.headers["x-session-id"], sid, "operator opted in (#2218 relay affinity)");
        const leaked = Object.keys(got.headers).filter((k) => (k.startsWith("x-bili-") || k.startsWith("x-trillion-")) && !KEPT.has(k));
        assert.deepEqual(leaked, []);
    } finally {
        await h.close();
    }
});

test("#6335: an inbound hop marker from an upstream instance still propagates (chain transit, #300)", async () => {
    const h = await startHarness(undefined);
    try {
        const hop = "00000000-1111-2222-3333-444444444444";
        const sid = `dsh-sid-${process.pid}-d`;
        const r = await fetch(h.base, { method: "POST", headers: { ...pluginHeaders(sid), [TRILLION_HOP_HEADER]: hop }, body: JSON.stringify(chatBody()) });
        assert.equal(r.status, 200, await r.text());
        const got = h.captured[0]!;
        assert.equal(got.headers[TRILLION_HOP_HEADER], hop);
        assertNoPrivateHeaders(got.headers, sid);
    } finally {
        await h.close();
    }
});

test("#6335: Responses WebSocket egress drops the same family; azure drops every own header", () => {
    const raw = {
        authorization: "Bearer test-only",
        "x-bili-plugin": "opencode",
        "x-bili-plugin-conversation": "ses_ws_19",
        "x-bili-plugin-model": "gpt-5.2",
        "x-bili-plugin-fish-request": "fq-abc-def-7",
        "x-bili-plugin-prompt-ledger": "1.abcdef.ghijkl",
        "x-bili-turn-id": "t-1",
        "x-bili-custom-probe": "private",
        "x-trillion-plugin-probe": "private",
        "x-bili-hop": "00000000-1111-2222-3333-444444444444",
        "x-bili-tunnel": "1",
        "x-bili-ws-lane": "codex",
        "x-client-probe": "kept",
    };
    const openai = finalizeResponsesWsUpstreamHeaders("https://api.openai.com/v1/responses", raw);
    for (const k of ["x-bili-plugin", "x-bili-plugin-conversation", "x-bili-plugin-model", "x-bili-plugin-fish-request", "x-bili-plugin-prompt-ledger", "x-bili-turn-id", "x-bili-custom-probe", "x-trillion-plugin-probe"]) {
        assert.ok(!(k in openai), `non-azure WS egress must not carry ${k}`);
    }
    assert.equal(openai["x-bili-hop"], raw["x-bili-hop"]);
    assert.equal(openai["x-bili-tunnel"], "1");
    assert.equal(openai["x-bili-ws-lane"], "codex");
    assert.equal(openai.authorization, "Bearer test-only");
    assert.equal(openai["x-client-probe"], "kept");
    const azure = finalizeResponsesWsUpstreamHeaders("https://westus2.openai.azure.com/openai/v1/responses", raw);
    const own = Object.keys(azure).filter((k) => k.startsWith("x-bili-") || k.startsWith("x-trillion-"));
    assert.deepEqual(own, [], "azure (custom-header cap, terminal provider) gets none");
    assert.equal(azure["x-client-probe"], "kept");
});

test("#6335: the private-header predicate matches the marker constants it keeps", async () => {
    const mod = await import("../src/server/headers.ts") as Record<string, unknown>;
    const isPrivate = mod.isProxyPrivateHeader as ((name: string) => boolean) | undefined;
    assert.equal(typeof isPrivate, "function", "headers.ts exports isProxyPrivateHeader");
    for (const kept of [TRILLION_HOP_HEADER, TRILLION_TUNNEL_HEADER, "x-bili-ws-lane", "X-Bili-Hop"]) assert.equal(isPrivate!(kept), false, kept);
    for (const gone of ["x-bili-plugin", "X-Bili-Plugin-Conversation", "x-bili-plugin-fish-request", "x-bili-passthrough", "x-bili-anything", "x-trillion-plugin", "x-trillion-hop"]) assert.equal(isPrivate!(gone), true, gone);
    for (const other of ["authorization", "x-session-id", "x-api-key", "x-bilibili", "x-trillionaire"]) assert.equal(isPrivate!(other), false, other);
});
