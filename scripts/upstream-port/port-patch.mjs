#!/usr/bin/env node
// Map an upstream (billion-context) patch onto trillion-context names before applying it.
//
//   git -C <upstream> format-patch -1 <sha> --stdout > up.patch
//   node scripts/upstream-port/port-patch.mjs up.patch > ours.patch
//   git am -3 ours.patch        (or: git apply -3 ours.patch)
//
// The mapping lives next to this script in rename-map.json:
//   files        exact path renames            ("kernel/src/wire/bili-message.ts": "kernel/src/wire/trillion-message.ts")
//   strings      literal names that are not plain identifiers ("bili-language", "bili.wsAnchored", "__BILI__")
//   prefixes     literal prefixes (temp-file stems such as "bili-proxy-")
//   identifiers  whole-identifier renames      ("BiliMessage": "TrillionMessage")
//   envPrefixes  [from, to] pairs for upper-case env / constant names (BILI_X → TRILLION_X)
//   keep         names that stay as written (data on disk, wire protocol, upstream's own names)
//   mixed        names renamed in some positions only (the `bili` MCP key / config key stays, a
//                variable named `bili` does not): left as written, every line carrying one is
//                listed on stderr for a look by hand
//
//   renameRange  { from, to } — the commits right before and at the end of the rename. When the
//                checkout has them, every line the rename changed only by its names (stage one's
//                messages and log text included, which no name table can express) is remembered
//                as old line → new line, and a patch line equal to an old line (indentation
//                aside) becomes the new line verbatim. Lines the rename changed in more than one
//                way are left to the tables. Without the commits (shallow clone) only the tables
//                are used; a warning says so.
//
// Only patch body lines are rewritten (context, +, -), plus the diff --git / --- / +++ / rename
// headers for paths. Boundaries are the ones the rename itself used: a string or prefix must not
// be preceded by [A-Za-z0-9_$-]; a string or identifier must not be followed by [A-Za-z0-9_$].
// Names the map does not list are never touched (x-bili-* headers, /__bili/ routes, the bili MCP
// server, markers written into conversations, Bilibili's bili_* tools …).
// Exit code: 0 mapped cleanly; 3 mapped, but lines with mixed names need a look; 2 usage.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const mapArg = opt("--map") ?? path.join(here, "rename-map.json");
const repoArg = opt("--repo") ?? process.cwd();
const input = args.find((a, i) => !a.startsWith("--") && !["--map", "--repo"].includes(args[i - 1]));
if (!input) {
    process.stderr.write("usage: port-patch.mjs <patch-file|-> [--map rename-map.json] [--repo <trillion checkout>] [--no-lines] > mapped.patch\n");
    process.exit(2);
}
const map = JSON.parse(readFileSync(mapArg, "utf8"));
const text = readFileSync(input === "-" ? 0 : input, "utf8");

