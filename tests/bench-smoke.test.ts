// bench/ stays runnable: the smoke run goes through every case with tiny
// sizes against the real proxy and the real DSH plugin. The report must match
// the shared format and every quality floor must hold (nothing lost,
// duplicated, or unfindable after a fold; the prompt-cache prefix kept).
// Timings are never asserted.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { CASES } from "../bench/cases.ts";
import { belowFloor, checkSchema, compare, toResult, type Report } from "../bench/report.ts";
import { rmrf } from "./tmp-rm.ts";

const ROOT = path.dirname(import.meta.dirname);

test("bench --smoke runs every case and every quality floor holds", { skip: process.platform === "win32" ? "the bench has only been run on Linux" : false }, async (t) => {
    const dir = mkdtempSync(path.join(tmpdir(), "bench-smoke-"));
    t.after(() => rmrf(dir));
    const file = path.join(dir, "report.json");
    // a floor miss exits 1 and rejects here with the printed table
    await promisify(execFile)(process.execPath, ["--import", "tsx", path.join(ROOT, "bench", "run.ts"), "--smoke", "--json", file], { cwd: ROOT, maxBuffer: 2 ** 24 });
    const report = JSON.parse(readFileSync(file, "utf8")) as Report;
    checkSchema(report);
    assert.deepEqual([...new Set(report.results.map((r) => r.id))].sort(), Object.keys(CASES).sort());
    assert.deepEqual(report.results.filter(belowFloor), []);
});

test("bench README explains every case", () => {
    const readme = readFileSync(path.join(ROOT, "bench", "README.md"), "utf8");
    assert.deepEqual(Object.keys(CASES).filter((id) => !readme.includes(`\`${id}\``)), []);
});

test("one lost message in 30,000 is not rounded up to 100%", () => {
    const result = toResult("keep.expand", {}, { value: (100 * 29_999) / 30_000, n: 30_000 });
    assert.equal(result.value, 99.996);
    assert.equal(belowFloor(result), true);
    assert.equal(belowFloor(toResult("keep.expand", {}, { value: 100, n: 30_000 })), false);
    assert.equal(belowFloor(toResult("recall.false", {}, { value: 45.0001, n: 1 })), true, "lower is better here");
});

test("compare: speed needs both margins, quality needs any drop, another machine only informs", () => {
    const report = (steady: number | number[], found: number, cpu = "a"): Report => ({
        schema: "mochi-bench/1", repo: "r", commit: "c", dirty: false, date: "2026-01-01T00:00:00Z", mode: "smoke",
        env: { runtime: "node", cpu, cores: 1, os: "o" },
        results: [toResult("turn.steady", { b: 1, a: 2 }, { samples: [steady].flat() }), toResult("search.found", {}, { value: found, n: 10 })],
    });
    const flagged = (now: Report, base: Report): string[] => [...compare(now, base).changes.values()].filter((c) => c.regressed).map((c) => c.result.id);

    assert.deepEqual(flagged(report(100, 100), report(100, 100)), []);
    assert.deepEqual(flagged(report(125, 100), report(100, 100)), [], "25 ms slower is under 30%");
    assert.deepEqual(flagged(report(20, 100), report(10, 100)), [], "twice as slow, but only 10 ms");
    assert.deepEqual(flagged(report(140, 100), report(100, 100)), ["turn.steady"]);
    assert.deepEqual(flagged(report([100, 140, 140], 100), report(100, 100)), [], "the best of three is as fast as before: a busy machine, not slower code");
    assert.deepEqual(flagged(report(50, 100), report(100, 100)), [], "faster");
    assert.deepEqual(flagged(report(100, 90), report(100, 100)), ["search.found"]);
    assert.equal(compare(report(100, 100), report(100, 100)).sameEnv, true);
    assert.equal(compare(report(100, 100, "b"), report(100, 100)).sameEnv, false);

    const other = report(100, 100);
    other.results[0]!.params = { a: 2, b: 2 };
    assert.equal(compare(other, report(100, 100)).changes.size, 1, "different params are not compared");
    other.results[0]!.params = { a: 2, b: 1 };
    assert.equal(compare(other, report(100, 100)).changes.size, 2, "the order of params does not matter");
});
