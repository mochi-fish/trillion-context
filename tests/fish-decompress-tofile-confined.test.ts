// #6333: decompress's toFile used to write wherever the proxy
// process could write — an absolute path to any existing file (silently
// replaced), missing parent directories (created), a relative path climbing out
// of the cwd, a file:// URI. The write is done by this process, not by the
// host's write tool, so no host-side file policy sees it. These cases follow
// those shapes, plus a link inside the export directory that leads out and the
// device / UNC / NT spellings; every one must be refused before anything is
// created or replaced. The export directory is <stateDir>/decompress.
//
// Every case runs with the cwd inside a scratch dir and points only at scratch
// paths, so running this file against the code before the fix (where each
// refusal below writes instead) stays inside the scratch dirs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createCore, defaultConfig, type Config, type CoreMessage } from "acp-kernel";
import { getSession } from "../src/session.ts";
import { applyRanges } from "../src/stream.ts";
import { parseCompressInput } from "../src/compress-tool.ts";
import { resolveDecompress } from "../src/decompress-shared.ts";
import { stateDir } from "../src/paths.ts";
import { rmrf } from "./tmp-rm.ts";

process.env.TRILLION_PERSIST = "0";

const ROOT = path.join(stateDir(), "decompress");
const OUTSIDE = fs.mkdtempSync(path.join(os.tmpdir(), "trillion-tofile-outside-"));
const CWD = path.join(OUTSIDE, "project", "sub");
fs.mkdirSync(CWD, { recursive: true });
const prevCwd = process.cwd();
process.chdir(CWD);
after(() => {
    process.chdir(prevCwd);
    rmrf(OUTSIDE);
    rmrf(ROOT);
});

const pad = (n: number): string => String(n).padStart(5, "0");
const uniq = (): string => `${process.pid}-${Math.random().toString(36).slice(2, 8)}`;

function foldBlock(tag: string) {
    const core = createCore();
    const config = defaultConfig(200_000) as Config;
    const session = getSession(`tfc-${tag}-${Math.random().toString(36).slice(2)}`);
    const msgs: CoreMessage[] = [];
    for (let i = 0; i < 12; i++) {
        msgs.push({
            id: `h_${tag}_${i}`,
            role: i % 2 === 0 ? "user" : "assistant",
            contentType: "text",
            text: `\x3cacp tokens="2K" type="text"\x3em${pad(i + 1)}\x3c/acp\x3e\nHistorical detail ${i}. ${"x".repeat(2000)}`,
        });
    }
    const turn = core.processTurn({ messages: msgs, state: session.state, config, tokenCount: 9999, renderTags: "text-only" });
    session.state = turn.state;
    const ctx = { core, config, messages: turn.messages, session, log: () => {} };
    applyRanges(parseCompressInput({ content: [{ startId: "m00001", endId: "m00004", summary: `Folded span ${tag}: initial setup, baseline notes, and configuration details for the first four messages of the pipeline.` }] }), ctx);
    const blockId = [...session.state.blocks].slice(-1)[0]!.blockId;
    return { ctx, blockId };
}

/** Every file under a dir, relative paths, sorted. */
function listing(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            out.push(path.relative(dir, p));
            if (e.isDirectory() && !e.isSymbolicLink()) walk(p);
        }
    };
    if (fs.existsSync(dir)) walk(dir);
    return out.sort();
}

function assertRefused(out: { outcome?: string; text: string }, re: RegExp): void {
    assert.equal(out.outcome, "failure", `expected a refusal, got: ${out.text.slice(0, 200)}`);
    assert.ok(out.text.startsWith("[decompress FAILED:"), `receipt: ${out.text.slice(0, 200)}`);
    assert.match(out.text, re);
    assert.doesNotMatch(out.text, /written to:/);
    assert.doesNotMatch(out.text, /Historical detail 0\./, "a refusal carries no folded content");
}

test("#6333: an absolute path to an existing file outside the export directory is refused; the file is untouched", () => {
    const { ctx, blockId } = foldBlock("abs");
    const existing = path.join(OUTSIDE, "elsewhere", "settings.json");
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, '{ "keep": "this must survive" }\n');
    const out = resolveDecompress({ blockId, toFile: existing }, ctx);
    assertRefused(out, /outside the export directory/);
    assert.equal(fs.readFileSync(existing, "utf8"), '{ "keep": "this must survive" }\n', "the existing file was not replaced");
});

test("#6333: an absolute path whose parents do not exist is refused; nothing is created", () => {
    const { ctx, blockId } = foldBlock("mkd");
    const before = listing(OUTSIDE);
    const out = resolveDecompress({ blockId, toFile: path.join(OUTSIDE, "not", "there", "yet", "run.sh"), full: true }, ctx);
    assertRefused(out, /outside the export directory/);
    assert.deepEqual(listing(OUTSIDE), before, "no directory or file appeared outside");
});

test("#6333: a relative path climbing out with ../ is refused, from the export directory and from the cwd alike", () => {
    const { ctx, blockId } = foldBlock("rel");
    const before = listing(OUTSIDE);
    const name = `escape-${uniq()}.txt`;
    const out = resolveDecompress({ blockId, toFile: `../../${name}` }, ctx);
    assertRefused(out, /outside the export directory/);
    assert.equal(fs.existsSync(path.resolve(ROOT, "..", "..", name)), false, "nothing above the export directory");
    assert.equal(fs.existsSync(path.join(OUTSIDE, name)), false, "nothing above the cwd");
    assert.deepEqual(listing(OUTSIDE), before);
});

