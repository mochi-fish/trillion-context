// Settings page: compress.messageTimestamps is a three-way control (off /
// inbound, the default / all), not a checkbox.
//
// A checkbox cannot tell the default ("inbound", stored as unset) from "all":
// a default user saw it checked, and a user on "all" who unchecked and
// re-checked it was moved back to the default. The control stores the boolean
// forms with the same meaning as the strings (C's semantics: unset = "inbound",
// true = "all", false = off), so builds that only take booleans still accept
// the file. A save that never touches the control keeps the stored value as
// written — the client only edits the draft on a change event, and the server's
// whole-file save writes the text it is given.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { handleConfigGet, handleConfigPut } from "../src/web/api.js";
import { resolveMessageTimestampMode } from "../src/config.ts";
import { WEB_CLIENT, applyMessageTimestampChoice, messageTimestampChoice, setMessageTimestampChoice } from "../src/web/client.ts";
import { MESSAGES } from "../src/web/i18n.ts";
import { rmrf } from "./tmp-rm.ts";

function withConfig(t: test.TestContext, text: string | null): string {
    const dir = mkdtempSync(path.join(tmpdir(), "trillion-web-msgts-"));
    const p = path.join(dir, "billion-context.json");
    if (text !== null) writeFileSync(p, text, "utf8");
    const prev = process.env.TRILLION_CONFIG_FILE;
    process.env.TRILLION_CONFIG_FILE = p;
    t.after(() => {
        if (prev === undefined) delete process.env.TRILLION_CONFIG_FILE;
        else process.env.TRILLION_CONFIG_FILE = prev;
        rmrf(dir);
    });
    return p;
}

async function putFile(file: string): Promise<number> {
    const req = new Readable({ read() {} });
    req.push(Buffer.from(JSON.stringify({ file })));
    req.push(null);
    let status = 0;
    const res = {
        writeHead(s: number) { status = s; return this; },
        end() { /* body not needed */ },
    };
    await handleConfigPut(req as unknown as IncomingMessage, res as unknown as ServerResponse, undefined, 8787);
    return status;
}

async function getRun(): Promise<unknown> {
    let text = "";
    const res = {
        writeHead() { return this; },
        end(b?: string | Buffer) { text = typeof b === "string" ? b : String(b ?? ""); },
    };
    await handleConfigGet(res as unknown as ServerResponse);
    return (JSON.parse(text) as { messageTimestamps?: unknown }).messageTimestamps;
}

function withEnv(t: test.TestContext, value: string | undefined): void {
    const prev = process.env.TRILLION_MESSAGE_TIMESTAMPS;
    if (value === undefined) delete process.env.TRILLION_MESSAGE_TIMESTAMPS;
    else process.env.TRILLION_MESSAGE_TIMESTAMPS = value;
    t.after(() => {
        if (prev === undefined) delete process.env.TRILLION_MESSAGE_TIMESTAMPS;
        else process.env.TRILLION_MESSAGE_TIMESTAMPS = prev;
    });
}

/** The client's save flow: draft = parsed file; the control's change handler
 *  (if the user picked something) edits it; Save PUTs the serialized draft. */
function draftAfter(stored: Record<string, unknown>, pick?: string): Record<string, unknown> {
    const draft = structuredClone(stored);
    if (pick !== undefined) setMessageTimestampChoice(draft, pick);
    return draft;
}

test("the control shows the effective choice for every stored form", () => {
    assert.equal(messageTimestampChoice(undefined), "inbound", "unset is the default");
    assert.equal(messageTimestampChoice("inbound"), "inbound");
    assert.equal(messageTimestampChoice(false), "off");
    assert.equal(messageTimestampChoice(true), "all", "true means all (C)");
    assert.equal(messageTimestampChoice("all"), "all");
    for (const bad of ["yes", 1, null, {}]) assert.equal(messageTimestampChoice(bad), "", `unknown ${JSON.stringify(bad)} shows as itself`);
    // Same reading as the runtime resolver for every stored form.
    for (const v of [undefined, "inbound", false, true, "all"] as const) {
        const mode = resolveMessageTimestampMode(v === undefined ? {} : { messageTimestamps: v }, {});
        assert.equal(messageTimestampChoice(v), mode, `stored ${JSON.stringify(v)}`);
    }
});

test("save with the control untouched keeps unset (and every other stored form) as written", async (t) => {
    for (const stored of [{ promptPack: "lean" }, { messageTimestamps: false }, { messageTimestamps: true }, { messageTimestamps: "inbound" }, { messageTimestamps: "all" }] as Record<string, unknown>[]) {
        const p = withConfig(t, JSON.stringify({ compress: stored }, null, 2));
        const draft = draftAfter({ compress: stored });
        assert.equal(await putFile(JSON.stringify(draft, null, 2)), 200);
        const saved = JSON.parse(readFileSync(p, "utf8")) as { compress: Record<string, unknown> };
        assert.deepEqual(saved.compress, stored, `stored ${JSON.stringify(stored)}`);
        if (!("messageTimestamps" in stored)) assert.equal("messageTimestamps" in saved.compress, false, "unset stays unset, never an explicit \"inbound\"");
    }
});

