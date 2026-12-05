// Rules that used to live only as prose in AGENTS.md, now checked. Each test's
// failure message says what the rule is and what to do instead.
//
// The console.error / `as any` / env-var / literal-tag checks are ratchets: today's code is
// grandfathered at today's counts (the tables below), a new occurrence fails,
// and lowering a count is always welcome (then lower the number here too).
// Only comment lines are skipped; strings count, so keep such text in comments.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");

function tsFiles(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) walk(p);
            else if (e.name.endsWith(".ts") && !e.name.endsWith(".d.ts")) out.push(path.relative(ROOT, p).split(path.sep).join("/"));
        }
    };
    walk(path.join(ROOT, dir));
    return out.sort();
}

function codeLines(file: string): string[] {
    return fs.readFileSync(path.join(ROOT, file), "utf8").split(/\r?\n/).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
}

function countPerFile(files: string[], re: RegExp): Record<string, number> {
    const out: Record<string, number> = {};
    for (const f of files) {
        const n = codeLines(f).filter((l) => re.test(l)).length;
        if (n) out[f] = n;
    }
    return out;
}

function ratchet(actual: Record<string, number>, allowed: Record<string, number>, rule: string): void {
    const over = Object.entries(actual)
        .filter(([f, n]) => n > (allowed[f] ?? 0))
        .map(([f, n]) => `  ${f}: ${n} (allowed ${allowed[f] ?? 0})`);
    assert.deepEqual(over, [], `${rule}\n${over.join("\n")}`);
}

// Server code logs through the proxy's logger, not stderr (was prose in AGENTS.md). The
// CLI, the launcher, the startup failure page and code injected into hosts
// (src/agent/**) print to the terminal on purpose.
const CONSOLE_ERROR_ALLOWED: Record<string, number> = {
    "src/agent/incremental-client.ts": 1,
    "src/agent/opencode-acp-command.ts": 2,
    "src/agent/opencode-native.ts": 2,
    "src/agent/opencode-v2.ts": 3,
    "src/agent/pi-subagents.ts": 1,
    "src/agent/pi.ts": 3,
    "src/cli.ts": 40,
    "src/index.ts": 2,
    "src/launcher.ts": 82,
    "src/startup-failure-page.ts": 2,
};

test("agent rule: no new console.error in src/ (use the proxy logger)", () => {
    ratchet(
        countPerFile(tsFiles("src"), /console\.error\s*\(/),
        CONSOLE_ERROR_ALLOWED,
        "New console.error in server code. Log through the proxy's logger instead; only the CLI, launcher, startup failure page and host-injected code (src/agent/**) print to stderr.",
    );
});

const ESCAPE_HATCH_ALLOWED: Record<string, number> = {
    "kernel/src/compression-rules.ts": 3,
};

test("agent rule: no new `as any` / @ts-ignore / @ts-nocheck in src/ or kernel/src/", () => {
    ratchet(
        countPerFile([...tsFiles("src"), ...tsFiles("kernel/src")], /\bas any\b|@ts-ignore|@ts-nocheck/),
        ESCAPE_HATCH_ALLOWED,
        "New type-system escape hatch. Give the value a real type (or `unknown` plus a narrowing check) instead.",
    );
});

// Every knob resolves through src/knobs.ts (env > config file > default). These
// files read TRILLION_* env vars directly today; no new file may.
const ENV_READERS_ALLOWED = new Set([
    "src/agent/dsh-native.ts", "src/agent/fetch-chain/index.ts", "src/agent/native-bootstrap.ts", "src/agent/native-intercept.ts",
    "src/agent/omp-native.ts", "src/agent/opencode-legacy.ts", "src/agent/opencode-native.ts", "src/agent/opencode-v2.ts",
    "src/agent/opencode.ts", "src/agent/pi-native.ts", "src/agent/pi-subagent-registry.ts", "src/agent/pi.ts", "src/agent/shared.ts",
    "src/apig-resign.ts", "src/cache-keepalive.ts", "src/claude-native-bootstrap.ts", "src/cli.ts", "src/config.ts", "src/dsh-channel.ts",
    "src/export.ts", "src/external-summary-runtime.ts", "src/fish/fish-export.ts", "src/fold-reconcile.ts", "src/host-image-paths.ts",
    "src/image-tokens.ts", "src/inline-engine.ts", "src/kimi/native.ts", "src/knobs.ts", "src/launcher.ts", "src/mcp.ts", "src/paths.ts",
    "src/persist.ts", "src/pi-channel.ts", "src/plugin-install.ts", "src/server/admin.ts", "src/server/context-window.ts", "src/server.ts",
    "src/startup-failure-page.ts", "src/storage/integrity-check.ts", "src/storage/runtime-status.ts", "src/storage/shadow.ts",
    "src/thirdparty-scan.ts", "src/tunnel-guard.ts", "src/web/sessions-data.ts", "src/zcode/mcp-entry.ts", "src/zcode/native.ts",
]);

test("agent rule: new TRILLION_* knobs go through src/knobs.ts", () => {
    const re = /process\.env\.TRILLION_|process\.env\[\s*["']TRILLION_|\benv\.TRILLION_/;
    const readers = tsFiles("src").filter((f) => codeLines(f).some((l) => re.test(l)));
    const fresh = readers.filter((f) => !ENV_READERS_ALLOWED.has(f));
    assert.deepEqual(
        fresh,
        [],
        "These files read TRILLION_* env vars directly. Add the knob to src/knobs.ts (env > config file > default) and read it from there; document it with a seed entry in website/config-reference/*.yaml.",
    );
});

test("agent rule: the kernel has no runtime dependencies", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "kernel", "package.json"), "utf8"));
    for (const k of ["dependencies", "peerDependencies", "optionalDependencies"]) {
        assert.deepEqual(pkg[k] ?? {}, {}, `kernel/package.json ${k} must stay empty: the kernel is bundled inline into dist and into host-injected code.`);
    }
});

