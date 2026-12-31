// DSH 线几处要照实说的地方：接不到的模型线、代理没起来、和上游装在一起、dsh-fish 来问工具。
import assert from "node:assert/strict";
import path from "node:path";
import { mock, test } from "node:test";
import { answerFishTools } from "../src/agent/dsh-fish-tools.ts";
import { isDshCompactionActive, _resetDshCompactionVerdictForTest } from "../src/agent/dsh-compaction-disable.ts";
import { apply, verifyAttachAndRecover, _registerStateForTest, _resetRegisterForTest, _stateTakeoverGateForTest } from "../src/agent/dsh-native.ts";
import { upstreamIsEnabled } from "../src/upstream-coinstall.ts";
import { makeDshPlugin, runScoped, runStream, withDshEnv, withDshPlugin, type DshPlugin } from "./dsh-native-harness.ts";

const BEDROCK = { sessionId: "s1", provider: "amazon-bedrock", model: "some-model" };
const LINE = "amazon-bedrock/some-model";
const MODEL_URL = "https://api.example.com/v1/chat/completions";

test("对话框只切换指定会话，运行中不切，恢复后只撤自己的工具限制", async () => {
    const a = "session-foo";
    const b = "foo";
    let hidden: string[] = [];
    let policy: object = { state: "clear" };
    let companion: boolean | undefined = false;
    let backupOk = false;
    let backups = 0;
    let engineAvailable = true;
    let nativeSteps = 0;
    let maintenance = false;
    const engine = {
        config: { auto: false },
        ctx: { extend: (o: object) => o, on: (_: string, _listener: unknown) => {} },
        _registerAutomaticCompaction() {
            this.ctx.on("agent/pre-step", (_: unknown, next: () => void) => { nativeSteps++; next(); });
            for (const name of ["agent/request-finish", "agent/status", "session/event"]) this.ctx.on(name, () => {});
        },
    };
    let events: Array<{type: string; seq: number}> = [];
    const agent = { session: { id: a, readEvents: async () => events }, status: "idle", ctx: { tools: {
        restrict: ({ deny }: { deny: string[] }) => {
            hidden = deny;
            return () => { hidden = []; };
        },
    } }, runMaintenance: (job: (signal: AbortSignal) => Promise<void>) => {
        if (maintenance) throw new Error("busy");
        return job(new AbortController().signal);
    } };
    type Route = Parameters<NonNullable<DshPlugin["ctx"]["webServer"]>["register"]>[0];
    const routes = new Map<string, Route>();
    const request = async (method: string, query: string, expected: number, action = "compression", principal: string | null = "owner", confirm?: string) => {
        let status = 0;
        let body = "";
        const route = routes.get("/bili/compression");
        assert.ok(route);
        await route.handler({ method, url: route.path + "?" + query, headers: { "x-trillion-action": action, "x-trillion-confirm": confirm } },
            { writeHead: code => { status = code; }, end: s => { body = String(s ?? ""); } },
            principal === null ? undefined : { principal: { kind: principal } });
        assert.equal(status, expected);
        return JSON.parse(body);
    };
    await withDshPlugin(async plugin => {
        const gate = (sessionId: string) => runScoped(plugin, { sessionId }, () => _stateTakeoverGateForTest()!(MODEL_URL));
        const off = "sessionId=" + a + "&enabled=0";
        for (const principal of [null, "guest"]) {
            await request("GET", "sessionId=" + a, 403, "compression", principal);
            await request("POST", off, 403, "compression", principal);
        }
        await request("GET", "sessionId=unknown", 404);
        await request("POST", "sessionId=unknown&enabled=0", 404);
        assert.equal(await gate("unknown"), true, "拒绝的请求不能留下停用标记");
        assert.deepEqual(await request("POST", "sessionId=cold&enabled=0", 200), { enabled: false, native: true });
        assert.deepEqual(await request("GET", "sessionId=cold", 200), { enabled: false, native: true });
        await request("POST", "sessionId=cold&enabled=1", 200);
        assert.deepEqual(await request("GET", "sessionId=" + a, 200), { enabled: true });
        await request("POST", off, 403, "");
        await request("POST", "enabled=0", 400);
        await request("POST", "sessionId=" + a + "&enabled=false", 400);
        agent.status = "running";
        await request("POST", off, 409);
        assert.equal(await gate(a), true);
        agent.status = "idle";
        maintenance = true;
        await request("POST", off, 409);
        maintenance = false;
        engineAvailable = false;
        assert.equal((await request("POST", off, 503)).error, "engine");
        engineAvailable = true;
        assert.deepEqual(await request("POST", off, 200), { enabled: false, native: true });
        assert.deepEqual(hidden.sort(), [...plugin.tools].sort());
        assert.deepEqual(await Promise.all([gate(a), gate(b)]), [false, true]);
        assert.deepEqual(await request("GET", "sessionId=" + b, 200), { enabled: true });
        assert.match((await plugin.commands.get("acp")!()).text, /已停用/);
        const step = async () => { await plugin.events.get("agent/pre-step")![0]({ agent }, () => {}); };
        const summary = () => runScoped(plugin, { sessionId: a, purpose: "compaction" }, () => _stateTakeoverGateForTest()!(MODEL_URL));
        assert.equal(await summary(), false, "仅有停用标记不授予原生摘要权限");
        await step();
        assert.equal(nativeSteps, 1);
        assert.equal(await summary(), "dsh-compaction");
        assert.equal(await gate(a), false, "本步的普通请求仍直接透传");
        companion = true;
        assert.equal(await summary(), false);
        await step();
        assert.equal(nativeSteps, 1, "会话被陪伴插件认领后不再交给原生压缩");
        companion = false;
        await apply(plugin.ctx);
        assert.deepEqual(await request("GET", "sessionId=" + a, 200), { enabled: false, native: true });
        assert.deepEqual(await request("POST", "sessionId=" + a + "&enabled=1", 200), { enabled: true });
        assert.equal(await gate(a), true);
        assert.deepEqual(hidden, []);
        events = [{ type: "compaction/summary", seq: 2 }];
        const nativeHistory = await request("POST", off, 412);
        assert.equal(nativeHistory.confirm, "history");
        assert.deepEqual(await request("POST", off, 200, "compression", "owner", nativeHistory.revision), { enabled: false, native: true });
        assert.equal(backups, 0, "DSH 已有摘要但 Trillion 没有压缩记录时不创建空备份");
        await request("POST", "sessionId=" + a + "&enabled=1", 200);
        events = [];
        policy = { state: "history", revision: "new", sessionId: a };
        const confirm = (revision: string, expected: number) => request("POST", off, expected, "compression", "owner", revision);
        assert.equal((await request("POST", off, 412)).confirm, "history");
        assert.equal((await confirm("stale", 412)).revision, "new");
        assert.equal(backups, 0);
        assert.equal((await confirm("new", 503)).error, "backup");
        assert.equal(await gate(a), true);
        backupOk = true;
        assert.deepEqual(await confirm("new", 200), { enabled: false, native: true });
        assert.equal(backups, 2);
        await step();
        assert.equal(nativeSteps, 2);
        await request("POST", "sessionId=" + a + "&enabled=1", 200);
        for (companion of [true, undefined]) {
            assert.equal((await confirm("new", 412)).confirm, "protected");
            assert.equal(await gate(a), true);
        }
        companion = false;
        policy = { state: "protected" };
        const paused = await request("POST", off, 412);
        assert.equal(paused.confirm, "protected");
        policy = { state: "clear" };
        await confirm(paused.revision, 409);
        assert.equal(await gate(a), true, "不能把仅停用的确认用作 DSH 接管授权");
        policy = { state: "protected" };
        assert.deepEqual(await confirm(paused.revision, 200), { enabled: false });
        policy = { state: "clear" };
        await step();
        assert.equal(nativeSteps, 2, "仅暂停不能在重启或身份变化后意外授权");
    }, undefined, {
        get: name => {
            if (name === "agentPresets") return { serviceFor: () => engineAvailable ? engine : undefined };
            if (name === "fishSessionIdentity") return { isCompanionSession: () => companion };
            if (name === "sessions") return { get: (id: string) => id === a ? agent.session : id === b ? { id } : undefined };
            if (name === "sessionPersistence") return {
                stat: async (id: string) => id === "cold" ? { header: { id } } : undefined,
                open: async () => ({ read: async () => ({ events }), close: async () => {} }),
            };
        },
        agents: { currentInitiator: () => agent, get: id => id === a ? agent : undefined },
        inject: (deps, fn) => {
            if (deps.includes("webServer")) fn({ ...makeDshPlugin().ctx, webServer: {
                register: route => { routes.set(route.path, route); return undefined; },
            } });
            if (deps.includes("llm")) fn(makeDshPlugin().ctx);
        },
    }, (req, res) => {
        if (req.url === "/__bili/replicas") {
            backups++;
            res.writeHead(backupOk ? 201 : 501);
            return res.end(JSON.stringify({ ok: backupOk }));
        }
        if (!req.url?.startsWith("/__bili/plugin/dsh-handoff?")) {
            res.writeHead(404);
            return res.end("{}");
        }
        res.writeHead(200);
        res.end(JSON.stringify(policy));
    });
});

