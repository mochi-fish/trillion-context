import { test } from "node:test";
import assert from "node:assert/strict";
import { pipePluginChatWithStrip, pipePluginResponsesWithStrip } from "../src/plugin.ts";
import { setLogCapture } from "../src/logger.ts";
import { DEGENERATE_RETRY_NUDGE, injectContinuationNudge } from "../src/degenerate-retry.ts";
import { createSession, type Session } from "../src/session.ts";

// The plugin pipe is what serves plugin-mode agents (this machine's omp
// sessions among them). A turn whose ONLY text is an echoed render tag is
// emptied by the tag filter, so the host receives a completed turn with no text
// and no tool call and aborts it — the #732/#821 retry, which the compress loop
// already ships for its own request path, is re-issued here on the agent's own
// body. These tests pin the pipe half of that contract.

function makeSession(): Session {
    return {
        id: "testsess",
        protocol: "openai",
        upstreamOrigin: "http://127.0.0.1:9/v1",
        label: "test",
        createdAt: 0,
        lastUsedAt: 0,
        requests: 0,
        lastInputTokens: 0,
        stats: {},
        dirty: false,
    } as unknown as Session;
}

function makeRes(chunks: string[]) {
    return {
        writes: chunks,
        write(b: Buffer | string) {
            chunks.push(typeof b === "string" ? b : b.toString("utf8"));
            return true;
        },
        end(b?: Buffer | string) {
            if (b !== undefined) chunks.push(typeof b === "string" ? b : b.toString("utf8"));
        },
        once() {},
        destroyed: false,
        writableEnded: false,
    } as unknown as import("node:http").ServerResponse;
}

function streamOf(events: string[]): ReadableStream<Uint8Array> {
    const enc = new TextEncoder();
    let i = 0;
    return new ReadableStream<Uint8Array>({
        pull(controller) {
            if (i < events.length) {
                controller.enqueue(enc.encode(events[i]));
                i += 1;
            } else {
                controller.close();
            }
        },
    });
}

const TAG_OPEN = "\x3cacp tokens=\"247\" type=\"text\"\x3e";
const TAG_CLOSE = "\x3c/acp\x3e";

function chatChunk(delta: Record<string, unknown>, extra: Record<string, unknown> = {}): string {
    return `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`;
}

const DONE = "data: [DONE]\n\n";

function chatStop(reason = "stop"): string {
    return `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`;
}

/** The failing turn in production: the model imitates the render tag it saw in
 *  its prompt and emits nothing else, so the filter empties the whole turn. */
function echoOnlyTurn(): string[] {
    return [chatChunk({ role: "assistant" }), chatChunk({ content: `${TAG_OPEN}m00155${TAG_CLOSE}` }), chatStop(), DONE];
}

function proseTurn(text: string): string[] {
    return [chatChunk({ role: "assistant" }), chatChunk({ content: text }), chatStop(), DONE];
}

const sse = (event: string, data: unknown): string => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

function anthropicEchoOnlyTurn(): string[] {
    return [
        sse("message_start", { type: "message_start", message: { id: "msg_1", role: "assistant", usage: { input_tokens: 40 } } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `${TAG_OPEN}m00155${TAG_CLOSE}` } }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }),
        sse("message_stop", { type: "message_stop" }),
    ];
}

function anthropicProseTurn(text: string, stopReason = "end_turn"): string[] {
    return [
        sse("message_start", { type: "message_start", message: { id: "msg_2", role: "assistant", usage: { input_tokens: 40 } } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: 9 } }),
        sse("message_stop", { type: "message_stop" }),
    ];
}

test("only an Anthropic refusal from the identified response logs its request ID", async () => {
    const refusal = anthropicProseTurn("fixture response body", "refusal");
    for (const [first, retry, expected] of [
        [refusal, undefined, ["[plugin] Anthropic stop_reason=refusal request-id=req_fixture"]],
        [anthropicProseTurn("ordinary reply"), undefined, []],
        [anthropicEchoOnlyTurn(), refusal, []],
    ] as const) {
        const logs: string[] = [];
        const output: string[] = [];
        await pipePluginChatWithStrip(streamOf(first), makeRes(output), "anthropic", makeSession(),
            (message) => logs.push(message), retry ? async () => streamOf(retry) : undefined,
            "https://api.anthropic.com", undefined, undefined, { requestId: "req_fixture" });
        assert.deepEqual(logs.filter(message => message.includes("request-id=")), expected);
        if (first === refusal || retry) assert.match(output.join(""), /"stop_reason":"refusal"/);
    }
});