test("choosing each value writes off = false, inbound = unset, all = true", async (t) => {
    const cases: Array<[string, unknown]> = [["off", false], ["inbound", undefined], ["all", true]];
    for (const start of [undefined, false, true, "inbound", "all"]) {
        for (const [pick, want] of cases) {
            const stored: Record<string, unknown> = { promptPack: "lean" };
            if (start !== undefined) stored.messageTimestamps = start;
            const p = withConfig(t, JSON.stringify({ compress: stored }));
            const draft = draftAfter({ compress: stored }, pick);
            assert.equal(await putFile(JSON.stringify(draft)), 200);
            const saved = (JSON.parse(readFileSync(p, "utf8")) as { compress: Record<string, unknown> }).compress;
            const same = messageTimestampChoice(start) === pick;
            // Picking what the file already means leaves it as written (a hand-written string stays a string).
            const expected = same ? start : want;
            assert.equal(saved.messageTimestamps, expected, `from ${JSON.stringify(start)} pick ${pick}`);
            if (expected === undefined) assert.equal("messageTimestamps" in saved, false, `from ${JSON.stringify(start)} pick ${pick}: key absent`);
            assert.equal(saved.promptPack, "lean", "other compress keys survive");
            assert.equal(messageTimestampChoice(saved.messageTimestamps), pick, "the saved file reads back as the picked choice");
        }
    }
});

test("no phantom compress block: inbound on a file whose only compress key was the toggle removes the block", () => {
    const d1 = draftAfter({ compress: { messageTimestamps: false } }, "inbound");
    assert.equal("compress" in d1, false);
    const d2 = draftAfter({ upstreamProxy: null }, "inbound");
    assert.deepEqual(d2, { upstreamProxy: null }, "no compress block appears for the default");
    const d3 = draftAfter({}, "all");
    assert.deepEqual(d3, { compress: { messageTimestamps: true } });
    const d4 = draftAfter({ compress: {} }, "inbound");
    assert.deepEqual(d4, { compress: {} }, "a no-op pick changes nothing, not even an empty block");
});

test("unknown choices change nothing", () => {
    const c: Record<string, unknown> = { messageTimestamps: "all" };
    assert.equal(applyMessageTimestampChoice(c, ""), false);
    assert.equal(applyMessageTimestampChoice(c, "true"), false);
    assert.deepEqual(c, { messageTimestamps: "all" });
});

test("GET /config reports the effective mode and whether the env var set it", async (t) => {
    withEnv(t, undefined);
    withConfig(t, null);
    assert.deepEqual(await getRun(), { mode: "inbound", env: false }, "no file: the default");
    for (const [stored, mode] of [[false, "off"], [true, "all"], ["inbound", "inbound"], ["all", "all"]] as const) {
        withConfig(t, JSON.stringify({ compress: { messageTimestamps: stored } }));
        assert.deepEqual(await getRun(), { mode, env: false }, `file ${JSON.stringify(stored)}`);
    }
    withConfig(t, JSON.stringify({ compress: { messageTimestamps: true } }));
    withEnv(t, "inbound");
    assert.deepEqual(await getRun(), { mode: "inbound", env: true }, "the env var wins over the file");
    withEnv(t, "0");
    assert.deepEqual(await getRun(), { mode: "off", env: true });
    withEnv(t, "");
    assert.deepEqual(await getRun(), { mode: "all", env: false }, "an empty env var is unset");
});

test("the server still refuses values this version does not accept", async (t) => {
    withConfig(t, null);
    assert.equal(await putFile(JSON.stringify({ compress: { messageTimestamps: "yes" } })), 400);
    assert.equal(await putFile(JSON.stringify({ compress: { messageTimestamps: "inbound" } })), 200);
});

test("client wiring: a select with the three choices, no checkbox, helpers inlined, script compiles", () => {
    assert.ok(WEB_CLIENT.includes('const TS_CHOICES = ["off", "inbound", "all"];'));
    assert.ok(WEB_CLIENT.includes('tsSel.id = "quick-message-ts";'));
    assert.ok(WEB_CLIENT.includes("commit((d) => setMessageTimestampChoice(d, tsSel.value))"), "only the change handler edits the draft");
    assert.ok(WEB_CLIENT.includes("tsRun.env === true"), "the note says when the env var overrides the file");
    assert.ok(!WEB_CLIENT.includes('row("quick-message-ts"'), "the checkbox row is gone");
    assert.ok(!WEB_CLIENT.includes("tsRow"), "no leftover checkbox wiring");
    assert.ok(WEB_CLIENT.includes("const setMessageTimestampChoice = function setMessageTimestampChoice(") || WEB_CLIENT.includes("const setMessageTimestampChoice = function"), "helper inlined via toString()");
    assert.doesNotThrow(() => new Function(WEB_CLIENT));
});

test("i18n: both locales label the three choices and mark inbound as the default", () => {
    for (const loc of ["en", "zh-CN"] as const) {
        const m = MESSAGES[loc] as Record<string, string>;
        for (const k of ["cfg.q_message_ts", "cfg.q_message_ts_off", "cfg.q_message_ts_inbound", "cfg.q_message_ts_all", "cfg.q_message_ts_now", "cfg.q_message_ts_src_unset", "cfg.q_message_ts_src_file", "cfg.q_message_ts_custom", "cfg.q_message_ts_env"]) {
            assert.equal(typeof m[k], "string", `${loc} ${k}`);
        }
        assert.match(m["cfg.q_message_ts_inbound"]!, loc === "en" ? /\(default\)/ : /（默认）/);
        assert.ok(m["cfg.q_message_ts_now"]!.includes("{v}") && m["cfg.q_message_ts_now"]!.includes("{src}"));
        assert.ok(m["cfg.q_message_ts_env"]!.includes("{mode}"));
    }
});
