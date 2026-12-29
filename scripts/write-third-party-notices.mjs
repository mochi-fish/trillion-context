#!/usr/bin/env node
// 生成 THIRD-PARTY-NOTICES：tsup 把 noExternal 那些包打进了 dist，它们的许可证要跟着一起发。
// 名单直接读 tsup.config.ts，不另抄一份；这些包自己的 dependencies 也被打进去了，一并算上。
// 有一个包找不到许可证文件就让 build 失败，不发一份缺页的（已知没带文件的单列）。
// 用法：node scripts/write-third-party-notices.mjs [--out <文件>]（缺省写到仓库根目录）
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const outArg = process.argv.indexOf("--out");
const out = outArg === -1 ? join(root, "THIRD-PARTY-NOTICES") : resolve(process.argv[outArg + 1]);

// 不在 noExternal 里、但也进了 dist 的：
//   typebox  pi-subagents 自己的构建已经把它并进了它的 dist；
//   pi-tui   devDependency，pi 那几个入口用到，tsup 会打进去。
// 漏了哪个，tests/third-party-notices.test.ts 会红。
const ALSO_BUNDLED = ["typebox", "@earendil-works/pi-tui"];

// 发布的包里没带许可证文件的，照它的 package.json 写明许可证、作者和仓库。只认这里列出的。
const DECLARED_ONLY = new Set(["@earendil-works/pi-tui"]);

function fail(msg) {
    console.error(`[write-third-party-notices] ${msg}`);
    process.exit(1);
}

const listed = /^\s*noExternal: (\[[^\]]*\])/m.exec(readFileSync(join(root, "tsup.config.ts"), "utf8"));
if (listed === null) fail("noExternal not found in tsup.config.ts");

/** 按 node 的找法，从 fromDir 往上一层层找 node_modules/<name>。 */
function packageDir(name, fromDir) {
    for (let dir = fromDir; ; dir = dirname(dir)) {
        const hit = join(dir, "node_modules", name);
        if (existsSync(join(hit, "package.json"))) return realpathSync(hit);
        if (dirname(dir) === dir) return undefined;
    }
}

const found = new Map();
const queue = [...JSON.parse(listed[1]), ...ALSO_BUNDLED].map((name) => ({ name, from: root }));
for (const { name, from } of queue) {
    const dir = packageDir(name, from);
    if (dir === undefined) fail(`${name} is bundled into dist but is not installed`);
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    const key = `${name}@${pkg.version}`;
    if (found.has(key)) continue;
    const files = readdirSync(dir).filter((f) => /^(licen[sc]e|notice|copying)(\.|$)/i.test(f)).sort();
    if (files.length === 0 && !(DECLARED_ONLY.has(name) && typeof pkg.license === "string")) fail(`${key} has no LICENSE file in ${dir}`);
    const text = files.length === 0
        ? `The published package carries no license file. Its package.json declares:\nlicense: ${pkg.license}\nauthor: ${pkg.author?.name ?? pkg.author ?? "not stated"}\nrepository: ${pkg.repository?.url ?? pkg.repository ?? "not stated"}`
        : files.map((f) => readFileSync(join(dir, f), "utf8").replace(/\r\n/g, "\n").trim()).join("\n\n");
    found.set(key, `${key} (${typeof pkg.license === "string" ? pkg.license : "see below"})\n\n${text}\n`);
    for (const dep of Object.keys(pkg.dependencies ?? {})) queue.push({ name: dep, from: dir });
}

const rule = `\n${"-".repeat(80)}\n\n`;
const head = "trillion-context bundles the following third-party packages into dist/. Their licenses are reproduced below.\nThe license of trillion-context itself is in LICENSE.\n";
const body = [...found.keys()].sort().map((k) => found.get(k));
writeFileSync(out, [head, ...body].join(rule));
console.log(`[write-third-party-notices] ${found.size} packages`);
