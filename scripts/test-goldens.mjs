#!/usr/bin/env node
// Runs every suite that pins committed wire/render/manifest bytes, and nothing else.
//
// Why: a change to model-visible text (tool descriptions, prompt rules, notes) or to
// the wire shape moves these snapshots, but they live far from the code that moved
// them, so a targeted local run never touches them and the drift only shows up in CI.
// This is the cheap local check for exactly that case. Each failure message names
// the regeneration script; regenerate, review the diff, justify it in the PR body.
//
// The file list is computed, not hand-kept, so it cannot drift:
//   - a test whose failure text names a `scripts/update-*.ts` regenerator, or
//   - a test that reads tests/golden/storage-render/ or a frozen `manifest-*` fixture.
// Usage: node scripts/test-goldens.mjs [--list]
import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testsDir = path.join(root, "tests");
const PINS = [/scripts\/update-[\w-]+\.ts/, /golden\/storage-render/, /manifest-[\w]+-\$\{|manifest-[0-9a-f]{7}-/];

function goldenSuites() {
    return fs
        .readdirSync(testsDir)
        .filter((f) => f.endsWith(".test.ts"))
        .filter((f) => {
            const src = fs.readFileSync(path.join(testsDir, f), "utf8");
            return PINS.some((re) => re.test(src));
        })
        .sort()
        .map((f) => `tests/${f}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const files = goldenSuites();
    if (process.argv.includes("--list")) {
        console.log(files.join("\n"));
        process.exit(0);
    }
    // Same kernel build the suite runs against (pretest), then the same loader chain as CI.
    const npmCmd = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npmCmd, ["--prefix", "kernel", "run", "build"], { cwd: root, stdio: "inherit", shell: process.platform === "win32" });
    const PRELOAD_ARGS = ["--import", "./tests/preload-storage-baseline.mjs", "--import", "./tests/preload-test-env.mjs", "--import", "./tests/preload-zone-slot.mjs", "--import", "tsx"];
    console.log(`[goldens] ${files.length} files: ${files.join(" ")}`);
    const r = spawnSync(process.execPath, [...PRELOAD_ARGS, "--test", "--test-concurrency", "4", ...files], { cwd: root, stdio: "inherit" });
    process.exit(r.status ?? 1);
}