/** 一次请求：touch 里可以装作发了模型请求，然后以 kind 收尾。 */
async function turn(plugin: DshPlugin, options: Record<string, unknown>, kind: string, touch?: () => unknown): Promise<void> {
    await runStream(plugin, options, async function* () {
        await touch?.();
        yield { type: "text-delta", index: 0, text: "hi" };
        yield { type: "finish", reason: { kind } };
    });
}
const askAcp = async (plugin: DshPlugin): Promise<string> => (await plugin.commands.get("acp")!()).text;
const viaGate = (): unknown => _stateTakeoverGateForTest()!(MODEL_URL, { bytes: 10 }, {});

// ---------- 接不到的模型线

test("请求好好收了尾、却没经过接管那道门：/acp 和设置页都说这条线不会压缩；后来接到了就不再说", async () => {
    await withDshPlugin(async (plugin) => {
        await turn(plugin, BEDROCK, "stop");
        assert.match(await askAcp(plugin), new RegExp(`不会压缩：${LINE}[\\s\\S]*Not compressed[^\\n]*${LINE}`));
        assert.deepEqual(plugin.snapshot().uncompressedLines, [LINE]);

        await turn(plugin, BEDROCK, "stop", viaGate);
        assert.doesNotMatch(await askAcp(plugin), /不会压缩/);
        assert.equal(plugin.snapshot().uncompressedLines, undefined);
    });
});

