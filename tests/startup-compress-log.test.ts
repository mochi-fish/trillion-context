import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { defaultConfig } from "acp-kernel";
import {
    _resetWindowShareWarningsForTest,
    applyCompressSettings,
    formatEffectiveCompressLog,
    validateStartupCompressShares,
} from "../src/compress-settings.ts";
import { loadOptions, type ProviderRoutes, type ProxyOptions } from "../src/config.ts";
import { closeLogger, setLogCapture } from "../src/logger.ts";
import { SessionStore, _setStoreForTest } from "../src/persist.ts";
import { _setForTest as setRegistryForTest } from "../src/registry.ts";
import { startServer } from "../src/server.ts";
import { rmrf } from "./tmp-rm.ts";

interface Captured { level: string; msg: string }

function makeBaseOpts(dir: string, overrides: Partial<ProxyOptions> = {}): ProxyOptions {
    const modelContextLimit = overrides.modelContextLimit ?? 200_000;
    return {
        port: 0,
        host: "127.0.0.1",
        upstream: "http://127.0.0.1",
        routes: {},
        modelContextLimit,
        kernelConfig: defaultConfig(modelContextLimit),
        compress: { injectTool: true, injectNudge: true },
        promptCache: { routing: "auto" },
        sessionHeader: "x-acp-session",
        log: true,
        debug: false,
        passthrough: false,
        passthroughSource: null,
        chainContentDetection: false,
        autoUpdate: false,
        autoRestartOnUpdate: false,
        updateTag: "latest",
        advisoryCheck: false,
        releaseNotesCheck: false,
        compat: { roles: {} },
        streamErrorShape: "protocol",
        mitm: { enabled: false, domains: [] },
        logFile: path.join(dir, "trillion.log"),
        ...overrides,
    };
}

