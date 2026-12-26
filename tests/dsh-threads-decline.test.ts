import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { defaultConfig } from "acp-kernel";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { peekSession } from "../src/session.ts";
import type { ProxyOptions } from "../src/config.ts";

// dsh's pi-ai uses Anthropic message threads on api.anthropic.com. A `continue`
// request carries only the new messages; the plugin lane folds full histories
// and adds a system prompt, which upstream refuses on a continue. The proxy
// declines the thread with the code pi-ai falls back on, before any state moves.

const received: Array<{ thread?: { type?: string }; messages: unknown[] }> = [];
const dir = mkdtempSync(join(tmpdir(), "dsh-threads-"));
let upstream: http.Server;
let proxy: http.Server;
let url = "";

before(async () => {
    upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (c: Buffer) => chunks.push(c));
        req.on("end", () => {
            received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ id: "msg_1", type: "message", role: "assistant", model: "claude-m", content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", stop_sequence: null, usage: { input_tokens: 5, output_tokens: 1 } }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    _setStoreForTest(new SessionStore({ dir, debounceMs: 0 }));
    _setForTest({});
    proxy = await startServer({
        port: 0, host: "127.0.0.1", upstream: "http://127.0.0.1",
        routes: { [origin]: { models: { "claude-m": { context: 400_000 } } } },
        modelContextLimit: 400_000, kernelConfig: defaultConfig(400_000),
        compress: { injectTool: true, injectNudge: false }, promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session", log: false, debug: false, passthrough: false, passthroughSource: null,
        autoUpdate: false, autoRestartOnUpdate: false, updateTag: "latest", advisoryCheck: false, releaseNotesCheck: false,
        compat: { roles: {} }, streamErrorShape: "protocol", mitm: { enabled: false, domains: [] },
    } as ProxyOptions) as http.Server;
    if (!proxy.listening) await once(proxy, "listening");
    url = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}/bili/${origin}/v1/messages`;
});

after(async () => {
    proxy.closeAllConnections();
    upstream.closeAllConnections();
    await Promise.all([proxy, upstream].map((s) => new Promise((done) => s.close(done))));
    rmSync(dir, { recursive: true, force: true });
});

const history = [
    { role: "user", content: "first question" },
    { role: "assistant", content: [{ type: "text", text: "first answer" }] },
    { role: "user", content: "second question" },
];

function send(conversation: string, body: Record<string, unknown>): Promise<Response> {
    return fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": "k", "anthropic-version": "2023-06-01", "x-bili-plugin": "dsh", "x-bili-plugin-conversation": conversation },
        body: JSON.stringify({ model: "claude-m", max_tokens: 100, ...body }),
    });
}

for (const [type, body] of [
    ["create", { system: "sys", messages: history, thread: { type: "create" } }],
    ["continue", { messages: history.slice(-1), thread: { type: "continue", previous_message_id: "msg_0" } }],
] as const) {
    test(`a dsh thread ${type} is declined locally and the full resend goes through`, async () => {
        received.length = 0;
        const conversation = `conv-${type}`;
        const declined = await send(conversation, body);
        const error = await declined.json() as { error: { details?: { error_code?: string } } };
        assert.equal(declined.status, 400);
        assert.equal(error.error.details?.error_code, "thread_unsupported_request");
        assert.equal(received.length, 0, "nothing reaches the upstream");
        assert.equal(peekSession(conversation), undefined, "a partial history opens no session");

        const resent = await send(conversation, { system: "sys", messages: history });
        await resent.text();
        assert.equal(resent.status, 200);
        assert.equal(received.length, 1);
        assert.equal(received[0].thread, undefined);
        assert.equal(received[0].messages.length, history.length);
        assert.ok(peekSession(conversation));
    });
}