function textDeltas(raw: string, protocol: "openai" | "anthropic"): string {
    const re =
        protocol === "anthropic" ? /"type":"text_delta","text":"((?:[^"\\]|\\.)*)"/g : /"content":"((?:[^"\\]|\\.)*)"/g;
    return [...raw.matchAll(re)].map((m) => JSON.parse(`"${m[1]}"`) as string).join("");
}

test("plugin chat retries once when the turn's only text was a stripped render-tag echo", async () => {
    const out: string[] = [];
    const res = makeRes(out);
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(proseTurn("real answer after the nudge")));
    };
    await pipePluginChatWithStrip(streamOf(echoOnlyTurn()), res, "openai", makeSession(), undefined, refetch);
    const text = out.join("");
    assert.equal(calls, 1, "exactly one re-issue");
    assert.equal(textDeltas(text, "openai"), "real answer after the nudge", "the retry's content reaches the client");
    assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1, "one turn, one terminal");
    assert.ok(!text.includes("m00155"), "the echoed tag never leaks");
    assert.equal((text.match(/"finish_reason":"stop"/g) ?? []).length, 1, "the first attempt's terminal is dropped, not doubled");
});

test("plugin chat does not retry a turn that already delivered visible text", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(proseTurn("unwanted")));
    };
    await pipePluginChatWithStrip(streamOf(proseTurn("the model answered")), makeRes(out), "openai", makeSession(), undefined, refetch);
    assert.equal(calls, 0, "no re-issue when the turn was not empty");
    assert.equal(textDeltas(out.join(""), "openai"), "the model answered");
});

test("plugin chat does not retry a turn that produced a tool call", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(proseTurn("unwanted")));
    };
    const events = [
        chatChunk({ role: "assistant" }),
        chatChunk({ content: `${TAG_OPEN}m00155${TAG_CLOSE}` }),
        `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "compress", arguments: "{}" } }] }, finish_reason: null }] })}\n\n`,
        chatStop("tool_calls"),
        DONE,
    ];
    await pipePluginChatWithStrip(streamOf(events), makeRes(out), "openai", makeSession(), undefined, refetch);
    assert.equal(calls, 0, "a tool call is not an empty turn");
    assert.ok(out.join("").includes("compress"), "the agent's own tool call still passes through");
});

test("plugin chat does not retry a turn the provider ended on a non-clean reason", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(proseTurn("unwanted")));
    };
    const events = [chatChunk({ role: "assistant" }), chatChunk({ content: `${TAG_OPEN}m00155${TAG_CLOSE}` }), chatStop("content_filter"), DONE];
    await pipePluginChatWithStrip(streamOf(events), makeRes(out), "openai", makeSession(), undefined, refetch);
    assert.equal(calls, 0, "a filtered turn must not be re-prompted");
});

test("plugin chat passes the empty turn through and warns when the retry is empty too", async () => {
    const out: string[] = [];
    const logs: string[] = [];
    setLogCapture((_level, msg) => {
        logs.push(msg);
    });
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf([DONE]));
    };
    try {
        await pipePluginChatWithStrip(streamOf(echoOnlyTurn()), makeRes(out), "openai", makeSession(), undefined, refetch);
    } finally {
        setLogCapture(null);
    }
    const text = out.join("");
    assert.equal(calls, 1, "one attempt only");
    assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1, "the retry's own terminal closes the turn");
    assert.ok(
        logs.some((l) => l.includes("degenerate")),
        `a still-empty turn stays visible to the operator, got: ${JSON.stringify(logs)}`,
    );
});

