#!/usr/bin/env node
// 装好以后的冒烟检查：把打出来的 @mochi-fish/trillion-context 包装进一个空目录，看它作为 DSH 插件和命令行都接得上。
//   - dsh.bundle.patch.yml 里每个 name 都能从装它的目录解析到（DSH 按这个名字在 profile 的 node_modules 里找）；
//   - 各个子路径（/dsh、/dsh-compaction-gate、/client、/server、/package.json）解析得到，/dsh 和门能在子进程里 import；
//   - 浏览器那一半的模块 id 等于包名；
//   - 命令行是 trillion / trillion-proxy，没有 bili；`--version`、`--help` 跑得通。
// 不起代理、不连端口；子进程的家目录指到 <目录>/home。
// （从 export/npm-1201 搬来；0.1.213-fish.1202 起源码本身就是这个包，不再有发包前的改名，build-info 里也就没有 npmIdentity。）
//
// 用法：node scripts/npm/smoke-installed.mjs <包.tgz> <目录> [-- <传给 npm 的额外参数，如 --offline>]
//   <目录> 是空的：在里面 `npm install <包.tgz>`（要能取到依赖的元数据）。
//   <目录> 里事先只放了 package.json + package-lock.json（锁着这个 tgz 的 integrity）：改用 `npm ci`，
//   只按锁文件从缓存取 tarball，适合不联网的机器。
// 退出码：0 全过；1 有没过的；2 用法不对。

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const NAME = "@mochi-fish/trillion-context";
const BINS = ["trillion", "trillion-proxy"];

const argv = process.argv.slice(2);
const dd = argv.indexOf("--");
const [tgzArg, dirArg] = dd >= 0 ? argv.slice(0, dd) : argv;
const extra = dd >= 0 ? argv.slice(dd + 1) : [];
if (!tgzArg || !dirArg) {
    console.error("用法：node scripts/npm/smoke-installed.mjs <包.tgz> <空目录> [-- <npm install 额外参数>]");
    process.exit(2);
}
const tgz = path.resolve(tgzArg);
const dir = path.resolve(dirArg);
const present = existsSync(dir) ? readdirSync(dir).sort() : [];
const lockMode = present.join(",") === "package-lock.json,package.json";
if (present.length > 0 && !lockMode) {
    console.error(`${dir} 既不是空目录，也不是只放了 package.json + package-lock.json`);
    process.exit(2);
}
mkdirSync(path.join(dir, "home"), { recursive: true });
if (!lockMode) writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ name: "trillion-smoke", private: true, type: "module" }, null, 2)}\n`);

const results = [];
const check = (id, ok, detail = "") => {
    results.push({ id, ok: Boolean(ok), detail });
    console.error(`${ok ? "PASS" : "FAIL"} ${id}${detail ? ` — ${detail}` : ""}`);
};

const npmCli = [
    path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"),
    path.join(path.dirname(process.execPath), "..", "lib", "node_modules", "npm", "bin", "npm-cli.js"),
].find((p) => existsSync(p));
const childEnv = { ...process.env, HOME: path.join(dir, "home"), USERPROFILE: path.join(dir, "home"), XDG_CONFIG_HOME: path.join(dir, "home", ".config"), XDG_STATE_HOME: path.join(dir, "home", ".local", "state"), XDG_DATA_HOME: path.join(dir, "home", ".local", "share"), XDG_CACHE_HOME: path.join(dir, "home", ".cache") };
const npmArgs = lockMode
    ? ["ci", "--no-audit", "--no-fund", "--ignore-scripts", ...extra]
    : ["install", tgz, "--no-audit", "--no-fund", "--ignore-scripts", "--no-package-lock", ...extra];
const inst = npmCli
    ? spawnSync(process.execPath, [npmCli, ...npmArgs], { cwd: dir, encoding: "utf8", env: { ...process.env } })
    : spawnSync("npm", npmArgs, { cwd: dir, encoding: "utf8", shell: process.platform === "win32" });
check("npm-install", inst.status === 0, inst.status === 0 ? "" : (inst.stderr || "").split("\n").filter(Boolean).slice(-3).join(" | "));
if (inst.status !== 0) finish();

const pkgDir = path.join(dir, "node_modules", ...NAME.split("/"));
const pkg = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
check("package-name", pkg.name === NAME, pkg.name);
check("no-upstream-package-installed", !existsSync(path.join(dir, "node_modules", "billion-context")));

// bin
const binDir = path.join(dir, "node_modules", ".bin");
const binFiles = existsSync(binDir) ? readdirSync(binDir) : [];
for (const b of BINS) check(`bin-shim:${b}`, binFiles.some((f) => f === b || f === `${b}.cmd`));
check("bin-no-bili", !binFiles.some((f) => /^bili(?:-proxy)?(?:\.cmd|\.ps1)?$/.test(f)), binFiles.join(","));
const main = path.join(pkgDir, "dist", "index.js");
const ver = spawnSync(process.execPath, [main, "--version"], { cwd: dir, encoding: "utf8", env: childEnv, timeout: 60_000 });
check("cli --version", ver.status === 0 && ver.stdout.includes(pkg.version), (ver.stdout || ver.stderr || "").trim().split("\n")[0]);
const help = spawnSync(process.execPath, [main, "--help"], { cwd: dir, encoding: "utf8", env: childEnv, timeout: 60_000 });
const helpFirst = (help.stdout || "").trim().split("\n")[0] ?? "";
check("cli --help", help.status === 0 && helpFirst.startsWith(`trillion ${pkg.version}`), helpFirst);

// dsh.bundle.patch.yml 里的 name 都要从装它的目录解析得到
const req = createRequire(path.join(dir, "noop.cjs"));
const yml = readFileSync(path.join(pkgDir, "dsh.bundle.patch.yml"), "utf8");
const names = [...yml.matchAll(/^\s*name:\s*(.+?)\s*$/gm)].map((m) => (m[1].startsWith('"') ? JSON.parse(m[1]) : m[1]));
check("bundle-names-present", names.length === 2, names.join(", "));
for (const n of names) {
    let where = "";
    try { where = path.relative(pkgDir, req.resolve(n)); } catch (e) { where = `ERR ${e.code ?? e.message}`; }
    check(`bundle-name-resolves:${n}`, n.startsWith(NAME) && !where.startsWith("ERR"), where);
}
const subpaths = ["", "/dsh", "/dsh-compaction-gate", "/client", "/server", "/package.json", "/dsh/package.json"];
for (const sp of subpaths) {
    let where = "";
    try { where = path.relative(pkgDir, req.resolve(NAME + sp)); } catch (e) { where = `ERR ${e.code ?? e.message}`; }
    check(`resolve:${NAME}${sp}`, !where.startsWith("ERR"), where);
}

// /dsh、门、/server 在子进程里 import（只看能不能加载、导出了什么，不调用）
for (const sp of ["/dsh", "/dsh-compaction-gate", "/server"]) {
    const code = `const m = await import(${JSON.stringify(NAME + sp)}); console.log(JSON.stringify(Object.keys(m).sort()));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], { cwd: dir, encoding: "utf8", env: childEnv, timeout: 60_000 });
    check(`import:${NAME}${sp}`, r.status === 0, (r.status === 0 ? r.stdout : r.stderr || "").trim().split("\n").slice(-1)[0]);
}