test("说不准的都不下结论：走了 fetch、出错、被打断、没有会话、期间有认不出是谁的模型请求", async () => {
    await withDshPlugin(async (plugin) => {
        await turn(plugin, BEDROCK, "stop", viaGate);
        await turn(plugin, BEDROCK, "error");
        await turn(plugin, BEDROCK, "aborted");
        await turn(plugin, { provider: BEDROCK.provider, model: BEDROCK.model }, "stop");
        const gate = _stateTakeoverGateForTest()!;
        let strayDone: Promise<unknown> = Promise.resolve();
        const kick = new Promise<void>((resolve) => { strayDone = strayDone.then(async () => { await gate(MODEL_URL, { bytes: 10 }, undefined); resolve(); }); });
        await turn(plugin, BEDROCK, "stop", () => kick);
        await strayDone;
        assert.equal(plugin.snapshot().uncompressedLines, undefined);
    });
});

test("代理不在的时候不算到模型线头上", async () => {
    await withDshPlugin(async (plugin) => {
        _resetRegisterForTest(undefined, true);
        await turn(plugin, BEDROCK, "stop");
        assert.equal(plugin.snapshot().uncompressedLines, undefined);
    });
});

// ---------- 代理没起来

test("代理连不上：/acp、/acp-cache、设置页都带上原因和日志在哪儿，不叫人再装一遍；连上就不再说", async () => {
    const dead = "http://127.0.0.1:1";
    const down = { TRILLION_CONTEXT_ATTACH: dead, TRILLION_ATTACH_HEALTH_DEADLINE_MS: "1", HOME: process.env.HOME, XDG_STATE_HOME: undefined };
    await withDshEnv(down, async (dir) => {
        // 假家目录：日志在它下面，好验证进浏览器的那份把它盖住了（withDshEnv 收尾时还原）。
        process.env.HOME = dir;
        process.env.XDG_STATE_HOME = path.join(dir, "state");
        _resetRegisterForTest(undefined);
        const plugin = makeDshPlugin();
        await apply(plugin.ctx);
        await verifyAttachAndRecover(dead);
        for (const name of ["acp", "acp-cache"]) {
            const { kind, text } = await plugin.commands.get(name)!();
            assert.equal(kind, "error");
            assert.match(text, /代理没起来，会自动重试[\s\S]*原因[^\n]*127\.0\.0\.1:1[\s\S]*日志[^\n]*\.log/, name);
            assert.doesNotMatch(text, /plugin install/, name);
        }
        const shown = plugin.snapshot();
        assert.match(String(shown.startError), /127\.0\.0\.1:1/);
        assert.match(String(shown.logFile), /\.log$/);
        assert.ok(!JSON.stringify(shown).includes(dir), "进浏览器的那份不带家目录");

        _resetRegisterForTest("http://127.0.0.1:2");
        assert.equal(plugin.snapshot().startError, undefined);
    });
});

