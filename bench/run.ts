// 测速总入口。用法见 bench/README.md。
// 每一组用例在自己的子进程里跑，家目录和临时目录都指向一个新建的临时文件夹，跑完删掉：
// 不碰电脑上真的会话和配置，用例之间也互不影响。
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { CASES, JOBS, type Job, type Mode } from "./cases.ts";
import type { Measured } from "./job.ts";
import { belowFloor, checkSchema, compare, table, toResult, type Report, type Result } from "./report.ts";

const HERE = import.meta.dirname;
const ROOT = path.dirname(HERE);
const BASELINE = path.join(HERE, "baseline.json");

function refuse(why: string): never {
    console.error(why);
    process.exit(2);
}

// 退出码 1 只留给「变差了」；参数不对、自己没跑完都是 2
process.on("uncaughtException", (err) => {
    console.error(err);
    process.exit(2);
});
const { values: args } = parseArgs({
    options: {
        smoke: { type: "boolean" },
        full: { type: "boolean" },
        only: { type: "string", default: "" },
        json: { type: "string" },
        compare: { type: "string" },
        "write-baseline": { type: "boolean" },
        "strict-speed": { type: "boolean" },
    },
});
const mode: Mode = args.smoke ? "smoke" : args.full ? "full" : "default";
const wanted = Object.keys(CASES).filter((id) => id.startsWith(args.only));
if (wanted.length === 0) refuse(`没有以 ${args.only} 开头的用例；有：${Object.keys(CASES).join(" ")}`);
if (args["write-baseline"] && args.only) refuse("基线要整套一起存，不能和 --only 一起用");
// 要跑几分钟，读不了、写不了的先说
const base = args.compare ? (JSON.parse(readFileSync(args.compare, "utf8")) as Report) : undefined;
if (base) checkSchema(base);
if (args.json) appendFileSync(args.json, "");
const jobs = JOBS[mode].filter((job) => wanted.some((id) => CASES[id]!.suite === job.suite));

const load = os.loadavg()[0]!; // 自己还没开跑，这是别的程序的
const sandbox = mkdtempSync(path.join(os.tmpdir(), "trillion-bench-"));
const running = new Set<ChildProcess>();
/** 连它起的代理一起杀掉：代理自己退出前会存盘，把刚删掉的文件夹又写出来。
 *  Windows 没有进程组，靠 probe.mjs 里「父进程没了就跟着退」。 */
function killAll(child: ChildProcess): void {
    try {
        process.kill(-child.pid!, "SIGKILL");
    } catch {
        // 整组都已经退了
    }
}
process.on("exit", () => {
    running.forEach(killAll);
    rmSync(sandbox, { recursive: true, force: true, maxRetries: 5 });
});
process.once("SIGINT", () => process.exit(130));
process.once("SIGTERM", () => process.exit(143));
/** 只带上系统运行必需的变量：这台电脑上的 TRILLION_*、代理、密钥都不进来。 */
function sandboxEnv(name: string): NodeJS.ProcessEnv {
    const kept = Object.entries(process.env).filter(([k]) => /^(path|pathext|systemroot|windir|comspec|lang|tz)$/i.test(k));
    const dir = (kind: string): string => {
        const full = path.join(sandbox, name, kind);
        mkdirSync(full, { recursive: true });
        return full;
    };
    const home = dir("home");
    // 临时目录大家共用：tsx 把编译结果存在里面，后面的进程启动才快
    const tmp = path.join(sandbox, "tmp");
    mkdirSync(tmp, { recursive: true });
    return {
        ...Object.fromEntries(kept),
        HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
        XDG_CONFIG_HOME: dir("config"), XDG_DATA_HOME: dir("data"), XDG_STATE_HOME: dir("state"), XDG_CACHE_HOME: dir("cache"),
        DSH_HOME: path.join(home, ".dsh"), DSH_FISH_HOME: path.join(home, ".dsh-fish"),
        TMPDIR: tmp, TEMP: tmp, TMP: tmp,
    };
}

async function run(job: Job, index: number): Promise<Result[]> {
    const child = spawn(process.execPath, ["--import", pathToFileURL(path.join(HERE, "probe.mjs")).href, "--import", "tsx", path.join(HERE, `${job.suite}.ts`), JSON.stringify(job.params)], {
        cwd: ROOT,
        env: sandboxEnv(`${index}-${job.suite}`),
        stdio: ["ignore", "ignore", "pipe", "ipc"],
        detached: process.platform !== "win32", // 自成一个进程组
    });
    running.add(child);
    let stderr = "";
    child.stderr!.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    const results: Result[] = [];
    child.on("message", (m) => {
        const { id, params, result } = m as { id: string; params: Record<string, unknown>; result: Measured };
        if (wanted.includes(id)) results.push(toResult(id, params, result));
    });
    const [code] = (await once(child, "close")) as [number | null];
    if (code !== 0) killAll(child);
    running.delete(child);
    if (code !== 0) throw new Error(`${job.suite} ${JSON.stringify(job.params)} 没跑完（退出码 ${code}）：\n${stderr.slice(-4000)}`);
    return results;
}

const results: Result[] = [];
if (mode === "smoke") {
    // 冒烟只看跑不跑得通，一起跑省时间
    for (const part of await Promise.all(jobs.map(run))) results.push(...part);
} else {
    for (const [i, job] of jobs.entries()) {
        const t = performance.now();
        process.stderr.write(`[${i + 1}/${jobs.length}] ${job.suite} ${JSON.stringify(job.params)}`);
        results.push(...(await run(job, i)));
        process.stderr.write(` ${((performance.now() - t) / 1000).toFixed(0)} 秒\n`);
    }
}

const missing = wanted.filter((id) => !results.some((r) => r.id === id));
if (missing.length > 0) throw new Error(`这些用例没有结果：${missing.join(" ")}`);

const git = (...a: string[]): string => execFileSync("git", a, { cwd: ROOT, encoding: "utf8" }).trim();
const report: Report = {
    schema: "mochi-bench/1",
    repo: "trillion-context",
    commit: git("rev-parse", "HEAD"),
    dirty: git("status", "--porcelain") !== "",
    date: new Date().toISOString(),
    env: { runtime: `node ${process.version}`, cpu: os.cpus()[0]?.model ?? "?", cores: os.cpus().length, os: `${os.type()} ${os.release()} ${os.arch()}` },
    mode,
    results,
};
checkSchema(report);

const comparison = base && compare(report, base);
console.log(table(report, comparison));
for (const note of comparison?.notes ?? []) console.log(`\n${note}`);
if (load > os.cpus().length / 2) console.log(`\n注意：开跑时机器正忙着别的（负载 ${load.toFixed(1)}，${os.cpus().length} 核），速度会偏慢、忽高忽低。`);
if (args.json) writeFileSync(args.json, `${JSON.stringify(report, null, 1)}\n`);
if (args["write-baseline"]) {
    writeFileSync(BASELINE, `${JSON.stringify(report, null, 1)}\n`);
    console.log(`\n基线存到 ${BASELINE}`);
}

const regressed = [...(comparison?.changes.values() ?? [])].filter((c) => c.regressed);
const badQuality = results.some(belowFloor) || regressed.some((c) => c.result.kind === "quality");
const badSpeed = comparison?.sameEnv === true && regressed.some((c) => c.result.kind === "speed");
if (badQuality || (badSpeed && args["strict-speed"])) process.exitCode = 1;
