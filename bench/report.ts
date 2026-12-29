// 把各用例交回来的数整理成统一格式（mochi-bench/1，五个仓库一样），印表，和基线比。
import { CASES, type Mode } from "./cases.ts";
import type { Measured } from "./job.ts";

export interface Result {
    id: string;
    title: string;
    kind: "speed" | "quality";
    unit: string;
    better: "higher" | "lower";
    n: number;
    p50?: number;
    p95?: number;
    min?: number;
    value?: number;
    floor?: number;
    params: Record<string, unknown>;
}
export interface Report {
    schema: "mochi-bench/1";
    repo: string;
    commit: string;
    dirty: boolean;
    date: string;
    env: { runtime: string; cpu: string; cores: number; os: string };
    mode: Mode;
    results: Result[];
}

const round = (x: number): number => Number(x.toFixed(Math.abs(x) < 10 ? 3 : 1));
/** 质量留三位小数，只往差里约：三万条里丢一条是 99.997%，约成 100 就看不出来了。1e-6 抵掉浮点误差。 */
const roundQuality = (x: number, better: Result["better"]): number => (better === "higher" ? Math.floor(x * 1000 + 1e-6) : Math.ceil(x * 1000 - 1e-6)) / 1000;

export function toResult(id: string, params: Record<string, unknown>, measured: Measured): Result {
    const known = CASES[id];
    if (!known) throw new Error(`bench/cases.ts 里没有 ${id}`);
    const { title, kind, unit, better, floor } = known;
    const head = { id, title, kind, unit, better };
    const tail = { ...(floor === undefined ? {} : { floor }), params };
    if ("value" in measured) return { ...head, n: measured.n, value: kind === "quality" ? roundQuality(measured.value, better) : round(measured.value), ...tail };
    const sorted = [...measured.samples].sort((a, b) => a - b);
    const at = (q: number): number => round(sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)]!);
    return { ...head, n: sorted.length, p50: at(0.5), p95: at(0.95), min: at(0), ...tail };
}

/** 报告不合格式就抛错。 */
export function checkSchema(report: Report): void {
    const need = (ok: boolean, what: string): void => {
        if (!ok) throw new Error(`报告格式不对：${what}`);
    };
    need(report.schema === "mochi-bench/1", "schema");
    for (const key of ["repo", "commit", "date"] as const) need(typeof report[key] === "string" && report[key] !== "", key);
    need(typeof report.dirty === "boolean", "dirty");
    need(!Number.isNaN(Date.parse(report.date)), "date");
    need(typeof report.env.runtime === "string" && typeof report.env.cpu === "string" && typeof report.env.os === "string" && report.env.cores > 0, "env");
    need(["smoke", "default", "full"].includes(report.mode), "mode");
    need(report.results.length > 0, "results 是空的");
    const seen = new Set<string>();
    for (const r of report.results) {
        const key = keyOf(r);
        need(!seen.has(key), `${key} 重复`);
        seen.add(key);
        need(/^[a-z]+(\.[a-z0-9-]+)+$/.test(r.id) && r.title !== "" && r.unit !== "", `${key} 的名字或单位`);
        need(r.kind === "speed" || r.kind === "quality", `${key} kind`);
        need(r.better === "higher" || r.better === "lower", `${key} better`);
        need(Number.isInteger(r.n) && r.n > 0, `${key} n`);
        const numbers = r.value === undefined ? [r.p50, r.p95, r.min] : [r.value];
        need(numbers.every((x) => typeof x === "number" && Number.isFinite(x)), `${key} 没有数`);
        need(r.kind === "speed" || r.value !== undefined, `${key} 质量用例要有 value`);
    }
}

const keyOf = (r: Result): string => `${r.id} ${JSON.stringify(Object.entries(r.params).sort(([a], [b]) => (a < b ? -1 : 1)))}`;
const main = (r: Result): number => r.value ?? r.p50!;
const worse = (r: Result, than: number): number => (r.better === "lower" ? main(r) - than : than - main(r));
export const belowFloor = (r: Result): boolean => r.floor !== undefined && worse(r, r.floor) > 0;

export interface Change { result: Result; before: number; regressed: boolean }
export interface Comparison { changes: Map<Result, Change>; notes: string[]; sameEnv: boolean }

/** 速度要同时差过 30% 和本用例的绝对噪声才算变慢；有多次的，中位数和最好的一次都得这样，
 *  机器一时忙只会拖慢其中几次。质量只要变差就算。 */
export function compare(now: Report, base: Report): Comparison {
    const old = new Map(base.results.map((r) => [keyOf(r), r]));
    const changes = new Map<Result, Change>();
    let unmatched = 0;
    for (const result of now.results) {
        const before = old.get(keyOf(result));
        if (!before) {
            unmatched++;
            continue;
        }
        const slower = (x: number, was: number): boolean => x - was > Math.max(0.3 * was, CASES[result.id]!.noise!);
        const regressed = result.kind === "quality" ? worse(result, main(before)) > 0 : slower(main(result), main(before)) && (result.min === undefined || slower(result.min, before.min!));
        changes.set(result, { result, before: main(before), regressed });
    }
    const differs = (["runtime", "cpu", "cores", "os"] as const).filter((k) => now.env[k] !== base.env[k]);
    const notes = [];
    if (differs.length > 0) notes.push(`注意：基线不是在同样的环境里跑的（${differs.map((k) => `${k}：${base.env[k]} → ${now.env[k]}`).join("；")}）。速度只能当参考，不判变慢；质量照常判。`);
    if (unmatched > 0) notes.push(`${unmatched} 条结果在基线里没有同名同参数的，没法比。`);
    return { changes, notes, sameEnv: differs.length === 0 };
}

const width = (s: string): number => [...s].reduce((n, c) => n + (c.codePointAt(0)! > 0x2e7f ? 2 : 1), 0);
const pad = (s: string, w: number): string => s + " ".repeat(Math.max(0, w - width(s)));
const show = (x: number | undefined): string => (x === undefined ? "" : String(x));

/** 参数相同的排在一起，参数只在小标题上写一次。 */
export function table(report: Report, comparison?: Comparison): string {
    const groups = new Map<string, Result[]>();
    for (const r of report.results) {
        const heading = [CASES[r.id]!.suite, ...Object.entries(r.params).map(([k, v]) => `${k}=${v}`)].join(" ");
        groups.set(heading, [...(groups.get(heading) ?? []), r]);
    }
    const lines: string[] = [];
    for (const [heading, results] of groups) {
        const rows = [["用例", "", "p50/值", "p95", "最好", "单位", "次数", comparison ? "基线" : "", ""]];
        for (const r of results) {
            const change = comparison?.changes.get(r);
            const verdict = belowFloor(r) ? `没过底线 ${r.floor}` : !change?.regressed ? "" : r.kind === "quality" ? "变差" : comparison!.sameEnv ? "变慢" : "慢了（环境不同）";
            rows.push([r.id, r.title, show(main(r)), show(r.p95), show(r.min), r.unit, String(r.n), show(change?.before), verdict]);
        }
        const widths = rows[0]!.map((_, i) => Math.max(...rows.map((row) => width(row[i]!))));
        lines.push("", `== ${heading}`, ...rows.map((row) => row.map((cell, i) => pad(cell, widths[i]!)).join("  ").trimEnd()));
    }
    return lines.join("\n").trimStart();
}
