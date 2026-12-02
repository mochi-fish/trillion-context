// trillion-context 0.1.213-fish.1202: the route aliases over real HTTP. The
// request entry maps /__trillion/ → /__bili/ and /trillion/ → /bili/ before
// the admin dispatch and the management-plane gate, so both spellings reach
// the same handlers; health names the package so a launcher can tell this
// fork from upstream billion-context.
import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { defaultConfig } from "acp-kernel";
import { startServer } from "../src/server.ts";
import type { ProxyOptions } from "../src/config.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { PACKAGE_NAME, VERSION } from "../src/version.ts";
import { rmrf } from "./tmp-rm.ts";

function close(server: http.Server): Promise<void> {
    return new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}

async function waitReady(port: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
        try {
            if ((await fetch(`http://127.0.0.1:${port}/__bili/health`, { signal: AbortSignal.timeout(500) })).status === 200) return;
        } catch {}
        await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`proxy on port ${port} did not become ready`);
}

/** Mock upstream: records every request path, answers a fixed Anthropic 403. */
function startMockUpstream(): Promise<{ origin: string; hits: string[]; close: () => Promise<void> }> {
    const hits: string[] = [];
    const server = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            hits.push(`${req.method} ${req.url}`);
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ type: "error", error: { type: "permission_error", message: "mock" } }));
        });
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            const port = (server.address() as { port: number }).port;
            resolve({
                origin: `http://127.0.0.1:${port}`,
                hits,
                close: async () => {
                    server.closeAllConnections?.();
                    await close(server);
                },
            });
        });
    });
}

async function makeProxy(upstream: string): Promise<http.Server> {
    const opts: ProxyOptions = {
        port: 0,
        host: "127.0.0.1",
        upstream,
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
        autoRestartOnUpdate: false,
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        passthroughSource: null,
        updateTag: "latest",
        mitm: { enabled: false, domains: [] },
    };
    const proxy = await startServer(opts);
    if (!proxy.listening) await once(proxy, "listening");
    return proxy;
}

test("/__trillion/ and /trillion/ reach the same handlers as /__bili/ and /bili/; health names the package", async () => {
    _setStoreForTest(new SessionStore({ enabled: false }));
    setRegistryForTest({});
    const root = path.join(tmpdir(), `trillion-compat-server-${process.pid}-${Date.now()}`);
    mkdirSync(root, { recursive: true });
    const cfg = path.join(root, "trillion-context.json");
    writeFileSync(cfg, '{"providers":{}}\n', "utf8");
    const prevConfig = process.env.TRILLION_CONFIG_FILE;
    process.env.TRILLION_CONFIG_FILE = cfg;

    const up = await startMockUpstream();
    const proxy = await makeProxy(up.origin);
    const port = (proxy.address() as { port: number }).port;
    try {
        await waitReady(port);

        for (const prefix of ["/__bili", "/__trillion"]) {
            const res = await fetch(`http://127.0.0.1:${port}${prefix}/health`, { signal: AbortSignal.timeout(5000) });
            assert.equal(res.status, 200, `${prefix}/health`);
            const body = (await res.json()) as { ok?: unknown; package?: unknown; version?: unknown };
            assert.equal(body.ok, true);
            assert.equal(body.package, PACKAGE_NAME);
            assert.equal(body.package, "@mochi-fish/trillion-context");
            assert.equal(body.version, VERSION);
        }

        const page = await fetch(`http://127.0.0.1:${port}/__trillion/?embed=1`, { signal: AbortSignal.timeout(5000) });
        assert.equal(page.status, 200, "the settings page answers under the alias too");
        await page.arrayBuffer();

        const before = up.hits.length;
        const unknown = await fetch(`http://127.0.0.1:${port}/__trillionx/health`, { signal: AbortSignal.timeout(5000) });
        await unknown.arrayBuffer();
        assert.equal(up.hits.length, before + 1, "only the exact /__trillion segment is an alias; anything else keeps the relay fallthrough");

        const body = JSON.stringify({ model: "claude-test", max_tokens: 16, messages: [{ role: "user", content: "hi" }] });
        for (const seg of ["bili", "trillion"]) {
            const n = up.hits.length;
            const res = await fetch(`http://127.0.0.1:${port}/${seg}/${up.origin}/v1/messages`, {
                method: "POST",
                headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-api-key": "test" },
                body,
                signal: AbortSignal.timeout(15000),
            });
            await res.arrayBuffer();
            assert.equal(res.status, 403, `/${seg}/ relays the upstream answer`);
            assert.ok(up.hits.slice(n).includes("POST /v1/messages"), `/${seg}/ tunnels to the embedded upstream: ${JSON.stringify(up.hits.slice(n))}`);
        }
    } finally {
        if (prevConfig === undefined) delete process.env.TRILLION_CONFIG_FILE;
        else process.env.TRILLION_CONFIG_FILE = prevConfig;
        proxy.closeAllConnections?.();
        await close(proxy);
        await up.close();
        try { rmrf(root); } catch { /* best-effort */ }
    }
});