test("plugin chat passes the empty turn through when the retry cannot be issued", async () => {
    const out: string[] = [];
    const logs: string[] = [];
    setLogCapture((_level, msg) => {
        logs.push(msg);
    });
    try {
        await pipePluginChatWithStrip(streamOf(echoOnlyTurn()), makeRes(out), "openai", makeSession(), undefined, () => Promise.resolve(null));
    } finally {
        setLogCapture(null);
    }
    const text = out.join("");
    assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1, "the original terminal is presented unchanged");
    const dataLines = text.split("\n").filter((l) => l.startsWith("data:")).filter((l) => !l.includes("[DONE]"));
    for (const l of dataLines) {
        assert.doesNotThrow(() => JSON.parse(l.slice(5).trim()), "every data line stays valid JSON");
    }
});

test("plugin chat (anthropic) lands the retry's content in a block after the client's own", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(anthropicProseTurn("the continuation")));
    };
    await pipePluginChatWithStrip(streamOf(anthropicEchoOnlyTurn()), makeRes(out), "anthropic", makeSession(), undefined, refetch);
    const text = out.join("");
    assert.equal(calls, 1);
    assert.equal((text.match(/"type":"message_start"/g) ?? []).length, 1, "the retry must not re-open the message");
    assert.equal((text.match(/"type":"message_stop"/g) ?? []).length, 1, "one turn, one terminal");
    assert.equal(textDeltas(text, "anthropic"), "the continuation");
    assert.ok(text.includes('"index":1'), `the retry's block follows the client's closed block 0, got: ${text}`);
});

test("the continuation retry body carries the nudge as a trailing user turn", () => {
    const openaiBody = JSON.stringify({ model: "m", messages: [{ role: "user", content: "hi" }] });
    const merged = JSON.parse(injectContinuationNudge("openai", openaiBody)!) as { messages: { role: string; content: string }[] };
    assert.equal(merged.messages.length, 1, "merged into the existing user turn instead of adding a second one");
    assert.equal(merged.messages[0]!.role, "user");
    assert.ok(merged.messages[0]!.content.startsWith("hi"), "the original text is preserved");
    assert.ok(
        merged.messages[0]!.content.includes("ended without a tool call"),
        `the nudge text is appended, got: ${merged.messages[0]!.content}`,
    );

    const anthropicBody = JSON.stringify({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
    const asBlock = JSON.parse(injectContinuationNudge("anthropic", anthropicBody)!) as {
        messages: { content: { type: string; text: string }[] }[];
    };
    assert.equal(asBlock.messages[0]!.content.length, 2, "anthropic content is a block array");
    assert.equal(asBlock.messages[0]!.content[1]!.text, DEGENERATE_RETRY_NUDGE);

    const assistantLast = JSON.stringify({ messages: [{ role: "assistant", content: "done" }] });
    const appended = JSON.parse(injectContinuationNudge("openai", assistantLast)!) as { messages: { role: string }[] };
    assert.equal(appended.messages.length, 2, "a body ending on the assistant side gets a fresh user turn");

    assert.equal(injectContinuationNudge("openai", JSON.stringify({ foo: 1 })), null, "unusable body is reported, not mangled");
    assert.equal(injectContinuationNudge("openai", "{not json"), null);
});

// The Responses pipe carries the same defect for omp's codex subagent turns,
// but its terminal is a FAMILY (output_text.done, content_part.done,
// output_item.done) decided by response.completed, and every event carries ids
// the client already holds. So the retry holds that family until the completion
// decides, and reframes the retry onto those ids: the client sees one turn.
function responsesEchoOnlyTurn(): string[] {
    return [
        sse("response.created", { type: "response.created", response: { id: "resp_1", status: "in_progress" } }),
        sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "item_1", type: "message", content: [] } }),
        sse("response.content_part.added", { type: "response.content_part.added", item_id: "item_1", output_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "item_1", output_index: 0, delta: `${TAG_OPEN}m00155${TAG_CLOSE}` }),
        sse("response.output_text.done", { type: "response.output_text.done", item_id: "item_1", output_index: 0, text: `${TAG_OPEN}m00155${TAG_CLOSE}` }),
        sse("response.completed", {
            type: "response.completed",
            response: {
                id: "resp_1",
                status: "completed",
                output: [{ id: "item_1", type: "message", content: [{ type: "output_text", text: `${TAG_OPEN}m00155${TAG_CLOSE}` }] }],
            },
        }),
    ];
}