test("启动失败的原因拿给人看之前，密钥和地址里的账号都盖掉", async () => {
    const secrets = ["someone", "hunter2hunter2", `sk-${"0".repeat(20)}`];
    const dead = `http://${secrets[0]}:${secrets[1]}@127.0.0.1:1/${secrets[2]}`;
    await withDshEnv({ TRILLION_CONTEXT_ATTACH: dead, TRILLION_ATTACH_HEALTH_DEADLINE_MS: "1" }, async () => {
        _resetRegisterForTest(undefined);
        const plugin = makeDshPlugin();
        await apply(plugin.ctx);
        await verifyAttachAndRecover(dead);
        for (const text of [await askAcp(plugin), String(plugin.snapshot().startError)]) {
            assert.match(text, /127\.0\.0\.1:1/);
            for (const secret of secrets) assert.ok(!text.includes(secret), text);
        }
    });
});

test("还没有结果的时候说「正在启动」，不说没起来", async () => {
    await withDshEnv({}, async () => {
        _resetRegisterForTest(undefined);
        const plugin = makeDshPlugin();
        await apply(plugin.ctx);
        const text = await askAcp(plugin);
        assert.match(text, /正在后台启动/);
        assert.doesNotMatch(text, /没起来，会自动重试|plugin install/);
        assert.equal(plugin.snapshot().startError, undefined);
    });
});

// ---------- 和上游装在一起

test("上游已启用：不接管、不登记工具、不占 /bili/origin；设置页有横幅；/acp 等它先挑", async () => {
    await withDshEnv({}, async () => {
        mock.timers.enable({ apis: ["setTimeout"] });
        try {
            for (const taken of [false, true]) {
                _resetDshCompactionVerdictForTest();
                _resetRegisterForTest(undefined);
                const plugin = makeDshPlugin();
                const wanted: string[] = [];
                const ctx = Object.assign(plugin.ctx, {
                    profileContext: { startedBundles: ["billion-context"] },
                    inject: (deps: readonly string[]) => void wanted.push(...deps),
                });
                if (taken) ctx.commands.register = () => { throw new Error('command "acp" is already registered'); };
                await apply(ctx);
                assert.equal(isDshCompactionActive(), false, "压缩留给上游");
                assert.deepEqual([...plugin.tools, ...wanted], []);
                assert.equal(plugin.events.has("llm/stream"), false);
                assert.deepEqual(plugin.snapshot(), { origin: null, contextTab: false, coinstallUpstream: true, standDown: true });
                assert.equal(plugin.commands.size, 0, "先不占 /acp，不然上游登记时会抛错");
                mock.timers.tick(5000);
                assert.equal(plugin.commands.has("acp"), !taken);
                if (!taken) assert.match(await askAcp(plugin), /billion-context[\s\S]*这次没有接管/);
            }
        } finally {
            mock.timers.reset();
            _resetDshCompactionVerdictForTest();
        }
    });
});