// 浏览器那一半：模块 id 必须等于包名（DSH 前端按包名认）
const clientFile = req.resolve(`${NAME}/client`);
const client = readFileSync(clientFile, "utf8");
check("client-module-id", client.includes(`window.__ModuleLoader__.load({ id: "${NAME}"`));
check("client-slot-key", client.includes(`"${NAME}"`));

// 三个会连远端源的开关缺省关：在装好的 dist 里找改写后的那三行
const distJs = [];
const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.js$/.test(e.name)) distJs.push(p); } };
walk(path.join(pkgDir, "dist"));
const distText = distJs.map((f) => readFileSync(f, "utf8")).join("\n");
for (const k of ["autoUpdate", "advisoryCheck", "releaseNotesCheck"]) {
    // dist 是压缩过的（空白可能去掉了），按去空白的写法比
    const on = new RegExp(`fileConfig\\.${k}\\s*===\\s*true\\s*\\?\\s*"1"\\s*:\\s*"0"`);
    const upstreamDefault = new RegExp(`fileConfig\\.${k}\\s*===\\s*false\\s*\\?\\s*"0"\\s*:\\s*"1"`);
    check(`default-off:${k}`, on.test(distText) && !upstreamDefault.test(distText));
}
const build = JSON.parse(readFileSync(path.join(pkgDir, "dist", "build-info.json"), "utf8"));
check("build-info", /^[0-9a-f]{7,12}$/.test(build.commit), JSON.stringify(build));

finish();

function finish() {
    const failed = results.filter((r) => !r.ok);
    console.log(JSON.stringify({ checks: results.length, failed: failed.length, failedIds: failed.map((r) => r.id) }));
    process.exit(failed.length ? 1 : 0);
}
