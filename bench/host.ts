// 测速用的「一整套环境」：假模型、真代理进程、真 DSH 插件。
// 代理就是正式入口 src/index.ts，单独一个进程；插件在本进程里按 DSH 的方式装上，
// 接管 fetch，和真机上走的是同一条路。
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const PROBE = pathToFileURL(path.join(ROOT, "bench", "probe.mjs")).href;
export const MODEL = "bench-model";
/** 大到不会触发自动压缩：测的是处理会话的速度，折叠由脚本按固定位置发起。 */
const WINDOW = 20_000_000;

export type Format = "anthropic" | "openai";
const MODEL_PATH: Record<Format, string> = { anthropic: "/v1/messages", openai: "/v1/chat/completions" };

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 假模型的一次回答。gapMs 是相邻两块之间固定等多久。 */
export interface Reply { chunks: string[]; gapMs?: number; toolCall?: { id: string; name: string; args: unknown } }

/** 假模型：收全请求后立刻按计划回答，记下收全的时刻和每一块发出的时刻。 */
export class FakeModel {
    readonly requests: Array<{ body: Buffer; at: number }> = [];
    /** 每个文字块发出的时刻。 */
    readonly sentAt: number[] = [];
    /** 每次回答写完的时刻。 */
    readonly repliedAt: number[] = [];
    plan: Reply[] = [];
    private readonly server = http.createServer((req, res) => {
        const parts: Buffer[] = [];
        req.on("data", (c: Buffer) => parts.push(c));
        req.on("end", () => {
            this.requests.push({ body: Buffer.concat(parts), at: performance.now() });
            void this.answer(res, req.url?.includes("chat/completions") ? "openai" : "anthropic", this.plan.shift() ?? { chunks: ["好的。"] });
        });
    });

    async listen(): Promise<void> {
        this.server.listen(0, "127.0.0.1");
        await once(this.server, "listening");
    }

    get origin(): string {
        return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    }

    get last(): { body: Buffer; at: number } {
        return this.requests.at(-1)!;
    }

    close(): void {
        this.server.close();
        this.server.closeAllConnections();
    }

    private async answer(res: http.ServerResponse, format: Format, reply: Reply): Promise<void> {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.socket?.setNoDelay(true);
        const a = (type: string, data: object): string => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`;
        const o = (delta: object, finish: string | null = null): string => `data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        const usage = { input_tokens: 1000, output_tokens: 10 };
        if (format === "anthropic") res.write(a("message_start", { message: { id: "m", type: "message", role: "assistant", content: [], model: MODEL, usage } }) + a("content_block_start", { index: 0, content_block: { type: "text", text: "" } }));
        else res.write(o({ role: "assistant" }));
        for (const text of reply.chunks) {
            if (reply.gapMs) await sleep(reply.gapMs);
            this.sentAt.push(performance.now());
            res.write(format === "anthropic" ? a("content_block_delta", { index: 0, delta: { type: "text_delta", text } }) : o({ content: text }));
        }
        const call = reply.toolCall;
        if (format === "anthropic") {
            let tail = a("content_block_stop", { index: 0 });
            if (call) tail += a("content_block_start", { index: 1, content_block: { type: "tool_use", id: call.id, name: call.name, input: {} } }) + a("content_block_delta", { index: 1, delta: { type: "input_json_delta", partial_json: JSON.stringify(call.args) } }) + a("content_block_stop", { index: 1 });
            res.end(tail + a("message_delta", { delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null }, usage: { output_tokens: 10 } }) + a("message_stop", {}));
        } else {
            const tail = call ? o({ tool_calls: [{ index: 0, id: call.id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.args) } }] }) : "";
            res.end(`${tail}${o({}, call ? "tool_calls" : "stop")}data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", created: 1, model: MODEL, choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010 } })}\n\ndata: [DONE]\n\n`);
        }
        this.repliedAt.push(performance.now());
    }
}

/** 等到 HTTP 回 200；代理要等存储开好、历史会话读完才算好。 */
async function waitHealthy(origin: string, child: ChildProcess): Promise<void> {
    for (const deadline = Date.now() + 120_000; Date.now() < deadline; await sleep(20)) {
        if (child.exitCode !== null) throw new Error(`代理启动失败（退出码 ${child.exitCode}）`);
        const ok = await fetch(`${origin}/__bili/health`).then((r) => r.ok, () => false);
        if (ok) return;
    }
    throw new Error("代理两分钟没起来");
}

export interface Usage { cpuMs: number; peakRssMb: number; writtenMb: number }