function responsesProseTurn(text: string, responseId = "resp_2", itemId = "item_2", status = "completed"): string[] {
    return [
        sse("response.created", { type: "response.created", response: { id: responseId, status: "in_progress" } }),
        sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: itemId, type: "message", content: [] } }),
        sse("response.content_part.added", { type: "response.content_part.added", item_id: itemId, output_index: 0, part: { type: "output_text", text: "" } }),
        sse("response.output_text.delta", { type: "response.output_text.delta", item_id: itemId, output_index: 0, delta: text }),
        sse("response.output_text.done", { type: "response.output_text.done", item_id: itemId, output_index: 0, text }),
        // The frame that carries the item's identity NESTED rather than as
        // `item_id`: it reaches the client, so it must be rewritten too.
        sse("response.output_item.done", { type: "response.output_item.done", output_index: 0, item: { id: itemId, type: "message", content: [{ type: "output_text", text }] } }),
        sse(status === "completed" ? "response.completed" : "response.failed", {
            type: status === "completed" ? "response.completed" : "response.failed",
            response: { id: responseId, status, output: [{ id: itemId, type: "message", content: [{ type: "output_text", text }] }] },
        }),
    ];
}

function responsesDeltas(raw: string): string {
    return [...raw.matchAll(/"delta":"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`) as string).join("");
}

test("plugin responses retries once when the turn's only text was a stripped echo", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(responsesProseTurn("recovered after the nudge")));
    };
    await pipePluginResponsesWithStrip(streamOf(responsesEchoOnlyTurn()), makeRes(out), makeSession(), undefined, refetch);
    const text = out.join("");
    assert.equal(calls, 1, "exactly one re-issue");
    assert.equal(responsesDeltas(text), "recovered after the nudge", "the retry's prose is what the client assembles");
    assert.equal((text.match(/"type":"response\.created"/g) ?? []).length, 1, "the retry does not open a second response");
    assert.equal((text.match(/"type":"response\.completed"/g) ?? []).length, 1, "one turn, one terminal");
    assert.equal((text.match(/"type":"response\.output_item\.added"/g) ?? []).length, 1, "the retry's own added events are dropped");
    assert.ok(!text.includes("m00155"), "the echoed tag never leaks");
    assert.ok(!text.includes("item_2") && !text.includes("resp_2"), `the retry's ids are rewritten onto the client's, got: ${text}`);
    assert.ok(text.includes('"item_id":"item_1"'), "the retry's deltas carry the item id the client already holds");
});

test("plugin responses releases the held done-family events on a healthy turn", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(responsesProseTurn("unwanted")));
    };
    await pipePluginResponsesWithStrip(streamOf(responsesProseTurn("the model answered")), makeRes(out), makeSession(), undefined, refetch);
    const text = out.join("");
    assert.equal(calls, 0, "no re-issue when the turn was not empty");
    assert.equal(responsesDeltas(text), "the model answered");
    const done = text.indexOf('"type":"response.output_text.done"');
    const completed = text.indexOf('"type":"response.completed"');
    assert.ok(done >= 0 && completed > done, `holding must not reorder the turn, got: ${text}`);
});

test("plugin responses does not retry a completed turn whose text arrives only in the done event", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(responsesProseTurn("unwanted")));
    };
    const events = responsesProseTurn("the whole answer off-stream", "resp_3", "item_3").filter((e) => !e.includes("response.output_text.delta"));
    await pipePluginResponsesWithStrip(streamOf(events), makeRes(out), makeSession(), undefined, refetch);
    assert.equal(calls, 0, "text the client would receive from the done event is not an empty turn");
});

test("plugin responses does not retry a turn that produced a function call", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(responsesProseTurn("unwanted")));
    };
    const events = [
        sse("response.created", { type: "response.created", response: { id: "resp_1", status: "in_progress" } }),
        sse("response.output_item.added", { type: "response.output_item.added", output_index: 0, item: { id: "item_1", type: "function_call", name: "read" } }),
        sse("response.output_text.delta", { type: "response.output_text.delta", item_id: "item_1", output_index: 0, delta: `${TAG_OPEN}m00155${TAG_CLOSE}` }),
        sse("response.completed", { type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ id: "item_1", type: "function_call" }] } }),
    ];
    await pipePluginResponsesWithStrip(streamOf(events), makeRes(out), makeSession(), undefined, refetch);
    assert.equal(calls, 0, "a tool call is not an empty turn");
    assert.ok(out.join("").includes('"function_call"'), "the agent's own tool surface still passes through");
});