// Line memory from the rename commits themselves (see renameRange above).
const NAME_WORD = /trillion|billion|bili/gi;
const lineMemory = new Map();
function buildLineMemory() {
    const range = map.renameRange;
    if (!range || args.includes("--no-lines")) return;
    let diff;
    try {
        diff = execFileSync("git", ["-C", repoArg, "diff", "--no-color", "--no-ext-diff", "-M", "--unified=0", range.from, range.to], { encoding: "utf8", maxBuffer: 512 << 20, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
        process.stderr.write(`port-patch: commits ${range.from.slice(0, 10)}..${range.to.slice(0, 10)} not found in ${repoArg} — using the name tables only\n`);
        return;
    }
    const ambiguous = new Set();
    const add = (o, n) => {
        const ko = o.trimStart(), kn = n.trimStart();
        if (ko === kn || ko.replace(NAME_WORD, "\0") !== kn.replace(NAME_WORD, "\0")) return;
        if (lineMemory.has(ko) && lineMemory.get(ko) !== kn) ambiguous.add(ko);
        else lineMemory.set(ko, kn);
    };
    let minus = [], plus = [];
    const flush = () => {
        if (minus.length === plus.length) minus.forEach((o, i) => add(o, plus[i]));
        else {
            // unequal runs: pair each removed line with the next added line that differs only by names
            let j = 0;
            for (const o of minus) {
                const no = o.trimStart().replace(NAME_WORD, "\0");
                for (let k = j; k < plus.length; k++) if (plus[k].trimStart().replace(NAME_WORD, "\0") === no) { add(o, plus[k]); j = k + 1; break; }
            }
        }
        minus = []; plus = [];
    };
    for (const line of diff.split("\n")) {
        if (line.startsWith("@@") || line.startsWith("diff --git")) { flush(); continue; }
        if (line.startsWith("---") || line.startsWith("+++")) continue;
        if (line.startsWith("-")) minus.push(line.slice(1));
        else if (line.startsWith("+")) plus.push(line.slice(1));
    }
    flush();
    for (const k of ambiguous) lineMemory.delete(k);
}
buildLineMemory();

const keep = new Set(map.keep ?? []);
const mixed = new Set(map.mixed ?? []);
const idents = new Map(Object.entries(map.identifiers ?? {}));
const files = new Map(Object.entries(map.files ?? {}));
const envPrefixes = map.envPrefixes ?? [];
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// literal names, longest first so a longer name wins over a name it contains
const literal = [
    ...Object.entries(map.strings ?? {}).map(([from, to]) => ({ from, to, prefix: false })),
    ...Object.entries(map.prefixes ?? {}).map(([from, to]) => ({ from, to, prefix: true })),
].sort((a, b) => b.from.length - a.from.length);
const LITERAL_RE = literal.length
    ? new RegExp(literal.map((l) => `(?<![A-Za-z0-9_$\\-])${esc(l.from)}${l.prefix ? "" : "(?![A-Za-z0-9_$])"}`).join("|"), "g")
    : null;
const literalTo = new Map(literal.map((l) => [l.from, l.to]));
const ID_TOKEN = /[A-Za-z_$][A-Za-z0-9_$]*/g;
const ENV_RE = /^(?:BILLION_CONTEXT|BILI)_[A-Z0-9][A-Z0-9_]*$/;
const flagged = [];
const isCommentLine = (s) => /^\s*(?:\/\/|\/\*|\*|#)/.test(s);
// rough: idx sits inside a quoted literal (or after a trailing // comment)
function insideString(s, idx) {
    let q = null;
    for (let i = 0; i < idx; i++) {
        const c = s[i];
        if (c === "\\") { i++; continue; }
        if (q) { if (c === q) q = null; }
        else if (c === '"' || c === "'" || c === "`") q = c;
        else if (c === "/" && s[i + 1] === "/") return true; // a trailing // comment
    }
    return q !== null;
}

function mapLine(body, where) {
    // pass 0: a line the rename changed only by its names becomes our line verbatim
    const lead = /^\s*/.exec(body)[0];
    const remembered = lineMemory.get(body.slice(lead.length));
    if (remembered !== undefined) return lead + remembered;
    // pass 1: literal names; a mapped span is not looked at again by pass 2
    const spans = [];
    let out = "";
    let last = 0;
    if (LITERAL_RE) {
        for (const m of body.matchAll(LITERAL_RE)) {
            out += body.slice(last, m.index);
            const to = literalTo.get(m[0]);
            spans.push([out.length, out.length + to.length]);
            out += to;
            last = m.index + m[0].length;
        }
    }
    out += body.slice(last);
    // pass 2: identifier-shaped tokens outside the spans pass 1 wrote
    let res = "";
    let pos = 0;
    for (const m of out.matchAll(ID_TOKEN)) {
        const at = m.index;
        const tok = m[0];
        if (spans.some(([s, e]) => at < e && at + tok.length > s)) continue;
        const prev = at > 0 ? out[at - 1] : "";
        const next = out[at + tok.length] ?? "";
        // part of a hyphenated or path-like literal (x-bili-plugin, /bili/…, .bili-bak): not an identifier
        if (prev === "-" || next === "-" || prev === "/" || /[0-9]/.test(prev)) continue;
        let to = tok;
        if (keep.has(tok)) to = tok;
        // a.bili (property position) stays; so does bili in a comment or inside a string (prose,
        // the MCP server name); anything else may be a variable the rename renamed: flag it
        else if (mixed.has(tok)) { if (prev !== "." && !isCommentLine(out) && !insideString(out, at)) flagged.push(`${where}: ${tok}`); }
        else if (idents.has(tok)) to = idents.get(tok);
        else if (ENV_RE.test(tok)) {
            for (const [from, nto] of envPrefixes) if (tok.startsWith(from)) { to = nto + tok.slice(from.length); break; }
        }
        if (to !== tok) {
            res += out.slice(pos, at) + to;
            pos = at + tok.length;
        }
    }
    return res + out.slice(pos);
}

function mapPath(p) {
    if (p === "/dev/null") return p;
    const strip = /^[ab]\//.exec(p)?.[0] ?? "";
    const rel = p.slice(strip.length);
    return strip + (files.get(rel) ?? rel);
}

const lines = text.split("\n");
let file = "?";
let inHunk = false;
const out = [];
for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let m;
    if ((m = /^diff --git (\S+) (\S+)$/.exec(line))) {
        inHunk = false;
        file = m[2].replace(/^b\//, "");
        out.push(`diff --git ${mapPath(m[1])} ${mapPath(m[2])}`);
        continue;
    }
    if (!inHunk && (m = /^(---|\+\+\+) (\S+)(.*)$/.exec(line))) {
        out.push(`${m[1]} ${mapPath(m[2])}${m[3]}`);
        continue;
    }
    if (!inHunk && (m = /^(rename from|rename to|copy from|copy to) (.+)$/.exec(line))) {
        out.push(`${m[1]} ${files.get(m[2]) ?? m[2]}`);
        continue;
    }
    if (/^@@ /.test(line)) {
        inHunk = true;
        out.push(line);
        continue;
    }
    if (inHunk && /^[ +-]/.test(line)) {
        out.push(line[0] + mapLine(line.slice(1), `${file}:${i + 1}`));
        continue;
    }
    if (inHunk && line !== "" && !/^\\ No newline/.test(line)) inHunk = false;
    out.push(line);
}
process.stdout.write(out.join("\n"));
if (flagged.length) {
    process.stderr.write(`port-patch: ${flagged.length} name(s) renamed in some positions only — check these lines by hand:\n`);
    for (const f of flagged) process.stderr.write(`  ${f}\n`);
    process.exit(3);
}
