// 检索质量：两套仓库里原有的虚构题库，跑正式的检索代码。题目固定，结果每次都一样。
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startHistoryMock } from "../tools/history-mock.mjs";
import { askHistoryQuestions, CORPUS, SEARCH, type Result } from "./history-questions.ts";
import { postJson } from "./host.ts";
import { emit } from "./job.ts";

// ---- 历史接口：169 题，经 HTTP 问真接口
const mock = await startHistoryMock({ corpusDir: CORPUS, stateDir: mkdtempSync(path.join(tmpdir(), "history-")) });
const { rows } = await askHistoryQuestions(async (body) => (await postJson(`http://127.0.0.1:${mock.port}${SEARCH}`, body, { "x-trillion-token": mock.token })).results as Result[]);
await mock.close();
const sum = (field: "n" | "hit5" | "rr" | "neg" | "fp"): number => [...rows.values()].reduce((a, r) => a + r[field], 0);
const answerable = sum("n") - sum("neg");
const direct = rows.get("direct")!;
emit("recall.direct", {}, { value: (100 * direct.hit5) / direct.n, n: direct.n });
emit("recall.top5", {}, { value: (100 * sum("hit5")) / answerable, n: answerable });
emit("recall.mrr", {}, { value: (100 * sum("rr")) / answerable, n: answerable });
emit("recall.false", {}, { value: (100 * sum("fp")) / sum("neg"), n: sum("neg") });

// ---- 内核检索：直接跑 kernel/bench/search 的脚本，读 substring 那一行：
// 产品里只用这一种（src/decompress-shared.ts），内核自己默认的 hybrid 没有接上
const root = path.dirname(import.meta.dirname);
const printed = execFileSync(process.execPath, ["--import", "tsx", path.join(root, "kernel", "bench", "search", "bench.ts")], { cwd: root, encoding: "utf8" });
const line = /^ *substring +MRR=([\d.]+)/m.exec(printed);
const queries = Number(/(\d+) queries/.exec(printed)?.[1]);
if (!line) throw new Error(`看不懂 kernel/bench/search 的输出：${printed.slice(0, 300)}`);
emit("kernel.mrr", {}, { value: 100 * Number(line[1]), n: queries });
process.exit(0);