test("plugin responses does not retry a turn the provider failed or cut", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(responsesProseTurn("unwanted")));
    };
    await pipePluginResponsesWithStrip(
        streamOf(responsesProseTurn(`${TAG_OPEN}m00155${TAG_CLOSE}`, "resp_4", "item_4", "failed")),
        makeRes(out),
        makeSession(),
        undefined,
        refetch,
    );
    assert.equal(calls, 0, "a failed turn is a real terminal, not an empty one");
});

// #721: takeover resets sawTerminal, so a retry that is itself cut must still
// warn the client instead of closing bare.
const TRUNC_MARKER = "upstream_stream_truncated";

/** A single chunk carrying content AND the finish reason — the coalescing some
 *  upstreams do, which the gate must count before it can call a turn empty. */
function coalescedChunk(content: string, reason: string): string {
    return `data: ${JSON.stringify({ id: "chatcmpl-1", object: "chat.completion.chunk", created: 1, model: "qwen", choices: [{ index: 0, delta: { content }, finish_reason: reason }] })}\n\n`;
}

test("plugin chat: a coalesced content+finish_reason chunk counts its own text", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(proseTurn("unwanted")));
    };
    await pipePluginChatWithStrip(streamOf([coalescedChunk("the whole answer", "stop"), DONE]), makeRes(out), "openai", makeSession(), undefined, refetch);
    assert.equal(calls, 0, "content delivered in the same chunk as the finish reason is not an empty turn");
    assert.equal(textDeltas(out.join(""), "openai"), "the whole answer");
});

test("plugin chat: a coalesced echo+finish_reason chunk still retries once", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(proseTurn("recovered after the coalesced echo")));
    };
    await pipePluginChatWithStrip(streamOf([coalescedChunk(`${TAG_OPEN}m00155${TAG_CLOSE}`, "stop"), DONE]), makeRes(out), "openai", makeSession(), undefined, refetch);
    const text = out.join("");
    assert.equal(calls, 1, "the gate runs after the chunk is processed, so the emptied echo is still seen");
    assert.equal(textDeltas(text, "openai"), "recovered after the coalesced echo");
    assert.ok(!text.includes("m00155"), "the echoed tag never leaks");
});

test("plugin chat: a retry stream that is cut still raises the truncation signal", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf([]));
    };
    await pipePluginChatWithStrip(streamOf(echoOnlyTurn()), makeRes(out), "openai", makeSession(), undefined, refetch);
    const text = out.join("");
    assert.equal(calls, 1, "the retry was attempted");
    assert.ok(text.includes(TRUNC_MARKER), `a cut retry must still warn the client, got: ${text}`);
    assert.ok(text.includes("data: [DONE]"), "the stream is still terminated for the client");
});

/** The production shape of the unclosed-echo turn: the model opens a render tag,
 *  writes its tool call inside it, and never closes the tag, so the span stays
 *  pending and is released at the terminal. Reconstructed from the client-visible
 *  residue of session 01a0ab88-a02e-7459-b278-56d7dbfe9746 at
 *  2026-09-16T19:43:34.613Z; the wire bytes were not kept anywhere. */
function unclosedEchoTurn(): string[] {
    const pad = " ".repeat(120);
    const residue = ` m00693</cp>${pad}\n${pad}\n <parameter name="i">Checking pocket CLI surface</｜｜DSML｜｜ parameter>`;
    return [chatChunk({ role: "assistant" }), chatChunk({ content: `${TAG_OPEN}${residue}` }), chatStop(), DONE];
}

