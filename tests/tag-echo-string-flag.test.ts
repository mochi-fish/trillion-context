// String-flag residue (1.1.11 field report, DeepSeek in dsh plugin mode).
//
// The model echoed a render tag in the shape of its own tool-call argument,
// string="false" on the open and a bare literal as the body. The tags were
// stripped, the literal was released as prose, and a live stream read "true"
// aloud. Every rule is asserted both ways, whole-text and at every split point.
import test from "node:test";
import assert from "node:assert/strict";
import { createTagEchoFilter, stripAcpTags } from "../src/loop/tag-echo-filter.ts";

const FLAGGED = "\x3cacp tokens=\"48\" type=\"text\" string=\"false\"\x3e";
const PLAIN = "\x3cacp tokens=\"48\" type=\"text\"\x3e";
const CLOSE = "\x3c/acp\x3e";
const REPLY = "\n\n这是后面真正的回复，" + "再多说几句。".repeat(20);

function stream(chunks: string[]): string {
    const f = createTagEchoFilter();
    return chunks.map((c) => f.push(c)).join("") + f.flush();
}

function check(input: string, expected: string): void {
    assert.equal(stripAcpTags(input), expected, "whole text");
    assert.equal(stream([...input]), expected, "one character at a time");
    for (let i = 0; i <= input.length; i++) {
        assert.equal(stream([input.slice(0, i), input.slice(i)]), expected, `split at ${i}`);
    }
}

test("a bare literal inside a string-flagged pair dies with the pair", () => {
    for (const body of ["true", "false", "null", "\ntrue\n"]) check(FLAGGED + body + CLOSE + REPLY, REPLY);
    check("前面的话。" + FLAGGED + "true" + CLOSE + REPLY, "前面的话。" + REPLY);
    check("\x3cacp string=\"false\" tokens=\"48\"\x3etrue" + CLOSE + REPLY, REPLY);
});

test("a ref inside a string-flagged pair dies as before", () => {
    check(FLAGGED + "m00172" + CLOSE + REPLY, REPLY);
});

test("prose inside a string-flagged pair stays, literals in it included", () => {
    check(FLAGGED + "答案是 true" + CLOSE + REPLY, "答案是 true" + REPLY);
    check(FLAGGED + "trueish" + CLOSE + REPLY, "trueish" + REPLY);
});

test("a literal without the string flag stays", () => {
    check(PLAIN + "true" + CLOSE + REPLY, "true" + REPLY);
    check("\x3cacp\x3etrue" + CLOSE + REPLY, "true" + REPLY);
    check("true" + REPLY, "true" + REPLY);
    check("\x3cb string=\"false\"\x3etrue\x3c/b\x3e" + REPLY, "\x3cb string=\"false\"\x3etrue\x3c/b\x3e" + REPLY);
});
