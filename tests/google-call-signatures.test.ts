// A history written by another model has no Gemini thoughtSignature on its
// tool calls; Gemini 3+ answers 400 to it (src/google-call-signatures.ts).
import assert from "node:assert/strict";
import test from "node:test";
import type { GoogleContent } from "acp-kernel/wire";
import { FOREIGN_CALL_SIGNATURE, checksCallSignatures, signForeignCalls } from "../src/google-call-signatures.ts";
import { createGoogleAdapter } from "../src/loop/adapter-google.ts";
import { googleToCore } from "acp-kernel/wire";

const call = (id: string, thoughtSignature?: string) => ({ functionCall: { id, name: "run", args: {} }, ...(thoughtSignature ? { thoughtSignature } : {}) });
const answer = (...ids: string[]) => ({ role: "user", parts: ids.map((id) => ({ functionResponse: { id, name: "run", response: { output: "ok" } } })) });
const history = (): GoogleContent[] => [
    { role: "user", parts: [{ text: "hi" }] },
    { role: "model", parts: [{ text: "thinking of another model" }, call("a"), call("b")] },
    answer("a", "b"),
    { role: "model", parts: [call("c", "c2lnbmVk"), call("d")] },
    answer("c", "d"),
    { role: "model", parts: [{ text: "done" }] },
] as GoogleContent[];

test("the first call of a step without a signature gets the placeholder, everything else is left alone", () => {
    const input = history();
    const out = signForeignCalls(input, "gemini-4-argon");
    assert.deepEqual(out[1]!.parts, [{ text: "thinking of another model" }, call("a", FOREIGN_CALL_SIGNATURE), call("b")]);
    for (const i of [0, 2, 3, 4, 5]) assert.equal(out[i], input[i]);
    assert.deepEqual(input, history(), "the inbound history is not touched");
    assert.deepEqual(signForeignCalls(out, "gemini-4-argon"), out, "same bytes on every request");
});

test("only Gemini 3 and later get placeholders", () => {
    for (const m of ["gemini-3-pro-preview", "gemini-4-argon", "models/gemini-3.1-flash", "gemini-10-pro", "gemini-flash-latest"]) assert.equal(checksCallSignatures(m), true, m);
    for (const m of ["gemini-2.5-pro", "gemini-1.5-flash", "claude-sonnet-4-5", "gemma-3-27b-it", undefined]) assert.equal(checksCallSignatures(m), false, String(m));
    const input = history();
    assert.equal(signForeignCalls(input, "gemini-2.5-pro"), input);
});

test("follow-up rounds of the compress loop are signed too", () => {
    const body = { contents: history() };
    const request = createGoogleAdapter(body, undefined, undefined, "gemini-4-argon").buildRequest(googleToCore(body as never).msgs, "", body);
    const steps = (request.contents as GoogleContent[]).filter((c) => c.role === "model" && c.parts.some((p) => p.functionCall));
    assert.deepEqual(steps.map((c) => c.parts.find((p) => p.functionCall)!.thoughtSignature), [FOREIGN_CALL_SIGNATURE, "c2lnbmVk"]);
});