test("plugin chat retries a turn whose only visible output was an unclosed render tag", async () => {
    const out: string[] = [];
    let calls = 0;
    const refetch = () => {
        calls += 1;
        return Promise.resolve(streamOf(proseTurn("real answer after the nudge")));
    };
    await pipePluginChatWithStrip(streamOf(unclosedEchoTurn()), makeRes(out), "openai", makeSession(), undefined, refetch);
    const text = out.join("");
    // The dropped tag's interior has already reached the client by the time the
    // terminal arrives, so the retry cannot erase it: what the fix guarantees is
    // that the turn carries content the host can act on, which is what the stall
    // was missing.
    assert.equal(calls, 1, "a tag interior is not visible output, so the turn is retried once");
    assert.ok(
        textDeltas(text, "openai").endsWith("real answer after the nudge"),
        "the retry's content reaches the client after the residue",
    );
});

test("plugin chat emits a single protocol error when the retry degenerates too", async () => {
    const out: string[] = [];
    const refetch = () => Promise.resolve(streamOf([chatChunk({ role: "assistant" }), chatStop(), DONE]));
    await pipePluginChatWithStrip(streamOf(unclosedEchoTurn()), makeRes(out), "openai", makeSession(), undefined, refetch);
    const text = out.join("");
    assert.match(text, /"code":"stream_error"/);
    assert.doesNotMatch(text, /\[ACP\] stream error/);
    assert.equal((text.match(/\[DONE\]/g) ?? []).length, 1);
});

test("mochi-fish #7: stop consecutive changing render refs before a successful terminal or another retry", async () => {
    const out: string[] = [];
    let cancelled = false;
    let n = 0;
    let retries = 0;
    const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
            if (n === 80) return controller.close();
            const frame = anthropicEchoOnlyTurn()[2]!.replace("m00155", "m" + (10000 + n++)).replace(TAG_CLOSE, TAG_CLOSE + " ");
            controller.enqueue(new TextEncoder().encode(frame));
        },
        cancel() { cancelled = true; },
    });
    await pipePluginChatWithStrip(stream, makeRes(out), "anthropic", makeSession(), undefined, async () => { retries++; return null; });
    assert.ok(cancelled && n <= 21, '20 stripped occurrences plus at most one prefetched delta');
    assert.equal(retries, 0);
    assert.match(out.join(""), /event: error\n.*"code":"stream_error"/);
    assert.doesNotMatch(out.join(""), /message_stop|\[ACP\] stream error/);
});

test("mochi-fish #7: a short burst, real prose or tool input must not trigger the silent render guard", async () => {
    const tags = Array.from({ length: 20 }, (_, i) => TAG_OPEN + "m" + (10000 + i) + TAG_CLOSE);
    const chunks = tags.map(content => chatChunk({ content }));
    for (const frames of [
        [...chunks.slice(0, 19), chatChunk({ content: "visible" })],
        [chatChunk({ content: "visible" }), ...chunks],
        [chatChunk({ content: tags.join("") + "visible" })],
    ]) {
        const out: string[] = [];
        let retries = 0;
        await pipePluginChatWithStrip(streamOf([...frames, chatStop(), DONE]), makeRes(out), "openai", makeSession(),
            undefined, async () => { retries++; return null; });
        assert.equal(retries, 0, "real prose alongside completed tags cannot be an empty turn");
        assert.match(out.join(""), /visible/);
        assert.doesNotMatch(out.join(""), /stream_error/);
    }
    const args = JSON.stringify({ text: tags.join("") });
    const call = chatChunk({ tool_calls: [{ index: 0, id: "x", type: "function", function: { name: "write", arguments: args } }] });
    const out: string[] = [];
    await pipePluginChatWithStrip(streamOf([call, ...chunks, chatStop("tool_calls"), DONE]), makeRes(out), "openai", makeSession());
    assert.ok(out.join("").includes(call));
    assert.doesNotMatch(out.join(""), /stream_error/);
});

test("mochi-fish #7: second empty Anthropic stop is a single native error, not another assistant message", async () => {
    const out: string[] = [];
    await pipePluginChatWithStrip(streamOf(anthropicEchoOnlyTurn()), makeRes(out), "anthropic", makeSession(),
        undefined, async () => streamOf(anthropicEchoOnlyTurn()));
    const text = out.join("");
    assert.deepEqual(sseEvents(text).filter(e => ["error", "message_stop"].includes(e.event)).map(e => e.event), ["error"]);
    assert.doesNotMatch(text, /\[ACP\] stream error/);

});

