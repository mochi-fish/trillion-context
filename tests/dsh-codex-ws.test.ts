// DSH 线的 codex：缺省先开 WebSocket，不经过 fetch，trillion 改写不到，整段不压缩。
// trillion 能接的时候让那一次连接失败，pi-ai 自己退回走 fetch；接不了的时候不拦；
// 别的 WebSocket 一概不动。
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installDshCodexWsGuard, isCodexSocketUrl } from "../src/agent/dsh-codex-ws.ts";
import { _guardCodexSocketForTest, _registerStateForTest, _resetRegisterForTest } from "../src/agent/dsh-native.ts";
import { runScoped, withDshPlugin } from "./dsh-native-harness.ts";
import { stateDir } from "../src/paths.ts";
import { hashId } from "../src/util.ts";

const CODEX = "wss://chatgpt.com/backend-api/codex/responses";

/** 只记下怎么被构造的假 WebSocket；真 WebSocket 会去连网。 */
const opened: Array<{ url: string; args: unknown[] }> = [];
class FakeSocket extends EventTarget {
    static readonly OPEN = 1;
    readonly url: string;
    constructor(...args: unknown[]) {
        super();
        this.url = String(args[0]);
        opened.push({ url: this.url, args });
        // 连不上：pi-ai 会当成连接失败
        queueMicrotask(() => this.dispatchEvent(new Event("error")));
    }
    close(): void {}
    send(): void {}
}

const realSocket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
const realFetch = globalThis.fetch;
function useFakeSocket(): void {
    opened.length = 0;
    Object.defineProperty(globalThis, "WebSocket", { value: FakeSocket, configurable: true, writable: true, enumerable: false });
}
afterEach(() => {
    if (realSocket !== undefined) Object.defineProperty(globalThis, "WebSocket", realSocket);
    globalThis.fetch = realFetch;
});

const open = (url: string, ...rest: unknown[]): unknown => new (globalThis.WebSocket as unknown as new (...a: unknown[]) => unknown)(url, ...rest);

test("只认 ws(s) 而且以 /codex/responses 结尾的地址", () => {
    for (const url of [CODEX, `${CODEX}?x=1`, "ws://127.0.0.1:9/codex/responses"]) assert.equal(isCodexSocketUrl(url), true, url);
    for (const url of ["https://chatgpt.com/backend-api/codex/responses", "wss://api.openai.com/v1/responses", "wss://chatgpt.com/backend-api/codex/responses/x", "wss://example.com/live", "不是地址", undefined]) {
        assert.equal(isCodexSocketUrl(url), false, String(url));
    }
});

test("能接就拦 codex 的；接不了、判断出错、撤掉以后都放行；别的 WebSocket 原样构造", () => {
    useFakeSocket();
    let healthy = true;
    const refused: string[] = [];
    const release = installDshCodexWsGuard({
        canTakeOver: () => {
            if (healthy) return true;
            throw new Error("boom");
        },
        onRefuse: (url) => void refused.push(url),
    });
    assert.throws(() => open(CODEX), /trillion-context/);
    assert.deepEqual(refused, [CODEX]);
    assert.equal(opened.length, 0, "没有真的去连");

    const init = { headers: { a: "b" } };
    const other = open("wss://example.com/live", init);
    assert.ok(other instanceof FakeSocket && other instanceof (globalThis.WebSocket as unknown as typeof FakeSocket));
    assert.deepEqual(opened[0]!.args, ["wss://example.com/live", init], "参数一个不改");
    assert.equal((globalThis.WebSocket as unknown as typeof FakeSocket).OPEN, 1, "静态常量还在");

    healthy = false;
    assert.ok(open(CODEX) instanceof FakeSocket, "判断出错就放行");
    healthy = true;
    release();
    assert.ok(open(CODEX) instanceof FakeSocket, "撤掉以后放行");
});

test("插件重新激活：只包一层，照新的那份判断；旧的那份再来撤，撤不掉新的", () => {
    useFakeSocket();
    const releaseOld = installDshCodexWsGuard({ canTakeOver: () => false, onRefuse: () => {} });
    const wrapped = globalThis.WebSocket;
    const releaseNew = installDshCodexWsGuard({ canTakeOver: () => true, onRefuse: () => {} });
    assert.equal(globalThis.WebSocket, wrapped);
    releaseOld();
    assert.throws(() => open(CODEX), /trillion-context/);
    releaseNew();
    assert.ok(open(CODEX) instanceof FakeSocket);
});

test("接在 DSH 插件上：代理在、工具登记好、认得出会话，才拦", async () => {
    await withDshPlugin(async (plugin) => {
        useFakeSocket();
        const release = _guardCodexSocketForTest(plugin.ctx);
        const dial = (options: Record<string, unknown>): Promise<string> => runScoped(plugin, options, () => {
            try {
                open(CODEX);
                return "连了";
            } catch {
                return "拦了";
            }
        });
        const line = { provider: "openai-codex", model: "model-x" };
        assert.equal(await dial({ sessionId: "s1", ...line }), "拦了");
        const disabled = path.join(stateDir(), "dsh-compression-off");
        mkdirSync(disabled, { recursive: true });
        writeFileSync(path.join(disabled, hashId("s-off")), "");
        assert.equal(await dial({ sessionId: "s-off", ...line }), "连了", "只放过停用的会话");
        assert.equal(await dial({ sessionId: "s1", ...line }), "拦了");
        assert.equal(await dial(line), "连了", "认不出会话，拦下来也压缩不了");

        const origin = _registerStateForTest().base;
        _resetRegisterForTest(undefined, true);
        assert.equal(await dial({ sessionId: "s1", ...line }), "连了", "代理不在");
        _resetRegisterForTest(origin, false);
        assert.equal(await dial({ sessionId: "s1", ...line }), "连了", "工具没登记好");
        release();
    });
});

test("真的 pi-ai codex 实现：拦下来以后自己退回走 fetch；不拦就照旧先开 WebSocket", async () => {
    const provider = fileURLToPath(new URL("../node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js", import.meta.url));
    const { stream } = (await import(pathToFileURL(provider).href)) as { stream: (model: unknown, context: unknown, options: unknown) => AsyncIterable<unknown> };
    useFakeSocket();
    const fetched: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
        fetched.push(String(input));
        return new Response("no", { status: 400 });
    }) as typeof fetch;
    const jwt = `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct" } })).toString("base64url")}.x`;
    const model = { id: "model-x", name: "model-x", api: "openai-codex-responses", provider: "openai-codex", baseUrl: "https://chatgpt.com/backend-api", reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000, maxTokens: 100 };
    const run = async (sessionId: string): Promise<void> => {
        for await (const _ of stream(model, { messages: [{ role: "user", content: "hi", timestamp: 0 }] }, { apiKey: jwt, sessionId, maxRetries: 0 })) { /* 读完就好 */ }
    };

    const release = installDshCodexWsGuard({ canTakeOver: () => true, onRefuse: () => {} });
    await run("guarded");
    assert.equal(opened.length, 0, "没有开 WebSocket");
    assert.deepEqual(fetched, ["https://chatgpt.com/backend-api/codex/responses"], "同一个请求走了 fetch");

    release();
    fetched.length = 0;
    await run("plain");
    assert.deepEqual(opened.map((o) => o.url), [CODEX], "对照：不拦就先开 WebSocket");
});
