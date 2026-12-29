// The question loop of the history API eval, shared by
// tests/history-corpus-eval.test.ts (which gates on it) and bench/corpus.ts
// (which reports it): every question of tests/fixtures/history-corpus-v2 goes
// to the search route, and the answers are counted per question type.
//
// R@5, MRR@5 and top-1 for questions that expect a ref; for questions that
// expect nothing (negative, absence) the false positive rate — a question
// counts as a false positive when any result scores at least MIN_SCORE; for
// `cross` the share where a decoy block ranks above the first expected block.
//
// MIN_SCORE: the engine lists a block when one of its windows holds a rare
// word of the query (search_context's gate; below half of the query's
// evidence only when nothing in the requested conversations does better), so
// "listed at all" is too weak a test for a question that expects nothing. A
// negative counts against us when its best result scores like a real answer:
// at least MIN_SCORE, a fixed 6, which about 85% of the correct hits on this
// corpus clear (the percentiles are printed; p10 ≈ 5, p25 ≈ 7.7).
//
// The `negative` questions are near-negatives: the object really occurs, only
// the combination asked about never happened. Lexical retrieval finds the
// object's block by design — that block is what a reader needs to answer
// "no" — so their false-positive rate is high and is reported, not gated.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const CORPUS = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), "tests", "fixtures", "history-corpus-v2");
export const SEARCH = "/__trillion/v1/history/search";
export const MIN_SCORE = 6;

interface Question {
    id: string;
    type: string;
    query: string;
    conversationIds: string[];
    since?: string;
    until?: string;
    expect: { refs: string[]; empty: boolean };
    decoyRefs?: string[];
    expectTop1?: boolean;
}

export interface Result {
    conversationId: string;
    blockId: string;
    ref: { start: string; end: string };
    occurredAt: { lo: number; hi: number } | null;
    seenAt: { start: number; end: number };
    roles: string[];
    summary: string;
    score: number | null;
    expandable: boolean;
}

export interface Row { type: string; n: number; hit5: number; rr: number; top1: number; neg: number; fp: number; cross: number; decoyAbove: number }

export const refNum = (r: string): number => Number(/^m0*(\d+)$/.exec(r)![1]);
export const covers = (x: Result, refs: number[]): boolean => refs.some((n) => refNum(x.ref.start) <= n && n <= refNum(x.ref.end));

/** `search` sends one request body and returns the listed results. `ms` holds one entry per question, `lines` the readable table. */
export async function askHistoryQuestions(search: (body: Record<string, unknown>) => Promise<Result[]>): Promise<{ rows: Map<string, Row>; directMisses: string[]; ms: number[]; lines: string[] }> {
    const questions = readFileSync(path.join(CORPUS, "questions-v2.jsonl"), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Question);
    const rows = new Map<string, Row>();
    const row = (type: string): Row => {
        let r = rows.get(type);
        if (!r) rows.set(type, (r = { type, n: 0, hit5: 0, rr: 0, top1: 0, neg: 0, fp: 0, cross: 0, decoyAbove: 0 }));
        return r;
    };
    const directMisses: string[] = [];
    const hitScores: number[] = [];
    const negScores: Array<{ id: string; score: number }> = [];
    const ms: number[] = [];
    for (const q of questions) {
        const req: Record<string, unknown> = { query: q.query, conversationIds: q.conversationIds, audience: "owner", limit: 5 };
        if (q.since) req.since = q.since;
        if (q.until) req.until = q.until;
        const t0 = performance.now();
        const results = await search(req);
        ms.push(performance.now() - t0);
        const r = row(q.type);
        r.n++;
        if (q.expect.empty) {
            r.neg++;
            const top = results.reduce((m, x) => Math.max(m, x.score ?? 0), 0);
            negScores.push({ id: q.id, score: top });
            if (results.some((x) => (x.score ?? 0) >= MIN_SCORE)) r.fp++;
            continue;
        }
        // the expected ref lives in the first listed conversation unless it is a cross question
        const want = q.expect.refs.map(refNum);
        const wantConv = q.conversationIds[0];
        const rank = results.findIndex((x) => x.conversationId === wantConv && covers(x, want));
        if (rank >= 0) {
            r.hit5++;
            r.rr += 1 / (rank + 1);
            if (rank === 0) r.top1++;
            hitScores.push(results[rank]!.score ?? 0);
        } else if (q.type === "direct") directMisses.push(q.id);
        if (q.type === "cross" && q.decoyRefs) {
            r.cross++;
            const decoy = q.decoyRefs.map(refNum);
            const decoyConv = q.conversationIds[1];
            const d = results.findIndex((x) => x.conversationId === decoyConv && covers(x, decoy));
            if (d >= 0 && (rank < 0 || d < rank)) r.decoyAbove++;
        }
    }
    const pct = (a: number, b: number): string => (b === 0 ? "-" : `${((100 * a) / b).toFixed(1)}%`);
    const lines = ["type               n   R@5     MRR@5  top-1   negFP   decoyAbove"];
    for (const r of [...rows.values()].sort((a, b) => a.type.localeCompare(b.type))) {
        const pos = r.n - r.neg;
        lines.push(
            `${r.type.padEnd(18)} ${String(r.n).padStart(3)}  ${pct(r.hit5, pos).padStart(6)}  ${pos ? (r.rr / pos).toFixed(3) : "-".padStart(5)}  ${pct(r.top1, pos).padStart(6)}  ${pct(r.fp, r.neg).padStart(6)}  ${pct(r.decoyAbove, r.cross).padStart(6)}`,
        );
    }
    hitScores.sort((a, b) => a - b);
    const q = (p: number): string => (hitScores[Math.min(hitScores.length - 1, Math.floor(p * hitScores.length))] ?? 0).toFixed(2);
    lines.push(`positive hit scores (n=${hitScores.length}): min ${q(0)} p5 ${q(0.05)} p10 ${q(0.1)} p25 ${q(0.25)} median ${q(0.5)} max ${q(1)}; below MIN_SCORE ${MIN_SCORE}: ${hitScores.filter((x) => x < MIN_SCORE).length}`);
    lines.push(`negative top scores: ${negScores.filter((x) => x.score > 0).map((x) => `${x.id}=${x.score.toFixed(2)}`).join(" ") || "none listed anything"}`);
    lines.push(`${questions.length} questions in ${Math.round(ms.reduce((a, b) => a + b, 0))} ms`);
    return { rows, directMisses, ms, lines };
}