/** 被测的代理进程。配置和状态都在本进程的假 HOME 里（bench/run.ts 设好的环境变量）。 */
export class Proxy {
    private child: ChildProcess | undefined;
    private port = 0;

    /** engine：search_context 用哪种找法，都是正式配置里能选的。 */
    constructor(model: FakeModel, engine: "substring" | "cjk" = "substring") {
        const file = path.join(process.env.XDG_CONFIG_HOME!, "trillion-context", "config.json");
        mkdirSync(path.dirname(file), { recursive: true });
        writeFileSync(file, JSON.stringify({
            providers: { [model.origin]: { models: { [MODEL]: { context: WINDOW } } } },
            modelContextLimit: WINDOW,
            compress: { search: { engine } },
            mitm: { enabled: false },
            // 这一项按机器随机抽 5% 打开；钉死，免得同一份代码在两台机器上走两条路
            rollout: { features: { pluginFullResendWatermark: false } },
        }));
        process.env.TRILLION_CONFIG_FILE = file;
    }

    get origin(): string {
        return `http://127.0.0.1:${this.port}`;
    }

    /** 重启沿用同一个端口：插件认的是地址，和真机上一样。 */
    async start(): Promise<void> {
        if (this.port === 0) {
            const probe = net.createServer().listen(0, "127.0.0.1");
            await once(probe, "listening");
            this.port = (probe.address() as AddressInfo).port;
            await new Promise((r) => probe.close(r));
        }
        this.child = spawn(process.execPath, ["--import", PROBE, "--import", "tsx", path.join(ROOT, "src", "index.ts"), "start", "--port", String(this.port)], {
            cwd: ROOT,
            env: { ...process.env, BENCH_PROXY: "1" },
            stdio: ["ignore", "ignore", "inherit", "ipc"],
        });
        await waitHealthy(this.origin, this.child);
    }

    async usage(): Promise<Usage> {
        this.child!.send("usage");
        const [{ cpu, resources }] = (await once(this.child!, "message")) as [{ cpu: NodeJS.CpuUsage; resources: NodeJS.ResourceUsage }];
        // Linux 上 fsWrite 以 512 字节为单位，数的是真要落盘的量
        return { cpuMs: (cpu.user + cpu.system) / 1000, peakRssMb: resources.maxRSS / 1024, writtenMb: resources.fsWrite / 2048 };
    }

    /** 等代理忙完，返回那时的用量。回答完它要攒半秒才存盘（persist 的防抖），
     *  所以先等过这半秒、再等 CPU 静下来；不等的话，上一轮的尾巴会算进下一轮。 */
    async settle(): Promise<Usage> {
        await sleep(560);
        let last = await this.usage();
        for (let quiet = 0; quiet < 3; ) {
            await sleep(30);
            const now = await this.usage();
            quiet = now.cpuMs - last.cpuMs < 6 ? quiet + 1 : 0;
            last = now;
        }
        return last;
    }

    /** 正常退出（会先存盘），和关掉 DSH 时一样。 */
    async stop(): Promise<void> {
        const child = this.child;
        if (!child || child.exitCode !== null) return;
        const gone = once(child, "exit");
        child.send("stop");
        const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
        await gone;
        clearTimeout(timer);
    }
}

export interface ToolDef { name: string; description: string; parameters: unknown }
/** arrivals：到手的文字长到 length 个字，是在什么时刻。 */
export interface Sent { arrivals: Array<{ length: number; at: number }>; text: string }

/** 一个聊天客户端：怎么发请求、怎么用折叠和查历史这些工具。 */
export interface Client {
    /** 客户端要自己写进请求的工具；没有插件的路上由代理塞，这里是空的。 */
    tools: ToolDef[];
    send(format: Format, body: string): Promise<Sent>;
    /** body 给出此刻的整段会话：没有插件的路上，工具只能由模型在一次请求里调。 */
    tool(name: string, args: unknown, format: Format, body: () => string): Promise<{ text: string; ms: number }>;
}

/** 逐块读一条回答。 */
class SseReader {
    readonly arrivals: Sent["arrivals"] = [];
    text = "";
    rest = "";
    private readonly decoder = new TextDecoder();
    push(chunk: Uint8Array): void {
        const at = performance.now();
        const lines = (this.rest + this.decoder.decode(chunk, { stream: true })).split("\n");
        this.rest = lines.pop()!;
        for (const line of lines) {
            if (!line.startsWith("data: {")) continue;
            const d = JSON.parse(line.slice(6)) as { type?: string; error?: unknown; delta?: { text?: string }; choices?: Array<{ delta?: { content?: string } }> };
            if (d.type === "error" || d.error !== undefined) throw new Error(`代理回了错误：${line.slice(0, 300)}`);
            const text = d.delta?.text ?? d.choices?.[0]?.delta?.content;
            if (text) {
                this.text += text;
                this.arrivals.push({ length: this.text.length, at });
            }
        }
    }
}

