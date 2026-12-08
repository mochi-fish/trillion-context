// History API v1 (mochi-fish/trillion-context#2) against the vendored
// fictional corpus (tests/fixtures/history-corpus-v2, MIT): every question of
// questions-v2.jsonl and every scenario of scenarios.json goes over HTTP to
// tools/history-mock.mjs, which serves the exact contract through
// src/history/ (the code the proxy mounts). Blocks are 16 messages.
//
// Hard gate: all `direct` questions hit within the top 5. The other metrics
// are printed, not gated: R@5, MRR@5 and top-1 for questions that expect a
// ref; for questions that expect nothing (negative, absence) the false
// positive rate — a question counts as a false positive when any result
// scores at least MIN_SCORE; for `cross` the share where a decoy block ranks
// above the first expected block.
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

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startHistoryMock, type HistoryMock } from "../tools/history-mock.mjs";

const CORPUS = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "history-corpus-v2");
const SEARCH = "/__trillion/v1/history/search";
const EXPAND = "/__trillion/v1/history/expand";
const HEALTH = "/__trillion/v1/history/health";
const MIN_SCORE = 6;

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

interface Result {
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

let mock: HistoryMock;
let stateDir: string;

before(async () => {
    stateDir = mkdtempSync(path.join(tmpdir(), "history-mock-"));
    mock = await startHistoryMock({ corpusDir: CORPUS, stateDir });
});

after(async () => {
    await mock?.close();
    rmSync(stateDir, { recursive: true, force: true });
});

function call(method: string, pathname: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
    const payload = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
    return new Promise((resolve, reject) => {
        const req = http.request(
            { host: "127.0.0.1", port: mock.port, method, path: pathname, agent: false, headers: { "x-trillion-token": mock.token, "content-type": "application/json", ...headers } },
            (res) => {
                const chunks: Buffer[] = [];
                res.on("data", (c: Buffer) => chunks.push(c));
                res.on("end", () => {
                    const text = Buffer.concat(chunks).toString("utf8");
                    let json: unknown = null;
                    try {
                        json = JSON.parse(text);
                    } catch {
                        json = text;
                    }
                    resolve({ status: res.statusCode ?? 0, json });
                });
            },
        );
        req.on("error", reject);
        if (payload !== undefined) req.write(payload);
        req.end();
    });
}

const refNum = (r: string): number => Number(/^m0*(\d+)$/.exec(r)![1]);
const covers = (x: Result, refs: number[]): boolean => refs.some((n) => refNum(x.ref.start) <= n && n <= refNum(x.ref.end));

test("corpus files are the pinned bytes", () => {
    const manifest = JSON.parse(readFileSync(path.join(CORPUS, "manifest-v2.json"), "utf8"));
    for (const [name, want] of Object.entries(manifest.files as Record<string, { bytes: number; sha256: string }>)) {
        const buf = readFileSync(path.join(CORPUS, name));
        assert.equal(buf.length, want.bytes, name);
        assert.equal(createHash("sha256").update(buf).digest("hex"), want.sha256, name);
    }
});

test("mock token file: one line of 64 lowercase hex, 0600", () => {
    const text = readFileSync(mock.tokenFile, "utf8");
    assert.match(text, /^[0-9a-f]{64}\n$/);
    assert.equal(text.trim(), mock.token);
    if (process.platform !== "win32") assert.equal(statSync(mock.tokenFile).mode & 0o777, 0o600);
});

test("auth, guards and argument errors", async () => {
    const body = { query: "植物园", conversationIds: ["sess-01"], audience: "owner" };
    assert.equal((await call("POST", SEARCH, body, { "x-trillion-token": "" })).status, 401);
    assert.equal((await call("POST", SEARCH, body, { "x-trillion-token": "0".repeat(64) })).status, 401);
    assert.equal((await call("GET", HEALTH)).json.ready, true);
    const forbidden = await call("POST", SEARCH, { ...body, audience: "guest" });
    assert.equal(forbidden.status, 403);
    assert.deepEqual(Object.keys(forbidden.json).sort(), ["error", "message"]);
    assert.equal((await call("POST", SEARCH, { ...body, limit: 21 })).status, 400);
    assert.equal((await call("POST", SEARCH, { ...body, offset: 201 })).status, 400);
    assert.equal((await call("POST", SEARCH, "{not json")).status, 400);
    // over 64 KiB: chunked and with a declared length, several times (the
    // client must read the answer, not a reset)
    for (let i = 0; i < 4; i++) {
        const big = "x".repeat(70 * 1024 + i);
        assert.equal((await call("POST", SEARCH, big)).status, 413);
        assert.equal((await call("POST", SEARCH, big, { "content-length": String(big.length) })).status, 413);
    }
    assert.equal((await call("POST", EXPAND, { conversationId: "sess-01", audience: "owner", blockId: "b999" })).status, 404);
    assert.equal((await call("POST", EXPAND, { conversationId: "sess-01", audience: "owner", blockId: "b1", ref: { start: "m00001", end: "m00002" } })).status, 400);
    // ref ends are m-refs (plain non-negative integers tolerated); anything else, or start > end, is 400
    for (const ref of [{ start: "m00012", end: "m00008" }, { start: "00008", end: "m00012" }, { start: "M00008", end: "m00012" }, { start: "m-1", end: "m00012" }, { start: "m00008" }, { start: -1, end: 3 }, { start: 1.5, end: 3 }, { start: "m00008", end: "m99999999" }]) {
        const r = await call("POST", EXPAND, { conversationId: "sess-01", audience: "owner", ref });
        assert.equal(r.status, 400, JSON.stringify(ref));
        assert.equal(r.json.error, "bad_request");
    }
    assert.equal((await call("GET", SEARCH)).status, 405);
    // a non-loopback Host is refused before anything else
    assert.equal((await call("POST", SEARCH, body, { host: "evil.example" })).status, 403);
});

test("questions: direct 30/30 within top 5; metrics per type", async (t) => {
    const t0 = Date.now();
    const questions = readFileSync(path.join(CORPUS, "questions-v2.jsonl"), "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as Question);
    assert.equal(questions.length, 169);
    interface Row { type: string; n: number; hit5: number; rr: number; top1: number; neg: number; fp: number; cross: number; decoyAbove: number }
    const rows = new Map<string, Row>();
    const row = (type: string): Row => {
        let r = rows.get(type);
        if (!r) rows.set(type, (r = { type, n: 0, hit5: 0, rr: 0, top1: 0, neg: 0, fp: 0, cross: 0, decoyAbove: 0 }));
        return r;
    };
    const directMisses: string[] = [];
    const hitScores: number[] = [];
    const negScores: Array<{ id: string; score: number }> = [];
    for (const q of questions) {
        const req: Record<string, unknown> = { query: q.query, conversationIds: q.conversationIds, audience: "owner", limit: 5 };
        if (q.since) req.since = q.since;
        if (q.until) req.until = q.until;
        const { status, json } = await call("POST", SEARCH, req);
        assert.equal(status, 200, `${q.id}: status`);
        const results = json.results as Result[];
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
    const ms = Date.now() - t0;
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
    lines.push(`169 questions in ${ms} ms`);
    for (const l of lines) t.diagnostic(l);
    console.log(lines.join("\n"));
    assert.deepEqual(directMisses, [], "every direct question hits within the top 5");
    assert.equal(row("direct").n, 30);
    assert.ok(ms < 60_000, `eval took ${ms} ms`);
});

/** The gist's scenarios, adapted to v1: path → /__trillion/v1/history/*, timeRange → top-level since/until, audience "owner". */
test("scenarios s01–s12 (the six pending ones settled by the v1 contract)", async () => {
    const sc = JSON.parse(readFileSync(path.join(CORPUS, "scenarios.json"), "utf8")) as { scenarios: Array<{ id: string; request: { method: string; path: string; body?: Record<string, unknown>; query?: Record<string, unknown> } }> };
    const byId = new Map(sc.scenarios.map((s) => [s.id, s]));
    assert.equal(byId.size, 12);
    const adapt = (id: string, extra: Record<string, unknown> = {}): Record<string, unknown> => {
        const body = { ...(byId.get(id)!.request.body ?? {}) } as Record<string, unknown>;
        const tr = body.timeRange as { since?: string; until?: string } | undefined;
        delete body.timeRange;
        if (tr?.since) body.since = tr.since;
        if (tr?.until) body.until = tr.until;
        return { ...body, audience: "owner", ...extra };
    };
    const search = (id: string, extra?: Record<string, unknown>) => call("POST", SEARCH, adapt(id, extra));

    // s01 empty query: the five most recent blocks, newest first, score null
    const s01 = await search("s01");
    assert.equal(s01.status, 200);
    assert.equal(s01.json.results.length, 5);
    const his = (s01.json.results as Result[]).map((x) => x.occurredAt!.hi);
    assert.deepEqual(his, [...his].sort((a, b) => b - a));
    assert.ok((s01.json.results as Result[]).every((x) => x.score === null && x.conversationId === "sess-01"));
    assert.equal(s01.json.hasMore, true);

    // s02 empty query + day window: only blocks intersecting the window
    const s02 = await search("s02");
    const lo = Date.parse("2026-09-01T00:00:00.000Z");
    const hi = Date.parse("2026-09-01T23:59:59.999Z");
    assert.ok(s02.json.results.length > 0);
    for (const x of s02.json.results as Result[]) assert.ok(x.occurredAt!.hi >= lo && x.occurredAt!.lo <= hi, x.blockId);

    // s03 only until: since is open, until is not taken as since
    const s03 = await search("s03");
    assert.equal(s03.status, 200);
    const until3 = Date.parse("2026-09-10T23:59:59.999Z");
    for (const x of s03.json.results as Result[]) assert.ok(x.occurredAt!.lo <= until3, x.blockId);

    // s04 offset: page 2 continues page 1 without overlap, same order key
    const page1 = await search("s04", { offset: 0, limit: 2 });
    const page2 = await search("s04", { offset: 2, limit: 2 });
    const ids1 = (page1.json.results as Result[]).map((x) => x.blockId);
    const ids2 = (page2.json.results as Result[]).map((x) => x.blockId);
    assert.ok(ids1.length > 0);
    assert.ok(ids2.every((id) => !ids1.includes(id)));
    if (ids2.length > 0) {
        assert.equal(page1.json.nextOffset, 2);
        assert.ok((page1.json.results as Result[]).at(-1)!.score! >= (page2.json.results as Result[])[0]!.score!);
    }
    const whole = await search("s04", { offset: 0, limit: 4 });
    assert.deepEqual((whole.json.results as Result[]).map((x) => x.blockId), [...ids1, ...ids2]);

    // s05 eight conversations are accepted; results stay inside them
    const s05 = await search("s05");
    assert.equal(s05.status, 200);
    const allowed = new Set(adapt("s05").conversationIds as string[]);
    assert.ok((s05.json.results as Result[]).every((x) => allowed.has(x.conversationId)));
    assert.equal(s05.json.perConversation.length, 8);

    // s06 nine → 400, not a silent cut
    const s06 = await search("s06");
    assert.equal(s06.status, 400);
    assert.equal(s06.json.error, "bad_request");

    // s07 unknown conversation → 200, state unknown_conversation, nothing listed
    const s07 = await search("s07");
    assert.equal(s07.status, 200);
    assert.deepEqual(s07.json.results, []);
    assert.deepEqual(s07.json.perConversation, [{ conversationId: "sess-does-not-exist", state: "unknown_conversation", blocks: 0, undated: 0 }]);

    // s08 empty room → no_blocks, no other room's blocks
    const s08 = await search("s08");
    assert.equal(s08.status, 200);
    assert.deepEqual(s08.json.results, []);
    assert.equal(s08.json.perConversation[0].state, "no_blocks");

    // s09 expand around m00010 (window 2) by ref, and the block that holds it
    const s09 = await call("POST", EXPAND, { conversationId: "sess-01", audience: "owner", ref: { start: "m00008", end: "m00012" } });
    assert.equal(s09.status, 200);
    assert.deepEqual(s09.json.messages.map((m: { ref: string }) => m.ref), ["m00008", "m00009", "m00010", "m00011", "m00012"]);
    assert.deepEqual(s09.json.missing, []);
    const lenient = await call("POST", EXPAND, { conversationId: "sess-01", audience: "owner", ref: { start: 8, end: 12 } });
    assert.deepEqual(lenient.json, s09.json, "plain integers are read as the same refs");
    const hold = (await search("s01", { query: "带划痕的陶土杯", limit: 5 })).json.results as Result[];
    for (const x of hold) {
        assert.match(x.ref.start, /^m\d{5,}$/);
        assert.match(x.ref.end, /^m\d{5,}$/);
    }
    const blk = hold.find((x) => refNum(x.ref.start) <= 10 && 10 <= refNum(x.ref.end));
    assert.ok(blk, "a block holds m00010");
    const s09b = await call("POST", EXPAND, { conversationId: "sess-01", audience: "owner", blockId: blk.blockId });
    assert.equal(s09b.json.messages[0].ref, blk.ref.start, "the same strings in search and expand");
    assert.ok(s09b.json.messages.some((m: { ref: string }) => m.ref === "m00010"));
    assert.ok(s09b.json.messages.every((m: { ref: string }) => refNum(m.ref) >= refNum(blk.ref.start) && refNum(m.ref) <= refNum(blk.ref.end)));

    // s10 merged across rooms: at most 5 in all, ranked by score, not by room
    const s10 = await search("s10");
    assert.equal(s10.status, 200);
    assert.ok(s10.json.results.length <= 5);
    const sc10 = (s10.json.results as Result[]).map((x) => x.score!);
    assert.deepEqual(sc10, [...sc10].sort((a, b) => b - a));

    // s11 a long sentence still finds the cup
    const s11 = await search("s11");
    assert.ok((s11.json.results as Result[]).some((x) => x.conversationId === "sess-01" && covers(x, [10])));

    // s12 near-negative + window: nothing at a hit's strength
    const s12 = await search("s12");
    assert.equal(s12.status, 200);
    assert.ok((s12.json.results as Result[]).every((x) => (x.score ?? 0) < MIN_SCORE));
});

test("determinism: the same request twice gives the same bytes", async () => {
    const body = { query: "相机", conversationIds: ["sess-01", "sess-04", "sess-18"], audience: "owner", limit: 10 };
    const a = await call("POST", SEARCH, body);
    const b = await call("POST", SEARCH, body);
    assert.deepEqual(a.json, b.json);
    assert.match(a.json.indexVersion, /^v1:[0-9a-f]{16}$/);
    assert.equal(a.json.indexState, "ready");
});