test("#6333: a file:// URI outside the export directory is refused", () => {
    const { ctx, blockId } = foldBlock("uri");
    const target = path.join(OUTSIDE, `via-uri-${uniq()}.txt`);
    const out = resolveDecompress({ blockId, toFile: pathToFileURL(target).href }, ctx);
    assertRefused(out, /outside the export directory/);
    assert.equal(fs.existsSync(target), false);
});

test("#6333: a link inside the export directory that leads out is refused; nothing is written through it", () => {
    const { ctx, blockId } = foldBlock("lnk");
    fs.mkdirSync(ROOT, { recursive: true });
    const away = path.join(OUTSIDE, `linked-${uniq()}`);
    fs.mkdirSync(away);
    const linkName = `link-${uniq()}`;
    // a junction on Windows (no privilege needed), a directory symlink elsewhere
    fs.symlinkSync(away, path.join(ROOT, linkName), "junction");
    const out1 = resolveDecompress({ blockId, toFile: `${linkName}/x.txt` }, ctx);
    assertRefused(out1, /leads out of the export directory/);
    const out2 = resolveDecompress({ blockId, toFile: `${linkName}/deeper/x.txt` }, ctx);
    assertRefused(out2, /leads out of the export directory/);
    assert.deepEqual(fs.readdirSync(away), [], "nothing was created behind the link");
    const link = path.join(ROOT, linkName);
    try { fs.rmdirSync(link); } catch { fs.unlinkSync(link); }
    assert.equal(fs.existsSync(away), true, "removing the link left its target alone");
});

test("#6333: device, UNC and NT-object spellings are refused, not normalized", () => {
    const { ctx, blockId } = foldBlock("dev");
    const before = listing(OUTSIDE);
    const inScratch = path.join(OUTSIDE, `dev-${uniq()}.txt`);
    const forms = [
        `\\\\?\\${inScratch}`,
        `\\\\.\\${inScratch}`,
        `//?/${inScratch}`,
        `\\??\\${inScratch}`,
    ];
    for (const toFile of forms) {
        const out = resolveDecompress({ blockId, toFile }, ctx);
        assertRefused(out, /UNC, device or NT object path/);
    }
    assert.deepEqual(listing(OUTSIDE), before);
});

test("#6333: Windows stream, trailing-dot and reserved-device names are refused", { skip: process.platform !== "win32" ? "Windows path forms" : false }, () => {
    const { ctx, blockId } = foldBlock("win");
    const before = listing(OUTSIDE);
    const cases: Array<[string, RegExp]> = [
        [`ads-${uniq()}.txt:hidden`, /':' after the drive letter/],
        [`dot-${uniq()}.txt.`, /ending in a dot or a space/],
        [`sp-${uniq()} /x.txt`, /ending in a dot or a space/],
        [`nul.txt`, /reserved device/],
        [`sub/nul`, /reserved device/],
    ];
    for (const [toFile, re] of cases) {
        const out = resolveDecompress({ blockId, toFile }, ctx);
        assertRefused(out, re);
    }
    assert.deepEqual(listing(OUTSIDE), before);
});

test("#6333: a bare name, a nested relative path and an absolute path inside the export directory all land there", () => {
    const { ctx, blockId } = foldBlock("ok");
    const bare = `b5-${uniq()}.txt`;
    const r1 = resolveDecompress({ blockId, toFile: bare }, ctx);
    assert.equal(r1.outcome, "success", r1.text.slice(0, 200));
    assert.ok(fs.existsSync(path.join(ROOT, bare)), "bare name created in the export directory");
    assert.equal(fs.existsSync(path.join(CWD, bare)), false, "not in the proxy cwd");
    assert.ok(r1.text.includes(path.join(ROOT, bare)), "the receipt gives the full path");
    assert.match(fs.readFileSync(path.join(ROOT, bare), "utf8"), /Historical detail 0\./);

    const nested = path.join(`sub-${uniq()}`, "deep", "x.txt");
    const r2 = resolveDecompress({ blockId, toFile: nested }, ctx);
    assert.equal(r2.outcome, "success", r2.text.slice(0, 200));
    assert.ok(fs.existsSync(path.join(ROOT, nested)), "parents inside the export directory are created");

    const abs = path.join(ROOT, `abs-${uniq()}.txt`);
    const r3 = resolveDecompress({ blockId, toFile: abs }, ctx);
    assert.equal(r3.outcome, "success", r3.text.slice(0, 200));
    assert.ok(fs.existsSync(abs), "an absolute path inside the export directory is accepted");
});

test("#6333: an existing file in the export directory is never overwritten; a numbered sibling is written", () => {
    const { ctx, blockId } = foldBlock("keep");
    fs.mkdirSync(ROOT, { recursive: true });
    const stem = `keep-${uniq()}`;
    const first = path.join(ROOT, `${stem}.txt`);
    fs.writeFileSync(first, "keep me\n");
    const out = resolveDecompress({ blockId, toFile: `${stem}.txt` }, ctx);
    assert.equal(out.outcome, "success", out.text.slice(0, 200));
    assert.equal(fs.readFileSync(first, "utf8"), "keep me\n", "the existing file is untouched");
    const second = path.join(ROOT, `${stem}-1.txt`);
    assert.ok(fs.existsSync(second), "the export went to the numbered sibling");
    assert.ok(out.text.includes(`written to: ${second}`), "the receipt names the file actually written");
    assert.match(out.text, /already existed and was left as it was/);
    const again = resolveDecompress({ blockId, toFile: `${stem}.txt` }, ctx);
    assert.ok(again.text.includes(`written to: ${path.join(ROOT, `${stem}-2.txt`)}`), "the next one takes the next number");
});