/** 一个装着上游的 profile：package.json 里 dependencies 和 bundles 都写着它。 */
const INSTALLED = { found: true, via: ["dependencies", "dsh.profile.bundles"] };
const row = (name: string, disabled?: boolean): unknown => ({ options: { id: name, name }, disabled });

test("上游写在 bundles 里但这次不会跑（那一行停用了、整个 bundle 被宿主跳过）：不让，不然两边都不压缩", () => {
    const ours = row("@mochi-fish/trillion-context");
    const enabled = (rows: unknown[], startedBundles?: string[]): boolean => upstreamIsEnabled(INSTALLED, { loader: { entries: () => rows }, profileContext: { startedBundles } });
    assert.equal(enabled([ours, row("billion-context", true)], ["billion-context"]), false, "行停用了，bundle 名还在已启动列表里");
    assert.equal(enabled([ours], []), false, "宿主跳过了那个 bundle");
    assert.equal(enabled([ours, row("billion-context")], ["billion-context"]), true);
    assert.equal(enabled([row("billion-context", true), row("billion-context")]), true, "停一行开一行，还是会跑");
    assert.equal(enabled([ours, row("billion-context/dsh-compaction-gate")]), false, "只剩它的附属行，不算在压缩");
});

test("读不到条目表：看宿主报的已启动列表；都没有才按 package.json 算", () => {
    const broken = { entries: () => { throw new Error("no loader"); } };
    for (const loader of [undefined, {}, broken, { entries: () => [] }]) {
        assert.equal(upstreamIsEnabled(INSTALLED, { loader, profileContext: { startedBundles: ["billion-context"] } }), true);
        assert.equal(upstreamIsEnabled(INSTALLED, { loader, profileContext: { startedBundles: [] } }), false);
        assert.equal(upstreamIsEnabled(INSTALLED, { loader }), true);
        assert.equal(upstreamIsEnabled({ found: true, via: ["dependencies"] }, { loader }), false, "只是装着");
    }
    assert.equal(upstreamIsEnabled({ found: false, via: [] }, {}), false);
});

test("上游那一行停用了：照常接管、照常登记工具", async () => {
    _resetDshCompactionVerdictForTest();
    await withDshPlugin(async (plugin) => {
        assert.equal(isDshCompactionActive(), true);
        assert.ok(plugin.tools.includes("compress"));
        assert.equal(plugin.snapshot().standDown, undefined);
    }, undefined, { profileContext: { startedBundles: ["billion-context"] }, loader: { entries: () => [row("billion-context", true)] } });
});

test("没有上游：照常接管", async () => {
    _resetDshCompactionVerdictForTest();
    await withDshPlugin(async (plugin) => {
        assert.equal(isDshCompactionActive(), true);
        assert.ok(plugin.tools.includes("compress"));
        assert.equal(plugin.snapshot().standDown, undefined);
    });
});

// ---------- dsh-fish 来问「给她用的工具」

const GATE = Symbol.for("fish-ledger/bridge-gate");

function withGate<T>(value: unknown, fn: () => T): T {
    const g = globalThis as Record<PropertyKey, unknown>;
    const had = Object.getOwnPropertyDescriptor(g, GATE);
    if (value === undefined) delete g[GATE];
    else g[GATE] = value;
    try {
        return fn();
    } finally {
        if (had === undefined) delete g[GATE];
        else Object.defineProperty(g, GATE, had);
    }
}