/** Parse the emitted SSE text back into {event, data} pairs (test-side only). */
function sseEvents(raw: string): { event: string; data: Record<string, unknown> }[] {
    return raw.split("\n\n")
        .map((block) => {
            const evLine = block.split("\n").find((l) => l.startsWith("event:"));
            const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
            if (!evLine || !dataLine) return null;
            try {
                return { event: evLine.slice("event: ".length).trim(), data: JSON.parse(dataLine.slice("data: ".length).trim()) as Record<string, unknown> };
            } catch {
                return null;
            }
        })
        .filter((e): e is { event: string; data: Record<string, unknown> } => e !== null);
}

// #2689: the #870 in-band error on the ANTHROPIC wire must be a well-formed
// block lifecycle at the client's next free index — strict clients (ZCode)
// validate every content_block_* frame against the Anthropic SSE schema and
// rejected the old bare delta (no numeric index, no owning content_block_start)
// for the whole turn. Pipe-level pin: the emitter gets its state from the real
// pipe counters, not a hand-built argument.
test("plugin chat (anthropic) #870: the in-band error block is well-formed at the next free index", async () => {
    const out: string[] = [];
    const refetch = () => Promise.resolve(streamOf(anthropicEchoOnlyTurn()));
    await pipePluginChatWithStrip(streamOf(anthropicEchoOnlyTurn()), makeRes(out), "anthropic", makeSession(), undefined, refetch,
        undefined, undefined, undefined, undefined, undefined, { streamErrorShape: "completion" });
    const text = out.join("");
    assert.ok(text.includes("[ACP] stream error"), "#870 fired");

    // No re-opening of the message: the retry's own message_start was consumed.
    assert.equal((text.match(/"type":"message_start"/g) ?? []).length, 1, "exactly one message_start");

    const events = sseEvents(text);
    // The exact reported defect: EVERY content_block_delta must carry a numeric
    // index (ZCode's zod validator failed on `index` being undefined).
    for (const e of events.filter((ev) => ev.event === "content_block_delta")) {
        assert.equal(typeof e.data["index"], "number", `delta missing numeric index: ${JSON.stringify(e.data)}`);
    }
    // The error delta specifically must NOT be an orphan: an owning
    // content_block_start precedes it and a content_block_stop follows it, all
    // sharing the same index.
    const errPos = events.findIndex((e) => e.event === "content_block_delta" && JSON.stringify(e.data).includes("[ACP] stream error"));
    assert.notEqual(errPos, -1, "error delta present");
    const idx = events[errPos].data["index"];
    const startsBefore = events.slice(0, errPos).filter((e) => e.event === "content_block_start" && e.data["index"] === idx).length;
    const stopsAfter = events.slice(errPos + 1).filter((e) => e.event === "content_block_stop" && e.data["index"] === idx).length;
    assert.equal(startsBefore, 1, "error delta has an owning content_block_start before it");
    assert.equal(stopsAfter, 1, "error delta is closed by a content_block_stop after it");
    // Next-free-index: the error block's index equals the number of distinct
    // block indices already forwarded to the client BEFORE the error block's
    // own start (no reuse / collision).
    let ownStartPos = -1;
    for (let i = errPos - 1; i >= 0 && ownStartPos === -1; i--) {
        if (events[i].event === "content_block_start" && events[i].data["index"] === idx) ownStartPos = i;
    }
    assert.notEqual(ownStartPos, -1, "owning start located");
    const priorIndices = new Set(events.slice(0, ownStartPos).filter((e) => e.event === "content_block_start").map((e) => e.data["index"]));
    assert.equal(idx, priorIndices.size, `error block opened at the next free index (got ${idx}, expected ${priorIndices.size})`);
});

// Real Anthropic framing: every usage field on both frames, a zero where the
// segment is unused. The first attempt writes the prefix to the cache and the
// retry reads it back, so the two reports describe the same context.
function anthropicThinkingOnlyTurn(usage: Record<string, number>): string[] {
    return [
        sse("message_start", { type: "message_start", message: { id: "msg_1", role: "assistant", usage: { ...usage, output_tokens: 1 } } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "a thought" } }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 5 } }),
        sse("message_stop", { type: "message_stop" }),
    ];
}