export async function postJson(url: string, body: object, headers: Record<string, string> = {}): Promise<Record<string, unknown>> {
    const payload = JSON.stringify(body);
    // 不用 fetch：装了插件以后它被接管了
    const req = http.request(url, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...headers } });
    req.end(payload);
    const [res] = (await once(req, "response")) as [http.IncomingMessage];
    let text = "";
    for await (const c of res.setEncoding("utf8")) text += c;
    if (res.statusCode !== 200) throw new Error(`${new URL(url).pathname} 回了 ${res.statusCode}：${text.slice(0, 300)}`);
    return JSON.parse(text) as Record<string, unknown>;
}

async function readReply(status: number, stream: AsyncIterable<Uint8Array>): Promise<Sent> {
    const reader = new SseReader();
    for await (const chunk of stream) reader.push(chunk);
    if (status !== 200) throw new Error(`代理回了 ${status}：${reader.rest.slice(0, 300)}`);
    return { arrivals: reader.arrivals, text: reader.text };
}

/** 没有插件的客户端：把模型地址写成代理的 /bili/<上游>，工具由代理自己塞、自己执行。 */
export function plainClient(proxy: Proxy, model: FakeModel, conversation: string): Client {
    const send = async (format: Format, body: string): Promise<Sent> => {
        const req = http.request(`${proxy.origin}/bili/${model.origin}${MODEL_PATH[format]}`, { method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-acp-session": conversation } });
        req.end(body);
        const [res] = (await once(req, "response")) as [http.IncomingMessage];
        return readReply(res.statusCode!, res);
    };
    let calls = 0;
    return {
        tools: [],
        send,
        async tool(name, args, format, body) {
            // 假模型先调工具，代理执行完会带着结果再问一次：结果就在第二次请求的最后
            model.plan = [{ chunks: ["我查一下。"], toolCall: { id: `loop_${++calls}`, name, args } }];
            const before = model.requests.length;
            await send(format, body());
            if (model.requests.length !== before + 2) throw new Error(`代理没有执行 ${name}（模型收到 ${model.requests.length - before} 次请求）`);
            const { messages } = JSON.parse(model.last.body.toString("utf8")) as { messages: Array<{ content: string | Array<{ content: string }> }> };
            const { content } = messages.at(-1)!;
            return { text: typeof content === "string" ? content : content[0]!.content, ms: model.last.at - model.repliedAt.at(-2)! };
        },
    };
}

interface HostTool { name: string; description?: string; parameters: unknown; execute(args: unknown, exec: object): Promise<unknown> }

/** 装上真插件的 DSH：插件接管本进程的 fetch，照常往模型地址发就行。 */
export async function dshClient(proxy: Proxy, model: FakeModel, conversation: string): Promise<Client> {
    process.env.TRILLION_CONTEXT_ATTACH = proxy.origin;
    const { apply } = await import("../src/agent/dsh-native.ts");
    const agent = { session: { id: conversation } };
    const tools: HostTool[] = [];
    let ready: (() => unknown) | undefined;
    // 只给插件真正要用的几样宿主能力
    const ctx = {
        tools: { register: (t: HostTool) => tools.push(t) },
        commands: { register: () => {} },
        agents: { currentInitiator: () => agent },
        on: (event: string, fn: () => unknown) => {
            if (event === "trillion-context/tools-ready") ready = fn;
        },
        inject: () => {},
        reflect: { provide: () => {} },
    };
    await apply(ctx as unknown as Parameters<typeof apply>[0]);
    await ready?.();
    if (tools.length === 0) throw new Error("插件没登记上工具");
    return {
        tools: tools.map((t) => ({ name: t.name, description: t.description ?? "", parameters: t.parameters })),
        async send(format, body) {
            const res = await fetch(`${model.origin}${MODEL_PATH[format]}`, { method: "POST", headers: { "content-type": "application/json" }, body });
            return readReply(res.status, res.body! as unknown as AsyncIterable<Uint8Array>);
        },
        async tool(name, args) {
            const tool = tools.find((t) => t.name === name);
            if (!tool) throw new Error(`插件没有登记 ${name}`);
            const t = performance.now();
            const text = String(await tool.execute(args, { agent }));
            return { text, ms: performance.now() - t };
        },
    };
}