function ask(plugin: DshPlugin, sessionId: unknown): Array<[string, string[]]> {
    const got: Array<[string, string[]]> = [];
    const question = Object.freeze({ sessionId, add: (from: string, names: string[]) => void got.push([from, names]) });
    for (const listener of plugin.events.get("dsh-fish/tools") ?? []) listener(question, () => undefined);
    return got;
}

test("dsh-fish/tools：活着的会话来问，报 compress 和 acp_status；有按轮判的门才加上翻原话的两个", async () => {
    await withDshPlugin(async (plugin) => {
        plugin.sessions.add("session-abc");
        for (const id of ["session-abc", "abc"]) {
            assert.deepEqual(withGate(undefined, () => ask(plugin, id)), [["trillion-context", ["compress", "acp_status"]]], id);
            assert.deepEqual(withGate({}, () => ask(plugin, id)), [["trillion-context", ["compress", "acp_status", "search_context", "decompress"]]], id);
        }
        plugin.sessions.clear();
        plugin.sessions.add("abc");
        assert.equal(withGate(undefined, () => ask(plugin, "session-abc")).length, 1, "宿主那边不带前缀也认");
        assert.deepEqual(ask(plugin, "someone-else"), [], "不认识的会话不答");
        assert.deepEqual(ask(plugin, ""), []);
        assert.deepEqual(ask(plugin, undefined), []);
    });
});

test("dsh-fish/tools：只报真登记上的；登记作废就不报", async () => {
    await withDshPlugin(async (plugin) => {
        plugin.sessions.add("abc");
        assert.deepEqual(withGate({}, () => ask(plugin, "abc")), [["trillion-context", ["compress", "decompress"]]]);
        _resetRegisterForTest(_registerStateForTest().base, false);
        assert.deepEqual(ask(plugin, "abc"), []);
    }, ["compress", "decompress", "acp_cache"]);
});

test("dsh-fish/tools：没有 add、add 抛错、宿主查会话抛错，都不往外抛", () => {
    const registered = new Set(["compress"]);
    const deps = { registered, hasSession: () => true };
    for (const question of [undefined, null, {}, { sessionId: "abc" }, { sessionId: "abc", add: "x" }]) answerFishTools(question, deps);
    answerFishTools({ sessionId: "abc", add: () => { throw new Error("boom"); } }, deps);
    let called = false;
    answerFishTools({ sessionId: "abc", add: () => { called = true; } }, { registered, hasSession: () => { throw new Error("boom"); } });
    assert.equal(called, false, "认不出会话就不答");
});

test("停用会话先 running 后拿到清单，下一步仍看不到工具；热卸载只撤本次限制", async () => {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { stateDir } = await import("../src/paths.ts");
    const { hashId } = await import("../src/util.ts");
    const { _settleNativeForTest } = await import("../src/agent/dsh-native.ts");
    await withDshPlugin(async () => {
        const id = "late-manifest";
        const dir = path.join(stateDir(), "dsh-compression-off");
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, hashId(id)), "");
        const masks = new Set<string[]>([["other"]]);
        const agent = { session: { id }, ctx: { tools: {
            restrict: ({ deny }: { deny: string[] }) => {
                masks.add(deny);
                return () => { masks.delete(deny); };
            },
        } } };
        for (let i = 0; i < 2; i++) {
            const plugin = makeDshPlugin();
            plugin.ctx.agents.list = () => [agent];
            const disposers: Array<() => void> = [];
            plugin.ctx.effect = fn => {
                const dispose = fn();
                if (dispose) disposers.push(dispose);
            };
            await apply(plugin.ctx);
            if (i === 0) {
                for (const handler of plugin.events.get("agent/status")!) handler({ agent, status: "running" }, () => undefined);
            }
            assert.equal(plugin.tools.length, 0);
            await _settleNativeForTest();
            assert.deepEqual(plugin.tools, ["compress", "late_tool"]);
            assert.deepEqual(plugin.tools.filter(name => ![...masks].some(mask => mask.includes(name))), []);
            for (const dispose of disposers) dispose();
            assert.deepEqual([...masks], [["other"]]);
        }
    }, ["compress", "late_tool"]);
});
