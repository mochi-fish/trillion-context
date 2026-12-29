// DSH 线的模型请求照走宿主继承来的代理。
//
// DSH 自己发模型请求时认 HTTP(S)_PROXY / ALL_PROXY / NO_PROXY。装上插件以后，请求
// 改由 trillion 的子进程出网；启动它时这几个变量改名成 TRILLION_INHERITED_*，以前只
// 给辅助出网用，模型请求没写 mode 就直连，只能经代理上网的人装上插件就连不上模型。
// 只改 DSH 线；明确写 direct 的、别的客户端，都照旧。
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { loadOptions } from "../src/config.ts";
import type { ProxyInstanceFile } from "../src/instance.ts";
import { captureInheritedProxyEnv, ensureProxyRunning, type SpawnChild, type SpawnFn } from "../src/launcher.ts";
import { matchesNoProxy, resolveProxyDecision, type UpstreamProxyDecision } from "../src/upstream-proxy.ts";
import { rmrf } from "./tmp-rm.ts";

const PROXY = "http://127.0.0.1:7897";
const MODEL = "https://api.example.com/v1/chat/completions";

/** 用一份临时配置跑 loadOptions，返回这个地址走哪条路。 */
function decide(target: string, env: Record<string, string>, config: Record<string, unknown> = {}): UpstreamProxyDecision & { proxyMode: string | undefined } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trillion-dsh-proxy-"));
    const prev = { ...process.env };
    try {
        const file = path.join(dir, "trillion-context.json");
        fs.writeFileSync(file, JSON.stringify(config));
        Object.assign(process.env, { HOME: dir, XDG_CONFIG_HOME: dir, XDG_CACHE_HOME: dir, XDG_STATE_HOME: dir, TRILLION_CONFIG_FILE: file });
        const opts = loadOptions({ ACP_PORT: "42433", TRILLION_CONFIG_FILE: file, ...env });
        return { ...resolveProxyDecision(opts.routes, opts.proxy, target, opts.proxyFallback), proxyMode: opts.proxyMode };
    } finally {
        process.env = prev;
        rmrf(dir);
    }
}

const DSH = { TRILLION_LAUNCHER_LANE: "dsh" };
const INHERITED = { TRILLION_INHERITED_HTTPS_PROXY: PROXY };

test("DSH 线、没写 mode、继承到了代理：模型请求走代理，面板上如实是 auto", () => {
    const d = decide(MODEL, { ...DSH, ...INHERITED });
    assert.equal(d.proxy?.replace(/\/$/, ""), PROXY);
    assert.equal(d.proxyMode, "auto");
    assert.equal(decide(MODEL, { ...DSH, TRILLION_INHERITED_ALL_PROXY: PROXY }).proxy?.replace(/\/$/, ""), PROXY, "ALL_PROXY 也认");
});

test("DSH 线、没写 mode、什么都没继承到：照旧直连", () => {
    const d = decide(MODEL, DSH);
    assert.equal(d.proxy, undefined);
    assert.equal(d.source, "direct");
    assert.equal(d.proxyMode, "direct");
});

test("别的线继承到了也不跟（当初有意这样）", () => {
    const others: Array<Record<string, string>> = [{}, { TRILLION_LAUNCHER_LANE: "pi" }, { TRILLION_LAUNCHER_LANE: "codex" }];
    for (const lane of others) {
        const d = decide(MODEL, { ...lane, ...INHERITED });
        assert.equal(d.proxy, undefined, JSON.stringify(lane));
        assert.equal(d.proxyMode, "direct");
    }
});

test("DSH 线明确写了 direct：环境变量、配置文件、proxy 写空，三种都保持直连", () => {
    for (const [env, config] of [
        [{ TRILLION_UPSTREAM_PROXY_MODE: "direct" }, {}],
        [{}, { upstreamProxyMode: "direct" }],
        [{}, { proxy: "" }],
    ] as const) {
        const d = decide(MODEL, { ...DSH, ...INHERITED, ...env }, config);
        assert.equal(d.proxy, undefined, JSON.stringify([env, config]));
        assert.equal(d.proxyMode, "direct");
    }
});

test("明确写了 auto：DSH 线读得到继承来的，别的线读不到", () => {
    const auto = { TRILLION_UPSTREAM_PROXY_MODE: "auto" };
    assert.equal(decide(MODEL, { ...DSH, ...INHERITED, ...auto }).proxy?.replace(/\/$/, ""), PROXY);
    const other = decide(MODEL, { TRILLION_LAUNCHER_LANE: "pi", ...INHERITED, ...auto });
    assert.notEqual(other.proxy?.replace(/\/$/, ""), PROXY);
});