function anthropicTurnWithUsage(text: string, usage: Record<string, number>): string[] {
    return [
        sse("message_start", { type: "message_start", message: { id: "msg_2", role: "assistant", usage: { ...usage, output_tokens: 1 } } }),
        sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
        sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { ...usage, output_tokens: 9 } }),
        sse("message_stop", { type: "message_stop" }),
    ];
}

test("plugin chat (anthropic): the retry's cache read is not added to the first attempt's cache write", async () => {
    const first = { input_tokens: 2, cache_creation_input_tokens: 490_000, cache_read_input_tokens: 0 };
    const second = { input_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 490_000 };
    const session = createSession("retry-usage-cache");
    await pipePluginChatWithStrip(streamOf(anthropicThinkingOnlyTurn(first)), makeRes([]), "anthropic", session, undefined,
        async () => streamOf(anthropicTurnWithUsage("received", second)));
    assert.equal(session.stats.lastInputTokens, 490_040, "the context is the retry's own prompt, not both prompts");
    assert.equal(session.stats.inputTokens, 490_002 + 490_040, "both requests were billed");
    assert.equal(session.stats.outputTokens, 5 + 9, "both outputs were billed");
});

test("plugin chat (anthropic): the retry's input usage counts when only its message_start carries it", async () => {
    const session = createSession("retry-usage-start-only");
    const retry = anthropicTurnWithUsage("received", { input_tokens: 40, cache_creation_input_tokens: 0, cache_read_input_tokens: 1000 });
    retry[4] = sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 9 } });
    await pipePluginChatWithStrip(streamOf(anthropicThinkingOnlyTurn({ input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0 })),
        makeRes([]), "anthropic", session, undefined, async () => streamOf(retry));
    assert.equal(session.stats.lastInputTokens, 1040);
});

test("plugin chat (anthropic): a retry that cannot be issued books the first attempt once", async () => {
    const session = createSession("retry-usage-refused");
    await pipePluginChatWithStrip(streamOf(anthropicThinkingOnlyTurn({ input_tokens: 2, cache_creation_input_tokens: 1000, cache_read_input_tokens: 0 })),
        makeRes([]), "anthropic", session, undefined, async () => null);
    assert.equal(session.stats.lastInputTokens, 1002);
    assert.equal(session.stats.inputTokens, 1002);
    assert.equal(session.stats.outputTokens, 5);
});

// Seen live after a switch to gemini and to claude: the model wrapped its whole
// reply in a render tag. The tag is stripped and the reply reaches the client,
// so the turn is answered.
const TAG_TIMELESS = "\x3cacp tokens=\"3\" type=\"text\"\x3e";
for (const [shape, pieces] of [
    ["closed, one frame", [`${TAG_TIMELESS}received${TAG_CLOSE}`]],
    ["closed, split frames", [TAG_TIMELESS, "received", TAG_CLOSE]],
    ["never closed, longer than the swallow budget", [`${TAG_TIMELESS}received. ${"All is well here. ".repeat(8)}`]],
] as const) {
    test(`a reply wrapped in a render tag is an answer on every wire (${shape})`, async () => {
        const anthropic = [
            sse("message_start", { type: "message_start", message: { id: "msg_1", role: "assistant", usage: { input_tokens: 40 } } }),
            sse("content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
            ...pieces.map((text) => sse("content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } })),
            sse("content_block_stop", { type: "content_block_stop", index: 0 }),
            sse("message_delta", { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 3 } }),
            sse("message_stop", { type: "message_stop" }),
        ];
        const openai = [chatChunk({ role: "assistant" }), ...pieces.map((content) => chatChunk({ content })), chatStop(), DONE];
        const google = pieces.map((text, i) => `data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text }] }, ...(i === pieces.length - 1 ? { finishReason: "STOP" } : {}) }] })}\n\n`);
        for (const [wire, events] of [["anthropic", anthropic], ["openai", openai], ["google", google]] as const) {
            const out: string[] = [];
            let calls = 0;
            await pipePluginChatWithStrip(streamOf(events), makeRes(out), wire, makeSession(), undefined, async () => { calls += 1; return null; });
            assert.ok(out.join("").includes("received"), `${wire}: the reply reaches the client`);
            assert.equal(calls, 0, `${wire}: a delivered reply is not asked for again`);
        }
    });
}
