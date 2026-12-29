// 打进 dist 的第三方包，许可证都要跟着发（scripts/write-third-party-notices.mjs）。
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { build } from "esbuild";
import { rmrf } from "./tmp-rm.ts";

const ROOT = path.join(import.meta.dirname, "..");
type Manifest = { name: string; files: string[]; scripts: { build: string }; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> };
const readManifest = (dir: string): Manifest => JSON.parse(readFileSync(path.join(ROOT, dir, "package.json"), "utf8")) as Manifest;

/** 用 esbuild 照 tsup 的入口真打一遍（不落盘），列出进了产物的第三方包。 */
async function bundledPackages(): Promise<string[]> {
    const [main] = (await import("../tsup.config.ts")).default as unknown as Array<{ entry: string[]; external: string[] }>;
    const manifest = readManifest(".");
    const result = await build({
        entryPoints: main.entry.map((e) => path.join(ROOT, e)),
        absWorkingDir: ROOT,
        bundle: true,
        write: false,
        metafile: true,
        outdir: "out",
        format: "esm",
        platform: "node",
        target: "node20",
        logLevel: "silent",
        external: [...main.external, ...Object.keys(manifest.dependencies ?? {})],
        alias: { "@earendil-works/pi-coding-agent": path.join(ROOT, "src", "agent", "pi-host-stub.ts") },
    });
    const names = new Set<string>();
    for (const output of Object.values(result.metafile.outputs)) {
        for (const [file, { bytesInOutput }] of Object.entries(output.inputs)) {
            if (bytesInOutput === 0) continue;
            const inside = file.split("node_modules/").at(-1)!;
            if (inside !== file) names.add(/^(?:@[^/]+\/)?[^/]+/.exec(inside)![0]);
            else for (const dir of ["kernel", "pi-subagents"]) if (file.startsWith(`${dir}/`)) names.add(readManifest(dir).name);
        }
    }
    return [...names].sort();
}

test("THIRD-PARTY-NOTICES：真打进产物的包一个不漏，每个都有许可证正文", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "trillion-notices-"));
    try {
        const out = path.join(dir, "notices");
        execFileSync(process.execPath, [path.join(ROOT, "scripts", "write-third-party-notices.mjs"), "--out", out], { cwd: dir, stdio: "pipe" });
        const sections = readFileSync(out, "utf8").split(/\n-{80}\n\n/).slice(1);
        const covered = new Map(sections.map((s) => [/^(.+)@[^@\s]+ \(/.exec(s)?.[1] ?? "", s]));

        const bundled = await bundledPackages();
        for (const expected of ["acp-kernel", "node-forge", "undici", "ws"]) assert.ok(bundled.includes(expected), `${expected} should be bundled`);
        for (const name of bundled) assert.ok(covered.has(name), `${name} is bundled into dist but missing from THIRD-PARTY-NOTICES`);
        for (const [name, text] of covered) assert.match(text, /copyright|Permission is hereby granted|carries no license file/i, name);
    } finally {
        rmrf(dir);
    }
});

test("THIRD-PARTY-NOTICES 由构建生成，并且跟着包一起发", () => {
    const manifest = readManifest(".");
    assert.match(manifest.scripts.build, /&& tsup && .*node scripts\/write-third-party-notices\.mjs/);
    assert.ok(manifest.files.includes("THIRD-PARTY-NOTICES"));
});
