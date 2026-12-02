// scripts/upstream-port/port-patch.mjs: an upstream (billion-context) patch is rewritten into
// trillion-context's names before it is applied. Pinned here: the name tables map what the
// rename renamed and leave alone what it kept (headers, routes, the bili MCP server, Bilibili's
// tools, upstream coordination keys); paths follow file renames; a bare `bili` in code is
// flagged (exit 3); the line memory replays a line the rename changed only by its names.
import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "upstream-port", "port-patch.mjs");
const MAP = path.join(ROOT, "scripts", "upstream-port", "rename-map.json");

function port(patch: string, extra: string[] = []): { out: string; err: string; code: number | null } {
    const r = spawnSync(process.execPath, [SCRIPT, "-", ...extra], { input: patch, encoding: "utf8" });
    return { out: r.stdout, err: r.stderr, code: r.status };
}

const hunk = (file: string, lines: string[]): string =>
    [`diff --git a/${file} b/${file}`, "index 1111111..2222222 100644", `--- a/${file}`, `+++ b/${file}`, `@@ -1,${lines.length} +1,${lines.length} @@`, ...lines, ""].join("\n");

test("the map loads and every renamed identifier is distinct from the names kept", () => {
    const map = JSON.parse(readFileSync(MAP, "utf8")) as { identifiers: Record<string, string>; keep: string[]; files: Record<string, string> };
    assert.equal(map.identifiers.BiliMessage, "TrillionMessage");
    assert.equal(map.files["kernel/src/wire/bili-message.ts"], "kernel/src/wire/trillion-message.ts");
    for (const k of map.keep) assert.equal(k in map.identifiers, false, `${k} is both kept and renamed`);
});

test("renamed names map; kept names stay as written", () => {
    const patch = hunk("src/example.ts", [
        ' import type { BiliMessage } from "../kernel/src/wire/bili-message.js";',
        "-const a = process.env.BILI_PREFLIGHT_HOLD_MS ?? process.env.BILLION_CONTEXT_PROXY;",
        '+const a = isBiliMessageId(id) ? "x-bili-plugin" : "/__bili/health";',
        ' const b = ["mcp__bili__compress", "bili_humanism_read", Symbol.for("billion-context.fetchOwner")];',
        ' localStorage.getItem("bili-language");',
        ' const k = "biliConflictDismiss", log = `bili-proxy-${port}.log`;',
        ' if (key.startsWith("BILI") || key.startsWith("BILLION_CONTEXT")) delete env[key];',
        ' const sandbox = mkdtempSync(path.join(tmpdir(), "bili-test-dirs-"));',
    ]);
    const r = port(patch, ["--no-lines"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /key\.startsWith\("BILI"\) \|\| key\.startsWith\("BILLION_CONTEXT"\)/, "env-name prefixes in a scrub filter stay");
    assert.match(r.out, /path\.join\(tmpdir\(\), "trillion-test-dirs-"\)/, "the suite sandbox stem maps");
    assert.match(r.out, /import type \{ TrillionMessage \} from "\.\.\/kernel\/src\/wire\/trillion-message\.js";/);
    assert.match(r.out, /process\.env\.TRILLION_PREFLIGHT_HOLD_MS \?\? process\.env\.TRILLION_CONTEXT_PROXY/);
    assert.match(r.out, /isTrillionMessageId\(id\) \? "x-bili-plugin" : "\/__bili\/health"/, "headers and routes stay");
    assert.match(r.out, /"mcp__bili__compress", "bili_humanism_read", Symbol\.for\("billion-context\.fetchOwner"\)/);
    assert.match(r.out, /localStorage\.getItem\("bili-language"\)/, "stored browser keys stay");
    assert.match(r.out, /const k = "biliConflictDismiss", log = `bili-proxy-\$\{port\}\.log`;/, "stored key and port log name stay");
});

test("file paths follow the file renames", () => {
    const r = port(hunk("kernel/src/wire/bili-message.ts", [" export type X = 1;"]), ["--no-lines"]);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^diff --git a\/kernel\/src\/wire\/trillion-message\.ts b\/kernel\/src\/wire\/trillion-message\.ts$/m);
    assert.match(r.out, /^\+\+\+ b\/kernel\/src\/wire\/trillion-message\.ts$/m);
});

test("a bare bili in code is flagged (exit 3); in a comment, a string or a property position it is not", () => {
    const quiet = port(hunk("src/q.ts", [" // bili keeps the summary", ' const s = "the bili MCP server";', " const t = cfg.bili;"]), ["--no-lines"]);
    assert.equal(quiet.code, 0, quiet.err);
    const loud = port(hunk("src/l.ts", [" const n = bili.length;"]), ["--no-lines"]);
    assert.equal(loud.code, 3);
    assert.match(loud.err, /src\/l\.ts:\d+: bili/);
});

test("line memory: a line the rename changed only by its names becomes our line verbatim", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "trillion-port-"));
    try {
        const g = (...a: string[]) => execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...a], { encoding: "utf8" });
        g("init", "-q");
        writeFileSync(path.join(dir, "m.ts"), 'throw new Error(`bili tool ${name} requires an owning agent session`);\n');
        g("add", "m.ts");
        g("commit", "-q", "-m", "before");
        const from = g("rev-parse", "HEAD").trim();
        writeFileSync(path.join(dir, "m.ts"), 'throw new Error(`trillion tool ${name} requires an owning agent session`);\n');
        g("commit", "-q", "-am", "rename");
        const to = g("rev-parse", "HEAD").trim();
        const map = JSON.parse(readFileSync(MAP, "utf8"));
        map.renameRange = { from, to };
        const mapFile = path.join(dir, "map.json");
        writeFileSync(mapFile, JSON.stringify(map));
        const patch = hunk("m.ts", ['             throw new Error(`bili tool ${name} requires an owning agent session`);']);
        const r = port(patch, ["--map", mapFile, "--repo", dir]);
        assert.equal(r.code, 0, r.err);
        assert.match(r.out, /^             throw new Error\(`trillion tool \$\{name\} requires an owning agent session`\);$/m, "indentation kept, line replaced");
        const off = port(patch, ["--map", mapFile, "--repo", dir, "--no-lines"]);
        assert.match(off.out, /`bili tool \$\{name\}/, "without the memory the prose stays as upstream wrote it");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