test("DSH 线的直连名单照 DSH 的规矩：本机一律直连，写域名也管它的子域名，空格也能分隔", () => {
    const env = { ...DSH, ...INHERITED, TRILLION_INHERITED_HTTP_PROXY: PROXY };
    for (const local of ["http://127.0.0.1:11434/v1/chat/completions", "http://localhost:1234/v1/messages"]) {
        assert.equal(decide(local, env).proxy, undefined, local);
    }
    assert.equal(decide(MODEL, { ...env, TRILLION_INHERITED_NO_PROXY: "corp.test example.com" }).proxy, undefined, "example.com 管 api.example.com");
    assert.equal(decide(MODEL, { ...env, TRILLION_INHERITED_NO_PROXY: "ample.com" }).proxy?.replace(/\/$/, ""), PROXY, "只是结尾像的不算");
    assert.equal(matchesNoProxy(new URL(MODEL), "example.com"), false, "别的线的写法不变");
});

test("launcher 传下去的不包括 trillion 自己的地址：trillion dsh 把 HTTPS_PROXY 指到了自己", () => {
    const own = "http://127.0.0.1:43111";
    const env = { HTTPS_PROXY: own, HTTP_PROXY: PROXY };
    assert.deepEqual(captureInheritedProxyEnv(env, own), { TRILLION_INHERITED_HTTP_PROXY: PROXY });
    assert.deepEqual(captureInheritedProxyEnv(env), { TRILLION_INHERITED_HTTPS_PROXY: own, TRILLION_INHERITED_HTTP_PROXY: PROXY });
    assert.deepEqual(captureInheritedProxyEnv(env, "http://127.0.0.1:43112"), { TRILLION_INHERITED_HTTPS_PROXY: own, TRILLION_INHERITED_HTTP_PROXY: PROXY }, "同机不同端口是别人的代理");
});

/** 真走一遍 ensureProxyRunning（假的 spawn），返回传给子进程的 HTTPS 代理。 */
async function handedDown(env: Record<string, string | undefined>, opts: Partial<Parameters<typeof ensureProxyRunning>[0]>): Promise<string | undefined> {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "trillion-dsh-nested-"));
    const wanted: Record<string, string | undefined> = { XDG_STATE_HOME: dir, HTTPS_PROXY: undefined, https_proxy: undefined, TRILLION_CONTEXT_PROXY: undefined, ...env };
    const saved = Object.keys(wanted).map((k) => [k, process.env[k]] as const);
    const put = (vars: ReadonlyArray<readonly [string, string | undefined]>): void => {
        for (const [k, v] of vars) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    };
    let childEnv: NodeJS.ProcessEnv | undefined;
    const child = { pid: 42434, unref() {}, kill: () => true, on() { return child; } } as unknown as SpawnChild;
    const spawnImpl: SpawnFn = (_cmd, _args, options) => { childEnv = options.env; return child; };
    const readInstanceFile = (): ProxyInstanceFile | undefined => childEnv === undefined ? undefined : {
        origin: "http://127.0.0.1:42434", instanceId: "inst-nested", pid: process.pid, startedAt: Date.now(), host: "127.0.0.1", port: 42434,
        passthrough: false, mitmDomains: [], modelWindows: {}, launchToken: String(childEnv.TRILLION_LAUNCH_TOKEN),
    };
    put(Object.entries(wanted));
    try {
        await ensureProxyRunning({ host: "127.0.0.1", port: 42434, passthrough: false, debug: false, ...opts }, { spawnImpl, fetchImpl: async () => ({ ok: true }), readInstanceFile, sleep: () => Promise.resolve() });
        assert.ok(childEnv, "子进程起来了");
        return childEnv.TRILLION_INHERITED_HTTPS_PROXY;
    } finally {
        put(saved);
        rmrf(dir);
    }
}

test("在 trillion dsh 里再开一个 trillion dsh：外面那个 trillion 的地址不当成用户的代理；用户自己的照传", async () => {
    const outer = "http://127.0.0.1:43111";
    assert.equal(await handedDown({ HTTPS_PROXY: outer, TRILLION_CONTEXT_PROXY: outer }, { lane: "dsh" }), undefined);
    assert.equal(await handedDown({ HTTPS_PROXY: PROXY, TRILLION_CONTEXT_PROXY: outer }, { lane: "dsh" }), PROXY);
    assert.equal(await handedDown({ HTTPS_PROXY: PROXY }, { lane: "dsh" }), PROXY);
    assert.equal(await handedDown({ HTTPS_PROXY: outer, TRILLION_CONTEXT_PROXY: outer }, { lane: "codex" }), outer, "别的线照旧");
});