async function waitForHealth(port: number): Promise<void> {
    const deadline = Date.now() + 10_000;
    while (Date.now() < deadline) {
        try {
            const res = await fetch(`http://127.0.0.1:${port}/__bili/health`);
            if (res.status === 200) return;
        } catch {
            // retry until bootReady flips true
        }
        await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error("timed out waiting for /__bili/health 200");
}

test("startup share validation flags global + route/model bad shares once and deduplicates on request", () => {
    const captured: Captured[] = [];
    _resetWindowShareWarningsForTest();
    setLogCapture((level, msg) => captured.push({ level, msg }));
    try {
        const routes: ProviderRoutes = {
            "https://api.example.com": {
                compress: { maxContextLimit: 24000 },
                models: {
                    "test-model": {
                        compress: { emergencyThresholdPercent: "150%" },
                    },
                },
            },
        };
        const globalCompress = {
            maxContextLimit: 120000,
            emergencyThresholdPercent: 0,
        };
        validateStartupCompressShares(globalCompress, routes);

        const warns = captured.filter((c) => c.level === "warn" && c.msg.includes("is IGNORED"));
        assert.equal(warns.length, 4);
        assert.ok(warns.some((w) => w.msg.includes("compress.maxContextLimit = 120000 is IGNORED")));
        assert.ok(warns.some((w) => w.msg.includes("compress.emergencyThresholdPercent = 0 is IGNORED")));
        assert.ok(warns.some((w) => w.msg.includes("compress.maxContextLimit = 24000 is IGNORED")));
        assert.ok(warns.some((w) => w.msg.includes('compress.emergencyThresholdPercent = "150%" is IGNORED')));

        // Subsequent applyCompressSettings for the same invalid values must not re-warn.
        applyCompressSettings(defaultConfig(200_000), 200_000, globalCompress);
        applyCompressSettings(defaultConfig(200_000), 200_000, { maxContextLimit: 24000, emergencyThresholdPercent: "150%" });
        const warnsAfter = captured.filter((c) => c.level === "warn" && c.msg.includes("is IGNORED"));
        assert.equal(warnsAfter.length, 4);

        // Non-string/non-number malformed runtime value does not throw.
        validateStartupCompressShares({ maxContextLimit: true as unknown as string });
        const warnsMalformed = captured.filter((c) => c.level === "warn" && c.msg.includes("is IGNORED"));
        assert.equal(warnsMalformed.length, 5);
    } finally {
        setLogCapture(null);
        _resetWindowShareWarningsForTest();
    }
});

test("formatEffectiveCompressLog reflects resolved settings without leaking paths or secrets", () => {
    _resetWindowShareWarningsForTest();
    const captured: Captured[] = [];
    setLogCapture((level, msg) => captured.push({ level, msg }));
    try {
        const line = formatEffectiveCompressLog({
            kernelConfig: defaultConfig(200_000),
            modelContextLimit: 200_000,
            compress: {
                modelContextLimit: 100_000,
                maxContextLimit: "60%",
                emergencyThresholdPercent: 0.9,
                nudgeGrowthTokens: 40_000,
                preserveRecentMessages: 5,
                preserveRecentTokens: 8_000,
                minCompressRangeChars: 3_000,
                tiers: false,
                injectTool: true,
                injectNudge: false,
                search: { engine: "cjk" },
                tombstonesDir: "/secret/local/tombstones",
                readersLedgerDir: "/secret/local/ledger",
                externalSummary: {
                    enabled: true,
                    targets: ["secret-provider/secret-model"],
                },
            },
        });
        assert.equal(
            line,
            "[compress] effective (global): modelContextLimit=100000 maxContextLimit=60% emergencyThresholdPercent=90% nudgeGrowthTokens=40000 preserveRecent=5msg/8000tok minRange=3000 tiers=false tool=true nudge=false search=cjk",
        );
        assert.ok(!line.includes("/secret/"));
        assert.ok(!line.includes("secret-provider"));
        assert.ok(!line.includes("secret-model"));
        assert.equal(captured.length, 0);
    } finally {
        setLogCapture(null);
        _resetWindowShareWarningsForTest();
    }
});

test("integration: startServer warns once at startup for invalid token counts and never duplicates on proxied request", async () => {
    _resetWindowShareWarningsForTest();
    const captured: Captured[] = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trillion-startup-compress-"));
    const upstream = http.createServer((req, res) => {
        req.resume();
        req.on("end", () => {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({
                id: "chatcmpl-1",
                object: "chat.completion",
                choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
                usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
            }));
        });
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const upstreamPort = (upstream.address() as { port: number }).port;

    let proxy: http.Server | undefined;
    try {
        setLogCapture((level, msg) => captured.push({ level, msg }));
        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        proxy = await startServer(makeBaseOpts(dir, {
            upstream: `http://127.0.0.1:${upstreamPort}`,
            compress: {
                injectTool: true,
                injectNudge: true,
                maxContextLimit: 42_000,
                emergencyThresholdPercent: 190_000,
            },
        }));
        await once(proxy, "listening");
        const proxyPort = (proxy.address() as { port: number }).port;
        await waitForHealth(proxyPort);

        const maxWarnAtBoot = captured.filter((c) => c.level === "warn" && c.msg.includes("compress.maxContextLimit = 42000 is IGNORED"));
        const emWarnAtBoot = captured.filter((c) => c.level === "warn" && c.msg.includes("compress.emergencyThresholdPercent = 190000 is IGNORED"));
        const effectiveLines = captured.filter((c) => c.level === "info" && c.msg.startsWith("[compress] effective (global):"));
        assert.equal(maxWarnAtBoot.length, 1, "maxContextLimit invalid token count must warn at startup");
        assert.equal(emWarnAtBoot.length, 1, "emergencyThresholdPercent invalid token count must warn at startup");
        assert.equal(effectiveLines.length, 1, "startup must log one concise effective compress config line");
        assert.ok(effectiveLines[0]!.msg.includes("modelContextLimit=200000"));
        assert.ok(effectiveLines[0]!.msg.includes("maxContextLimit=75%"));
        assert.ok(effectiveLines[0]!.msg.includes("emergencyThresholdPercent=95%"));

        // First proxied request triggers resolveRequestConfig -> applyCompressSettings -> windowShare.
        const resp = await fetch(`http://127.0.0.1:${proxyPort}/bili/http://127.0.0.1:${upstreamPort}/v1/chat/completions`, {
            method: "POST",
            headers: { "content-type": "application/json", "x-acp-session": "startup-dedup-test" },
            body: JSON.stringify({
                model: "deepseek-chat",
                max_tokens: 16,
                messages: [{ role: "user", content: "hello" }],
            }),
        });
        assert.equal(resp.status, 200);
        await resp.text();

        const maxWarnAfterReq = captured.filter((c) => c.level === "warn" && c.msg.includes("compress.maxContextLimit = 42000 is IGNORED"));
        const emWarnAfterReq = captured.filter((c) => c.level === "warn" && c.msg.includes("compress.emergencyThresholdPercent = 190000 is IGNORED"));
        assert.equal(maxWarnAfterReq.length, 1, "first proxied request must not duplicate maxContextLimit startup warning");
        assert.equal(emWarnAfterReq.length, 1, "first proxied request must not duplicate emergencyThresholdPercent startup warning");
    } finally {
        if (proxy !== undefined) {
            const p = proxy;
            await new Promise<void>((resolve) => p.close(() => resolve()));
        }
        await new Promise<void>((resolve) => upstream.close(() => resolve()));
        setLogCapture(null);
        await closeLogger();
        _resetWindowShareWarningsForTest();
        rmrf(dir);
    }
});

test("integration: loadOptions from config file + startServer logs valid effective shares cleanly and flags out-of-range shares", async () => {
    _resetWindowShareWarningsForTest();
    const captured: Captured[] = [];
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trillion-startup-cfg-"));
    const cfgPath = path.join(dir, "trillion-context.json");
    const prevCfg = process.env.TRILLION_CONFIG_FILE;

    let proxy1: http.Server | undefined;
    let proxy2: http.Server | undefined;
    try {
        // Case 1: valid shares via config file (like --config -> TRILLION_CONFIG_FILE)
        fs.writeFileSync(cfgPath, JSON.stringify({
            port: 18789,
            host: "127.0.0.1",
            modelContextLimit: 120_000,
            compress: {
                modelContextLimit: 100_000,
                maxContextLimit: "1%",
                emergencyThresholdPercent: 0.9,
                search: { engine: "cjk" },
            },
            logFile: path.join(dir, "valid.log"),
        }), "utf8");
        process.env.TRILLION_CONFIG_FILE = cfgPath;
        const optsValid = { ...loadOptions(), port: 0 };

        setLogCapture((level, msg) => captured.push({ level, msg }));
        _setStoreForTest(new SessionStore({ enabled: false }));
        setRegistryForTest({});
        proxy1 = await startServer(optsValid);
        await once(proxy1, "listening");
        await waitForHealth((proxy1.address() as { port: number }).port);

        assert.equal(captured.filter((c) => c.msg.includes("is IGNORED")).length, 0);
        const validEffective = captured.filter((c) => c.level === "info" && c.msg.startsWith("[compress] effective (global):"));
        assert.equal(validEffective.length, 1);
        assert.ok(validEffective[0]!.msg.includes("modelContextLimit=100000"));
        assert.ok(validEffective[0]!.msg.includes("maxContextLimit=1%"));
        assert.ok(validEffective[0]!.msg.includes("emergencyThresholdPercent=90%"));
        assert.ok(validEffective[0]!.msg.includes("search=cjk"));

        const p1 = proxy1;
        proxy1 = undefined;
        await new Promise<void>((resolve) => p1.close(() => resolve()));
        await closeLogger();

        // Case 2: out-of-range share values via config file
        captured.length = 0;
        fs.writeFileSync(cfgPath, JSON.stringify({
            port: 18789,
            host: "127.0.0.1",
            compress: {
                maxContextLimit: "150%",
                emergencyThresholdPercent: -0.25,
            },
            logFile: path.join(dir, "invalid.log"),
        }), "utf8");
        const optsInvalid = { ...loadOptions(), port: 0 };
        proxy2 = await startServer(optsInvalid);
        await once(proxy2, "listening");
        await waitForHealth((proxy2.address() as { port: number }).port);

        assert.ok(captured.some((c) => c.level === "warn" && c.msg.includes('compress.maxContextLimit = "150%" is IGNORED')));
        assert.ok(captured.some((c) => c.level === "warn" && c.msg.includes("compress.emergencyThresholdPercent = -0.25 is IGNORED")));
        const invalidEffective = captured.filter((c) => c.level === "info" && c.msg.startsWith("[compress] effective (global):"));
        assert.equal(invalidEffective.length, 1);
        assert.ok(invalidEffective[0]!.msg.includes("maxContextLimit=75%"));
        assert.ok(invalidEffective[0]!.msg.includes("emergencyThresholdPercent=95%"));
    } finally {
        if (proxy1 !== undefined) {
            const p = proxy1;
            await new Promise<void>((resolve) => p.close(() => resolve()));
        }
        if (proxy2 !== undefined) {
            const p = proxy2;
            await new Promise<void>((resolve) => p.close(() => resolve()));
        }
        if (prevCfg === undefined) delete process.env.TRILLION_CONFIG_FILE;
        else process.env.TRILLION_CONFIG_FILE = prevCfg;
        setLogCapture(null);
        await closeLogger();
        _resetWindowShareWarningsForTest();
        rmrf(dir);
    }
});