// KDD #2: tooling that strips well-formed tags (this proxy among them, when the
// source passes through it as tool output) eats a literal ACP tag, so source
// writes the angle brackets as \x3c / \x3e. Today's prompt text is grandfathered.
const LITERAL_ACP_TAG_ALLOWED: Record<string, number> = {
    "kernel/src/compress-tools.ts": 5,
};

test("agent rule: no new literal ACP tags in src/ or kernel/src/", () => {
    ratchet(
        countPerFile([...tsFiles("src"), ...tsFiles("kernel/src")], /<\/?acp[\s>]/),
        LITERAL_ACP_TAG_ALLOWED,
        "New literal <acp …> tag in source. Write the angle brackets as \\x3c / \\x3e: tag-stripping tooling (including this proxy) eats a literal one.",
    );
});

test("agent rule: tests never listen on a fixed port", () => {
    const hits = tsFiles("tests").flatMap((f) =>
        codeLines(f)
            .filter((l) => /\.listen\(\s*[1-9]\d{1,4}\b/.test(l))
            .map((l) => `  ${f}: ${l.trim()}`),
    );
    assert.deepEqual(hits, [], `Fixed ports collide (Windows' ephemeral range, parallel suites). Use listen(0) and read the port back.\n${hits.join("\n")}`);
});

// The wire-constraint ledger (WIRE_RULES in tests/wire-contract-fakes.ts) only
// grows: every upstream rejection learned once stays a rule. Adding a rule means
// adding its id here too, so this list keeps up.
const WIRE_LEDGER_IDS = [
    "WC-001", "WC-002", "WC-003", "WC-004", "WC-005", "WC-006", "WC-007", "WC-008", "WC-009", "WC-010", "WC-011", "WC-012",
    "WC-013", "WC-014", "WC-015", "WC-016", "WC-017", "WC-018", "WC-019", "WC-020", "WC-021", "WC-022", "WC-023",
];

test("agent rule: the wire-constraint ledger only grows", () => {
    const src = fs.readFileSync(path.join(ROOT, "tests", "wire-contract-fakes.ts"), "utf8");
    const ids = new Set([...src.matchAll(/\bid:\s*"(WC-\d+)"/g)].map((m) => m[1]!));
    const gone = WIRE_LEDGER_IDS.filter((id) => !ids.has(id));
    assert.deepEqual(gone, [], `These wire rules disappeared from WIRE_RULES: ${gone.join(", ")}. The ledger only grows; a rule that no longer applies stays, with a note.`);
    const fresh = [...ids].filter((id) => !WIRE_LEDGER_IDS.includes(id)).sort();
    assert.deepEqual(fresh, [], `New wire rules ${fresh.join(", ")}: add the ids to WIRE_LEDGER_IDS in tests/agent-rules.test.ts.`);
});

// AGENTS.md used to number its rules (KDD #9, §7.3, ...) and comments still cite
// them. docs/agents-md-legacy-ids.md says where each one lives now.
test("agent rule: every legacy AGENTS.md id cited in the repo resolves", () => {
    const table = fs.readFileSync(path.join(ROOT, "docs", "agents-md-legacy-ids.md"), "utf8");
    const norm = (s: string): string => s.replace(/\s+/g, "").replace("#", "").replace(/^KDD/, "KDD#");
    const rows = new Map<string, string>();
    for (const m of table.matchAll(/^\|\s*(KDD\s*#\s*\d+|§\s*\d+\.\d+)\s*\|[^|]*\|([^|]*)\|/gm)) rows.set(norm(m[1]!), m[2]!);
    const cited = new Map<string, string>();
    const scan = (rel: string): void => {
        const abs = path.join(ROOT, rel);
        if (!fs.existsSync(abs)) return;
        if (fs.statSync(abs).isDirectory()) {
            for (const e of fs.readdirSync(abs)) if (e !== "node_modules" && e !== "dist" && e !== "golden") scan(`${rel}/${e}`);
            return;
        }
        if (!/\.(ts|mjs|js|md)$/.test(rel) || rel === "docs/agents-md-legacy-ids.md") return;
        for (const m of fs.readFileSync(abs, "utf8").matchAll(/KDD\s*#?\s*\d+|§\s*7\.\d/g)) if (!cited.has(norm(m[0]))) cited.set(norm(m[0]), rel);
    };
    for (const d of ["src", "kernel/src", "tests", "scripts", "docs", "TECHNICAL-NOTES.md", "TECHNICAL-NOTES.zh-CN.md", "tsup.config.ts"]) scan(d);
    const missing = [...cited].filter(([id]) => !rows.has(id)).map(([id, f]) => `  ${id} (first cited in ${f})`);
    assert.deepEqual(missing, [], `Add a row for these ids to docs/agents-md-legacy-ids.md (where the rule lives now):\n${missing.join("\n")}`);
    const deadPaths = [...rows.values()]
        .flatMap((cell) => [...cell.matchAll(/`([\w./-]+\.(?:ts|mjs|md|json|yml))`/g)].map((m) => m[1]!))
        .filter((p) => !fs.existsSync(path.join(ROOT, p)));
    assert.deepEqual(deadPaths, [], `docs/agents-md-legacy-ids.md points at files that do not exist: ${deadPaths.join(", ")}`);
});
