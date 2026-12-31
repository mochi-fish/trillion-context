// dsh-native 的测试夹具：假的 cordis 上下文 + 假的代理（只答工具清单），跑一遍真的
// apply()。node:test 下 apply() 不起代理、不换 fetch。
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { apply, _registerStateForTest, _resetRegisterForTest, _settleNativeForTest, type PluginContext } from "../src/agent/dsh-native.ts";
import { rmrf } from "./tmp-rm.ts";

type Listener = (payload: unknown, next: () => unknown) => unknown;
type CommandOutcome = { kind: string; text: string };

export interface DshPlugin {
    ctx: PluginContext;
    events: Map<string, Listener[]>;
    tools: string[];
    commands: Map<string, () => Promise<CommandOutcome>>;
    /** 宿主里活着的会话。 */
    sessions: Set<string>;
    /** 设置页首屏拿到的那一份（webserver/index-inject 的 __TRILLION__）。 */
    snapshot: () => Record<string, unknown>;
}

export function makeDshPlugin(): DshPlugin {
    const events = new Map<string, Listener[]>();
    const tools: string[] = [];
    const commands: DshPlugin["commands"] = new Map();
    const sessions = new Set<string>();
    const ctx = {
        inject: (deps: readonly string[], cb: (sub: unknown) => void) => {
            if (deps.includes("llm")) cb({});
        },
        on: (name: string, listener: Listener) => void events.set(name, [...(events.get(name) ?? []), listener]),
        tools: { register: (tool: { name: string }) => void tools.push(tool.name) },
        commands: { register: (c: { name: string; handler: () => Promise<CommandOutcome> }) => void commands.set(c.name, c.handler) },
        agents: { currentInitiator: () => undefined, get: (id: string) => (sessions.has(id) ? { session: { id } } : undefined) },
    } as unknown as PluginContext;
    const snapshot = (): Record<string, unknown> => {
        const table: Array<{ name: string; value: Record<string, unknown> }> = [];
        for (const l of events.get("webserver/index-inject") ?? []) l(table, () => undefined);
        return table.find((r) => r.name === "__TRILLION__")?.value ?? {};
    };
    return { ctx, events, tools, commands, sessions, snapshot };
}

/** 隔开本机的环境变量和配置文件跑一段。 */
export async function withDshEnv<T>(env: Record<string, string | undefined>, fn: (dir: string) => Promise<T>): Promise<T> {
    const dir = mkdtempSync(path.join(tmpdir(), "trillion-dsh-harness-"));
    const config = path.join(dir, "config.json");
    writeFileSync(config, "{}");
    const wanted: Record<string, string | undefined> = {
        TRILLION_CONTEXT_PROXY: undefined, TRILLION_CONTEXT_ATTACH: undefined, TRILLION_CONTEXT_PLUGIN: undefined,
        TRILLION_NATIVE_DSH: undefined, TRILLION_PROVIDER_REWRITES: undefined, DSH_HOME: dir, TRILLION_CONFIG_FILE: config, ...env,
    };
    const saved = Object.fromEntries(Object.keys(wanted).map((k) => [k, process.env[k]]));
    const put = (vars: Record<string, string | undefined>): void => {
        for (const [k, v] of Object.entries(vars)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    };
    put(wanted);
    try {
        return await fn(dir);
    } finally {
        await _settleNativeForTest();
        _resetRegisterForTest(undefined);
        put(saved);
        rmrf(dir);
    }
}

const TOOLS = ["compress", "decompress", "search_context", "acp_status"];

/** 代理在、工具登记好了的插件。host 是宿主另外给的东西（条目表、已启动列表）。 */
export async function withDshPlugin(fn: (plugin: DshPlugin, origin: string) => Promise<void>, toolNames: readonly string[] = TOOLS, host: Partial<PluginContext> = {}, extra?: RequestListener): Promise<void> {
    const server = createServer((req, res) => {
        const ok = (req.url ?? "").startsWith("/__bili/plugin/manifest");
        if (!ok && extra) return extra(req, res);
        res.writeHead(ok ? 200 : 404, { "content-type": "application/json" });
        res.end(JSON.stringify(ok ? { version: "1.0.0", tools: { anthropic: toolNames.map((name) => ({ name, description: name, input_schema: { type: "object" } })) } } : {}));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    try {
        await withDshEnv({ TRILLION_CONTEXT_PROXY: origin }, async () => {
            _resetRegisterForTest(origin);
            const plugin = makeDshPlugin();
            Object.assign(plugin.ctx, host);
            await apply(plugin.ctx);
            await _settleNativeForTest();
            if (!_registerStateForTest().toolsReady) throw new Error("tools were not registered");
            await fn(plugin, origin);
        });
    } finally {
        server.closeAllConnections();
        server.close();
    }
}

/** 过一遍登记好的 llm/stream，像宿主那样把流读完；chunks 由假适配器给出。 */
export async function runStream(plugin: DshPlugin, options: Record<string, unknown>, chunks: () => AsyncIterable<unknown>): Promise<void> {
    const composed = (plugin.events.get("llm/stream") ?? []).reduceRight<() => unknown>((next, listener) => () => listener(options, next), chunks);
    for await (const _ of composed() as AsyncIterable<unknown>) { /* 读完 */ }
}

/** 在一次请求的作用域里跑一段，返回它的结果。 */
export async function runScoped<T>(plugin: DshPlugin, options: Record<string, unknown>, fn: () => T | Promise<T>): Promise<T> {
    let out: T | undefined;
    await runStream(plugin, options, async function* () {
        out = await fn();
        yield { type: "finish", reason: { kind: "error" } };
    });
    return out as T;
}
