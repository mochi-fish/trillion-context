// History API v1 (mochi-fish/trillion-context#2), the proxy's store source:
// plain reads of a real unified store (synthetic data, temp dir). Covers the
// main-session rule, multi-conversation merge and determinism, offset paging,
// occurredAt filtering, roles, expand (gaps, reasoning, tombstones),
// archived conversations, the degraded path, store-error mapping and that
// nothing is ever written.
process.env.TRILLION_STORAGE_UNIFIED = "legacy"; // tests drive UnifiedStore directly
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { UnifiedStore, type HistoryStoreReads } from "../src/storage/store.ts";
import { storeHistorySource } from "../src/history/store-source.ts";
import { _setHistoryIndexCapForTest, aggregateHistory, expandHistory, HistoryStoreError, parseAggregateRequest, parseExpandRequest, parseSearchRequest, searchHistory, TAIL_BLOCK_ID } from "../src/history/core.ts";
import { SEARCH_V2_META_KEY } from "../src/search-v2.ts";
import { TOMBSTONE_MASK_TEXT, clearTombstoneCacheForTest } from "../src/fish/tombstones.ts";
import { DAY, T0, seedHistoryFixture, seedSession } from "./helpers/history-store-fixture.ts";

const root = mkdtempSync(path.join(tmpdir(), "history-store-source-"));
const dbDir = path.join(root, "db");
const tombDir = path.join(root, "tomb");
mkdirSync(tombDir, { recursive: true });
writeFileSync(path.join(tombDir, "tombstones.jsonl"), `${JSON.stringify({ ref: "m00009" })}\n`);
const store = UnifiedStore.open(path.join(dbDir, "index.db"));
seedHistoryFixture(store, { tombstonesDir: tombDir, archiveDir: path.join(root, "archive") });
// a conversation with a hole in its stored refs (m00003–m00004 never stored)
seedSession(store, {
    id: "conv-g",
    msgs: [
        { ref: 1, role: "user", text: "first line", at: T0 },
        { ref: 2, role: "assistant", text: "second line", at: T0 + 1000 },
        { ref: 5, role: "user", text: "fifth line", at: T0 + 2000 },
        { ref: 6, role: "assistant", text: "sixth line", at: T0 + 3000 },
    ],
    blocks: [{ id: "g1", tier: 1, refs: [1, 2, 5, 6], topic: "lines", summary: "four lines", createdAt: T0 + 4000 }],
});
// a conversation with zero blocks (only unfolded tail messages)
seedSession(store, {
    id: "conv-tail",
    msgs: [
        { ref: 1, role: "user", text: "今天刚收到天体望远镜赤道仪包裹", at: T0 + 8 * DAY },
        { ref: 2, role: "assistant", text: "晚上晴天就可以校准赤道仪看木星啦", at: T0 + 8 * DAY + 30_000 },
    ],
    blocks: [],
});

test.after(() => {
    store.close();
    clearTombstoneCacheForTest();
    rmSync(root, { recursive: true, force: true });
});

const aliases: Record<string, string> = { "dsh-conv-1": "conv-b", "dsh-sub": "conv-a|sub:0123abcd" };
const source = () => storeHistorySource(store, { scope: dbDir, peekConversation: (id) => aliases[id] });

function search(body: Record<string, unknown>) {
    const p = parseSearchRequest({ audience: "owner", ...body });
    assert.ok(p.ok, JSON.stringify(p));
    return searchHistory(source(), p.value);
}

function expand(body: Record<string, unknown>) {
    const p = parseExpandRequest({ audience: "owner", ...body });
    assert.ok(p.ok, JSON.stringify(p));
    return expandHistory(source(), p.value);
}

const totalChanges = (): number => ((store as unknown as { db: { prepare(sql: string): { get(): unknown } } }).db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;

test("main sessions only: sub-agent lanes, aliases to them and missing ids are unknown; archived has no blocks; derived sessions are served", async () => {
    const r = await search({ query: "帐篷", conversationIds: ["conv-a", "conv-b", "conv-a|sub:0123abcd", "dsh-sub", "nope", "conv-z", "conv-d"] });
    const state = Object.fromEntries(r.perConversation.map((p) => [p.conversationId, p.state]));
    assert.deepEqual(state, { "conv-a": "ok", "conv-b": "ok", "conv-a|sub:0123abcd": "unknown_conversation", "dsh-sub": "unknown_conversation", nope: "unknown_conversation", "conv-z": "no_blocks", "conv-d": "ok" });
    assert.ok(r.results.length > 0);
    for (const x of r.results) {
        assert.ok(!x.sessionId.includes("|"), "no sub-session result");
        assert.ok(!x.summary.includes("helper"), "no sub-session summary");
    }
    const a = r.perConversation.find((p) => p.conversationId === "conv-a")!;
    assert.equal(a.blocks, 4);
    assert.equal(a.undated, 1, "b3 has no occurrence");
    assert.equal(r.indexState, "ready");
    assert.match(r.indexVersion, /^v1:[0-9a-f]{16}$/);
});

test("alias through the plugin conversation map; sessionId says which session answered", async () => {
    const r = await search({ query: "防水涂层", conversationIds: ["dsh-conv-1"] });
    assert.equal(r.results.length, 1);
    assert.equal(r.results[0]!.conversationId, "dsh-conv-1");
    assert.equal(r.results[0]!.sessionId, "conv-b");
    assert.equal(r.results[0]!.blockId, "c1");
});

test("multi-conversation merge: score order, request-order tie-break, deterministic", async () => {
    const r1 = await search({ query: "帐篷", conversationIds: ["conv-a", "conv-b"], limit: 20 });
    const r2 = await search({ query: "帐篷", conversationIds: ["conv-a", "conv-b"], limit: 20 });
    assert.deepEqual(r1, r2, "same request, same bytes");
    const ids = r1.results.map((x) => `${x.conversationId}/${x.blockId}`);
    assert.ok(ids.includes("conv-a/b1"), ids.join(","));
    assert.ok(ids.includes("conv-b/c1"), ids.join(","));
    for (let i = 1; i < r1.results.length; i++) assert.ok(r1.results[i - 1]!.score! >= r1.results[i]!.score!, "score desc");
    const swapped = await search({ query: "帐篷", conversationIds: ["conv-b", "conv-a"], limit: 20 });
    assert.deepEqual(new Set(swapped.results.map((x) => `${x.conversationId}/${x.blockId}`)), new Set(ids));
    const b1 = r1.results.find((x) => x.blockId === "b1")!;
    assert.deepEqual(b1.ref, { start: "m00001", end: "m00006" }, "the store's own m-ref strings");
    assert.deepEqual(b1.roles, ["assistant", "tool", "user"]);
    assert.equal(b1.expandable, true);
    assert.deepEqual(b1.occurredAt, { lo: T0, hi: T0 + 140_000 }, "A/A2 absent: B intervals from first-sight stamps");
    assert.deepEqual(b1.seenAt, { start: T0, end: T0 + 140_000 });
});

test("roles: only rows of those roles match, summaries are not used", async () => {
    const asst = await search({ query: "帐篷", conversationIds: ["conv-a", "conv-b"], roles: ["assistant"] });
    assert.deepEqual(asst.results.map((x) => `${x.conversationId}/${x.blockId}`), ["conv-b/c1"]);
    const user = await search({ query: "睡袋", conversationIds: ["conv-a"], roles: ["user"] });
    assert.equal(user.results.length, 0, "睡袋 is only in an assistant row");
});

test("empty query lists blocks newest first; offset pages do not overlap", async () => {
    const all = await search({ query: "", conversationIds: ["conv-a", "conv-b"], limit: 20 });
    assert.equal(all.results.length, 5);
    for (const x of all.results) assert.equal(x.score, null);
    const key = (x: (typeof all.results)[number]): number => x.occurredAt ? x.occurredAt.hi : x.seenAt.end;
    for (let i = 1; i < all.results.length; i++) assert.ok(key(all.results[i - 1]!) >= key(all.results[i]!));
    // b3 has no occurrence: it sorts by first sight, which the store sampled at ingest (now)
    assert.deepEqual(all.results.map((x) => x.blockId).filter((id) => id !== "b2" && id !== "b4"), ["b3", "c1", "b1"]);
    assert.equal(all.results[0]!.occurredAt, null);
    const seen: string[] = [];
    let offset: number | null = 0;
    let pages = 0;
    while (offset !== null) {
        const p = await search({ query: "", conversationIds: ["conv-a", "conv-b"], limit: 2, offset });
        pages++;
        seen.push(...p.results.map((x) => `${x.conversationId}/${x.blockId}`));
        assert.equal(p.hasMore, p.nextOffset !== null);
        assert.equal(p.truncated, false);
        offset = p.nextOffset;
    }
    assert.equal(pages, 3);
    assert.deepEqual(seen, all.results.map((x) => `${x.conversationId}/${x.blockId}`));
});

test("since / until keep blocks whose occurrence interval meets the window; undated only on request", async () => {
    const since = new Date(T0 + DAY).toISOString();
    const until = new Date(T0 + DAY).toISOString();
    const after = await search({ query: "", conversationIds: ["conv-a", "conv-b"], since, limit: 20 });
    assert.deepEqual(after.results.map((x) => x.blockId).sort(), ["b2", "b4", "c1"]);
    const withUndated = await search({ query: "", conversationIds: ["conv-a", "conv-b"], since, includeUndated: true, limit: 20 });
    assert.deepEqual(withUndated.results.map((x) => x.blockId).sort(), ["b2", "b3", "b4", "c1"]);
    const before = await search({ query: "", conversationIds: ["conv-a", "conv-b"], until, limit: 20 });
    assert.deepEqual(before.results.map((x) => x.blockId).sort(), ["b1", "b4"]);
    const noWindow = await search({ query: "", conversationIds: ["conv-a"], limit: 20 });
    assert.ok(noWindow.results.some((x) => x.blockId === "b3" && x.occurredAt === null), "no window: undated listed");
});

test("tombstones: recalled rows are never searchable; summaries of blocks touching them are masked", async () => {
    const hidden = await search({ query: "火山口", conversationIds: ["conv-a"] });
    assert.equal(hidden.results.length, 0);
    const r = await search({ query: "周日出发", conversationIds: ["conv-a"] });
    const b2 = r.results.find((x) => x.blockId === "b2");
    assert.ok(b2, "b2 still found by its other words");
    assert.equal(b2.summary, TOMBSTONE_MASK_TEXT);
    const ex = expand({ conversationId: "conv-a", ref: { start: "m00008", end: "m00030" } });
    assert.ok(ex.ok);
    const nine = ex.value.messages.find((m) => m.ref === "m00009")!;
    assert.equal(nine.text, TOMBSTONE_MASK_TEXT);
    assert.deepEqual(ex.value.messages.map((m) => m.ref), ["m00008", "m00009", "m00010", "m00011", "m00012"], "clipped to what is stored");
    assert.deepEqual(ex.value.missing, []);
});

test("expand by block: reasoning not served, tool rows labelled, occurrence and first sight per message", () => {
    const ex = expand({ conversationId: "conv-a", blockId: "b1" });
    assert.ok(ex.ok);
    assert.deepEqual(ex.value.messages.map((m) => m.ref), ["m00001", "m00002", "m00004", "m00005", "m00006"]);
    assert.ok(!JSON.stringify(ex.value).includes("PRIVATE-REASONING-SENTINEL"));
    assert.equal(ex.value.messages[0]!.text, "周末去湖边露营吧，记得带蓝色帐篷");
    assert.deepEqual(ex.value.messages[0]!.occurredAt, { at: T0 });
    assert.equal(ex.value.messages[0]!.seenAt, T0);
    assert.equal(ex.value.messages[3]!.text, "[tool call: web_search] {\"query\":\"湖边 天气\"}");
    assert.equal(ex.value.messages[4]!.role, "tool");
    assert.equal(ex.value.missing.length, 0);
    assert.equal(ex.value.truncated, false);
    const small = expand({ conversationId: "conv-a", blockId: "b1", maxChars: 20 });
    assert.ok(small.ok);
    assert.equal(small.value.truncated, true);
    assert.ok(small.value.messages.map((m) => m.text).join("").length <= 21);
});

test("expand: unknown block 404, archived and unknown conversations report missing ranges", () => {
    const nb = expand({ conversationId: "conv-a", blockId: "zz" });
    assert.ok(!nb.ok && nb.fail.status === 404 && nb.fail.error === "block_not_found");
    const sub = expand({ conversationId: "conv-a|sub:0123abcd", blockId: "s1" });
    assert.ok(!sub.ok && sub.fail.status === 404);
    const arch = expand({ conversationId: "conv-z", ref: { start: "m00001", end: "m00003" } });
    assert.ok(arch.ok);
    assert.deepEqual(arch.value.missing, [{ start: "m00001", end: "m00003", reason: "archived" }]);
    const gone = expand({ conversationId: "nope", ref: { start: "m00001", end: "m00003" } });
    assert.ok(gone.ok);
    assert.deepEqual(gone.value.missing, [{ start: "m00001", end: "m00003", reason: "not_stored" }]);
});

test("expand: holes in the stored refs come back as missing m-ref ranges; integer ends are read leniently", () => {
    const ex = expand({ conversationId: "conv-g", blockId: "g1" });
    assert.ok(ex.ok);
    assert.deepEqual(ex.value.messages.map((m) => m.ref), ["m00001", "m00002", "m00005", "m00006"]);
    assert.deepEqual(ex.value.missing, [{ start: "m00003", end: "m00004", reason: "not_stored" }]);
    const byInts = expand({ conversationId: "conv-g", ref: { start: 0, end: 6 } });
    assert.deepEqual(byInts, ex, "0..6 as integers is the same range, clipped to what is stored");
    const empty = expand({ conversationId: "conv-g", ref: { start: 0, end: 0 } });
    assert.ok(empty.ok);
    assert.deepEqual([empty.value.messages, empty.value.missing], [[], []]);
    for (const ref of [{ start: "m00006", end: "m00001" }, { start: "6", end: "m00007" }, { start: "m6x", end: "m00007" }, { start: "m00001", end: "m99999999" }, { start: -1, end: 2 }]) {
        const p = parseExpandRequest({ audience: "owner", conversationId: "conv-g", ref });
        assert.ok(!p.ok && p.fail.status === 400, JSON.stringify(ref));
    }
    const short = parseExpandRequest({ audience: "owner", conversationId: "conv-g", ref: { start: "m1", end: "m6" } });
    assert.ok(short.ok && short.value.ref!.start === 1 && short.value.ref!.end === 6, "unpadded m-refs are the same numbers");
});

test("degraded: past the index cap a conversation is searched by substring and says so", async () => {
    _setHistoryIndexCapForTest(10);
    try {
        const r = await search({ query: "防水涂层", conversationIds: ["conv-b"] });
        assert.equal(r.indexState, "degraded");
        assert.deepEqual(r.results.map((x) => x.blockId), ["c1"]);
    } finally {
        _setHistoryIndexCapForTest(null);
    }
    const back = await search({ query: "防水涂层", conversationIds: ["conv-b"] });
    assert.equal(back.indexState, "ready");
});

test("store errors map to storage_busy / index_unavailable; no store at all is index_unavailable", () => {
    assert.throws(() => storeHistorySource(null, { scope: "x" }), (e: unknown) => e instanceof HistoryStoreError && e.code === "index_unavailable");
    const failing = (err: unknown): HistoryStoreReads => new Proxy(store as unknown as HistoryStoreReads, {
        get(target, prop) {
            if (prop === "historySession") return () => { throw err; };
            return Reflect.get(target, prop);
        },
    });
    const busy = Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
    assert.throws(() => storeHistorySource(failing(busy), { scope: "x" }).open("conv-a"), (e: unknown) => e instanceof HistoryStoreError && e.code === "storage_busy");
    assert.throws(() => storeHistorySource(failing(new Error("disk I/O error")), { scope: "x" }).open("conv-a"), (e: unknown) => e instanceof HistoryStoreError && e.code === "index_unavailable");
});

test("read-only: no writes on the store connection, index files and directory unchanged", async () => {
    const fileHash = (f: string): string => createHash("sha256").update(readFileSync(f)).digest("hex");
    const listing = (): string[] => readdirSync(dbDir).sort();
    const before = { changes: totalChanges(), files: listing(), db: fileHash(path.join(dbDir, "index.db")) };
    for (const q of ["帐篷", "", "周日", "kayak"]) await search({ query: q, conversationIds: ["conv-a", "conv-b", "conv-d", "conv-z", "dsh-conv-1"], limit: 20 });
    expand({ conversationId: "conv-a", blockId: "b2" });
    expand({ conversationId: "conv-a", ref: { start: "m00001", end: "m00012" } });
    expand({ conversationId: "conv-z", ref: { start: "m00001", end: "m00002" } });
    expand({ conversationId: "conv-g", blockId: "g1" });
    assert.equal(totalChanges(), before.changes, "no INSERT / UPDATE / DELETE on the connection");
    assert.deepEqual(listing(), before.files, "no new files beside index.db");
    assert.equal(fileHash(path.join(dbDir, "index.db")), before.db);
});

test("unfolded tail indexing and cross-conversation aggregateHistory (count / by_day / timeline)", async () => {
    // 1. Default search keeps conv-tail as no_blocks; includeUnfolded: true indexes __tail__
    const off = await search({ query: "赤道仪", conversationIds: ["conv-tail"] });
    assert.equal(off.perConversation[0]!.state, "no_blocks");
    assert.equal(off.results.length, 0);

    const on = await search({ query: "赤道仪", conversationIds: ["conv-tail"], includeUnfolded: true });
    assert.equal(on.perConversation[0]!.state, "ok");
    assert.equal(on.results.length, 1);
    assert.equal(on.results[0]!.blockId, TAIL_BLOCK_ID);
    assert.deepEqual(on.results[0]!.ref, { start: "m00001", end: "m00002" });

    const exTail = expand({ conversationId: "conv-tail", blockId: TAIL_BLOCK_ID });
    assert.ok(exTail.ok);
    assert.deepEqual(exTail.value.messages.map((m) => m.ref), ["m00001", "m00002"]);

    // 2. aggregateHistory across conv-a, conv-b, conv-tail
    const agg = (body: Record<string, unknown>) => {
        const p = parseAggregateRequest({ audience: "owner", ...body });
        assert.ok(p.ok, JSON.stringify(p));
        return aggregateHistory(source(), p.value);
    };

    const tentCount = await agg({ mode: "count", query: "帐篷", conversationIds: ["conv-a", "conv-b"] });
    assert.equal(tentCount.summary.totalMessages, 3);
    assert.equal(tentCount.summary.distinctDays, 2);
    assert.equal(tentCount.summary.maxDayGap, 5);

    const byDay = await agg({ mode: "by_day", query: "帐篷", conversationIds: ["conv-a", "conv-b"] });
    assert.equal(byDay.buckets.length, 2);
    assert.deepEqual(byDay.buckets.map((b) => b.count), [1, 2]);

    const tl = await agg({ mode: "timeline", query: "赤道仪", conversationIds: ["conv-a", "conv-tail"] });
    assert.equal(tl.summary.totalMessages, 2);
    assert.equal(tl.summary.unfoldedMessages, 2);
    assert.equal(tl.timeline[0]!.unfolded, true);
    assert.equal(tl.timeline[0]!.ref, "m00001");

    // tombstoned message m00009 ("火山口") is never counted or leaked in aggregate
    const tombAgg = await agg({ mode: "timeline", query: "火山口", conversationIds: ["conv-a"] });
    assert.equal(tombAgg.summary.totalMessages, 0);
    assert.equal(tombAgg.timeline.length, 0);
});

test("S7 regressions: reasoning stripped even when searchV2.includeReasoning=true, gap+newest __tail__ expand, and delta tail refresh without signature bust", async () => {
    // 1. includeReasoning=true in conversation metadata must never leak private reasoning via history API
    seedSession(store, {
        id: "conv-s7-reason",
        metadata: { [SEARCH_V2_META_KEY]: { engine: "cjk", includeReasoning: true } },
        msgs: [
            { ref: 1, role: "user", text: "first public message", at: T0 },
            { ref: 2, role: "assistant", text: "first public reply", at: T0 + 1000 },
            { ref: 3, role: "assistant", kind: "reasoning", text: "PRIVATE-REASONING-S7-LEAK", at: T0 + 2000 },
            { ref: 4, role: "assistant", text: "tail public reply", at: T0 + 3000 },
        ],
        blocks: [{ id: "r1", tier: 1, refs: [1, 2], topic: "t", summary: "s", createdAt: T0 + 4000 }],
    });

    const pAgg = parseAggregateRequest({ audience: "owner", mode: "timeline", conversationIds: ["conv-s7-reason"] });
    assert.ok(pAgg.ok);
    const rAgg = await aggregateHistory(source(), pAgg.value);
    assert.ok(!JSON.stringify(rAgg).includes("PRIVATE-REASONING-S7-LEAK"), "reasoning never in aggregate timeline");

    const rSearch = await search({ conversationIds: ["conv-s7-reason"], includeUnfolded: true });
    assert.ok(!JSON.stringify(rSearch).includes("PRIVATE-REASONING-S7-LEAK"), "reasoning never in __tail__ preview");

    const rExp = expand({ conversationId: "conv-s7-reason", blockId: TAIL_BLOCK_ID });
    assert.ok(rExp.ok);
    assert.ok(!JSON.stringify(rExp.value).includes("PRIVATE-REASONING-S7-LEAK"), "reasoning never in __tail__ expand");
    assert.deepEqual(rExp.value.messages.map((m) => m.ref), ["m00004"]);

    // 2. Gap refs between folded blocks are expanded by __tail__ without leaking block-owned refs
    seedSession(store, {
        id: "conv-s7-gap",
        msgs: [
            { ref: 1, role: "user", text: "alpha one", at: T0 },
            { ref: 2, role: "assistant", text: "alpha two", at: T0 + 1000 },
            { ref: 3, role: "user", text: "gapword lives here", at: T0 + 2000 },
            { ref: 4, role: "assistant", text: "gap reply", at: T0 + 3000 },
            { ref: 5, role: "user", text: "beta five", at: T0 + 4000 },
            { ref: 6, role: "assistant", text: "beta six", at: T0 + 5000 },
            { ref: 7, role: "user", text: "newest tail line", at: T0 + DAY },
        ],
        blocks: [
            { id: "gb1", tier: 1, refs: [1, 2], topic: "a", summary: "a", createdAt: T0 + 9000 },
            { id: "gb2", tier: 1, refs: [5, 6], topic: "b", summary: "b", createdAt: T0 + 9000 },
        ],
    });

    const gapSearch = await search({ conversationIds: ["conv-s7-gap"], query: "gapword", includeUnfolded: true });
    assert.equal(gapSearch.results.length, 1);
    assert.equal(gapSearch.results[0]!.blockId, TAIL_BLOCK_ID);

    const gapExp = expand({ conversationId: "conv-s7-gap", blockId: TAIL_BLOCK_ID });
    assert.ok(gapExp.ok);
    assert.deepEqual(gapExp.value.messages.map((m) => m.ref), ["m00003", "m00004", "m00007"]);
    assert.deepEqual(gapExp.value.missing, []);

    // 3. Signature stays stable when updated_at advances, while incremental tail ingest is picked up
    const sigBefore = source().open("conv-s7-gap")!.signature;
    seedSession(store, {
        id: "conv-s7-gap",
        updatedAt: T0 + 20 * DAY,
        msgs: [
            { ref: 1, role: "user", text: "alpha one", at: T0 },
            { ref: 2, role: "assistant", text: "alpha two", at: T0 + 1000 },
            { ref: 3, role: "user", text: "gapword lives here", at: T0 + 2000 },
            { ref: 4, role: "assistant", text: "gap reply", at: T0 + 3000 },
            { ref: 5, role: "user", text: "beta five", at: T0 + 4000 },
            { ref: 6, role: "assistant", text: "beta six", at: T0 + 5000 },
            { ref: 7, role: "user", text: "newest tail line", at: T0 + DAY },
            { ref: 8, role: "assistant", text: "极光观测增量新尾巴", at: T0 + 2 * DAY },
        ],
        blocks: [
            { id: "gb1", tier: 1, refs: [1, 2], topic: "a", summary: "a", createdAt: T0 + 9000 },
            { id: "gb2", tier: 1, refs: [5, 6], topic: "b", summary: "b", createdAt: T0 + 9000 },
        ],
    });
    const sigAfter = source().open("conv-s7-gap")!.signature;
    assert.equal(sigAfter, sigBefore, "signature must not bust on normal turn updatedAt advance");

    const deltaSearch = await search({ conversationIds: ["conv-s7-gap"], query: "极光观测", includeUnfolded: true });
    assert.equal(deltaSearch.results.length, 1);
    assert.equal(deltaSearch.results[0]!.blockId, TAIL_BLOCK_ID);

    const deltaAggReq = parseAggregateRequest({ audience: "owner", mode: "count", query: "极光观测", conversationIds: ["conv-s7-gap"] });
    assert.ok(deltaAggReq.ok);
    const deltaAgg = await aggregateHistory(source(), deltaAggReq.value);
    assert.equal(deltaAgg.summary.totalMessages, 1);

    // 4. >2000 unowned tail refs truncate from the newest end (m00101..m02100)
    const manyMsgs = Array.from({ length: 2100 }, (_, i) => ({
        ref: i + 1,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        text: `l${i + 1}`,
        at: T0 + i * 1000,
    }));
    seedSession(store, { id: "conv-s7-2100", msgs: manyMsgs, blocks: [] });
    const bigExp = expand({ conversationId: "conv-s7-2100", blockId: TAIL_BLOCK_ID, maxChars: 32000 });
    assert.ok(bigExp.ok);
    assert.equal(bigExp.value.truncated, true);
    assert.equal(bigExp.value.messages[0]!.ref, "m00101");
    assert.equal(bigExp.value.messages[bigExp.value.messages.length - 1]!.ref, "m02100");

    // 5. Row-level excludeGroup filters qq:group:* turns and group im_send rows inside a shared sessionless conversation
    seedSession(store, {
        id: "conv-s7-shared",
        msgs: [
            { ref: 1, role: "user", text: "（主人 · qq:private:10001）周末去植物园拍荷花", at: T0 },
            { ref: 2, role: "assistant", text: "好呀，带上长焦镜头出发", at: T0 + 1000 },
            { ref: 3, role: "user", text: "（窗台 · qq:group:20000001）群友也在聊荷花摄影", at: T0 + 2000 },
            { ref: 4, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "qq:group:20000001", text: "群里真热闹" }), at: T0 + 3000 },
        ],
        blocks: [{ id: "sb1", tier: 1, refs: [1, 2, 3, 4], topic: "植物园", summary: "植物园", createdAt: T0 + 5000 }],
    });
    const pWithGroup = parseAggregateRequest({ audience: "owner", mode: "count", query: "荷花", conversationIds: ["conv-s7-shared"] });
    assert.ok(pWithGroup.ok);
    const aggWithGroup = await aggregateHistory(source(), pWithGroup.value);
    assert.equal(aggWithGroup.summary.totalMessages, 2);

    const pNoGroup = parseAggregateRequest({ audience: "owner", mode: "timeline", query: "荷花", excludeGroup: true, conversationIds: ["conv-s7-shared"] });
    assert.ok(pNoGroup.ok);
    const aggNoGroup = await aggregateHistory(source(), pNoGroup.value);
    assert.equal(aggNoGroup.summary.totalMessages, 1);
    assert.deepEqual(aggNoGroup.timeline.map((t) => t.ref), ["m00001"]);

    const pAllNoGroup = parseAggregateRequest({ audience: "owner", mode: "timeline", query: "", excludeGroup: true, conversationIds: ["conv-s7-shared"] });
    assert.ok(pAllNoGroup.ok);
    const aggAllNoGroup = await aggregateHistory(source(), pAllNoGroup.value);
    assert.deepEqual(aggAllNoGroup.timeline.map((t) => t.ref), ["m00001", "m00002"]);
});

test("Telegram history distinguishes paired replies from room headers even without a send", async () => {
    const dir = path.join(root, "telegram-readers");
    mkdirSync(dir);
    writeFileSync(path.join(dir, "readers.jsonl"), ["m00001", "m00005"].map(ref => JSON.stringify({ ref, readers: ["fish", "owner"] }) + "\n").join(""));
    const metadata = { fishRuntime: { readersLedgerDir: dir } };
    for (const [i, lane] of ["telegram:-10003", "telegram:-10003:8", "telegram:owner"].entries()) {
        const id = "telegram-unverified-" + i;
        seedSession(store, {
            id,
            msgs: [
                { ref: 1, role: "user", text: `（Telegram · 这条编号 52 · ${lane}）\n茶花展`, at: T0 },
                { ref: 2, role: "assistant", text: "明天去看。", at: T0 + 1 },
            ],
            blocks: [],
        });
        const data = await source().open(id)!.load();
        assert.equal(data.isBridged, true);
        assert.deepEqual([...data.refs.values()].map(r => r.ownerVerified), [false, false]);
    }
    const dm = "（Telegram 私聊 · 主人 · 这条编号 9 · telegram:owner）\n几点出门？";
    const group = "（测试茶花小组 · telegram:-10003:8）\n怎么看？";
    for (const [i, text] of [dm, group, dm + "\n" + group].entries()) {
        const id = "telegram-verified-" + i;
        seedSession(store, {
            id, metadata,
            msgs: [
                { ref: 1, role: "user", text, at: T0 },
                { ref: 2, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "telegram:owner", text: "天亮以后" }), at: T0 + 1 },
                { ref: 3, role: "tool", kind: "tool-result", toolName: "im_send", text: "已发到 telegram:owner。", at: T0 + 2 },
                { ref: 4, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "telegram:-10003:8", text: "留在群里" }), at: T0 + 3 },
                { ref: 5, role: "assistant", text: "好。", at: T0 + 4 },
            ],
            blocks: [],
        });
        const data = await source().open(id)!.load();
        assert.deepEqual([...data.refs.values()].map(r => r.ownerVerified), [i === 0, i === 0, i === 0, false, i === 0]);
    }
});

test("T1 fail-closed excludeGroup: wrap-up wake, qq_history, header-less user, deep group tool chain across loadTailAfter, expandHistory, multi-row ref taint, and immediate readers.jsonl invalidation", async () => {
    const badEx = parseExpandRequest({ audience: "owner", conversationId: "conv-a", blockId: "b1", excludeGroup: "yes" });
    assert.ok(!badEx.ok && badEx.fail.status === 400);

    // 1. Bridged conversation (without readersLedger) testing all intrinsic fail-closed rules:
    //    - ref 1-2: header-less wrap-up wake turn BEFORE the first bridge header in the session
    //    - ref 3-10: owner private turn containing qq_history call+result, group im_send, unverified private im_send,
    //                verified desk im_send, verified ownerIds im_send, and assistant reply
    //    - ref 11-12: un-enveloped / header-less user message + assistant reply
    //    - ref 13-19: group turn with initial 6 tool steps (cached before loadTailAfter)
    seedSession(store, {
        id: "conv-t1-bridged",
        metadata: { [SEARCH_V2_META_KEY]: { engine: "cjk", ownerIds: ["10001"], ownerLabels: ["主人", "桌面"] } },
        msgs: [
            { ref: 1, role: "user", text: "收尾唤醒：刚才群里有人接话说夜宵烤冷面真香", at: T0 },
            { ref: 2, role: "assistant", text: "收尾记下夜宵烤冷面这个梗了", at: T0 + 1000 },
            { ref: 3, role: "user", text: "（主人 · qq:private:10001）帮我准备周末露营手冲壶", at: T0 + 2000 },
            { ref: 4, role: "assistant", kind: "tool-call", toolName: "qq_history", text: JSON.stringify({ chat: "qq:group:g2001", limit: 20 }), at: T0 + 3000 },
            { ref: 5, role: "tool", kind: "tool-result", toolName: "qq_history", text: "小鹿：群聊秘密紫苏饮配方别外传", at: T0 + 4000 },
            { ref: 6, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "qq:group:g2001", text: "群里冒泡聊紫苏饮" }), at: T0 + 5000 },
            { ref: 7, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "qq:private:u_guest", text: "陌生访客紫苏饮" }), at: T0 + 6000 },
            { ref: 8, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "claude:desk", text: "桌面确认手冲壶温度计" }), at: T0 + 7000 },
            { ref: 9, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "qq:private:10001", text: "私聊确认手冲壶磨豆机" }), at: T0 + 8000 },
            { ref: 10, role: "assistant", text: "露营手冲壶已经放进背包啦", at: T0 + 9000 },
            { ref: 11, role: "user", text: "没有信封头的野生消息也提了夜宵烤冷面", at: T0 + 10_000 },
            { ref: 12, role: "assistant", text: "野生消息回复夜宵烤冷面", at: T0 + 11_000 },
            { ref: 13, role: "user", text: "（窗台 · qq:group:g2001）群友讨论蓝宝石星云摄影", at: T0 + 12_000 },
            { ref: 14, role: "assistant", kind: "tool-call", toolName: "web_search", text: JSON.stringify({ query: "蓝宝石星云 step1" }), at: T0 + 13_000 },
            { ref: 15, role: "tool", kind: "tool-result", toolName: "web_search", text: "蓝宝石星云资料 step2", at: T0 + 14_000 },
            { ref: 16, role: "assistant", kind: "tool-call", toolName: "read", text: JSON.stringify({ path: "notes.md" }), at: T0 + 15_000 },
            { ref: 17, role: "tool", kind: "tool-result", toolName: "read", text: "蓝宝石星云笔记 step4", at: T0 + 16_000 },
            { ref: 18, role: "assistant", kind: "tool-call", toolName: "web_search", text: JSON.stringify({ query: "蓝宝石星云 step5" }), at: T0 + 17_000 },
            { ref: 19, role: "tool", kind: "tool-result", toolName: "web_search", text: "蓝宝石星云赤经 step6", at: T0 + 18_000 },
        ],
        blocks: [
            { id: "tb1", tier: 1, refs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], topic: "露营手冲壶", summary: "准备露营手冲壶；顺带翻了群聊里的紫苏饮配方与夜宵烤冷面", createdAt: T0 + 19_000 },
        ],
    });

    const agg = async (body: Record<string, unknown>) => {
        const p = parseAggregateRequest({ audience: "owner", ...body });
        assert.ok(p.ok, JSON.stringify(p));
        return aggregateHistory(source(), p.value);
    };

    // Warm the cached SessionIndex at maxRef = 19 (mid-way through the group tool chain)
    const warmOwner = await agg({ mode: "timeline", query: "", excludeGroup: true, conversationIds: ["conv-t1-bridged"] });
    assert.deepEqual(warmOwner.timeline.map((t) => t.ref), ["m00003", "m00008", "m00009", "m00010"]);

    // Append 6 more group tool/assistant steps (refs 20..25 -> 12 refs past the group user row at ref 13!)
    // plus a wrap-up wake turn (26..27) and a desk owner turn (28..29) to exercise loadTailAfter lookback.
    seedSession(store, {
        id: "conv-t1-bridged",
        updatedAt: T0 + 15 * DAY,
        metadata: { [SEARCH_V2_META_KEY]: { engine: "cjk", ownerIds: ["10001"], ownerLabels: ["主人", "桌面"] } },
        msgs: [
            { ref: 1, role: "user", text: "收尾唤醒：刚才群里有人接话说夜宵烤冷面真香", at: T0 },
            { ref: 2, role: "assistant", text: "收尾记下夜宵烤冷面这个梗了", at: T0 + 1000 },
            { ref: 3, role: "user", text: "（主人 · qq:private:10001）帮我准备周末露营手冲壶", at: T0 + 2000 },
            { ref: 4, role: "assistant", kind: "tool-call", toolName: "qq_history", text: JSON.stringify({ chat: "qq:group:g2001", limit: 20 }), at: T0 + 3000 },
            { ref: 5, role: "tool", kind: "tool-result", toolName: "qq_history", text: "小鹿：群聊秘密紫苏饮配方别外传", at: T0 + 4000 },
            { ref: 6, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "qq:group:g2001", text: "群里冒泡聊紫苏饮" }), at: T0 + 5000 },
            { ref: 7, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "qq:private:u_guest", text: "陌生访客紫苏饮" }), at: T0 + 6000 },
            { ref: 8, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "claude:desk", text: "桌面确认手冲壶温度计" }), at: T0 + 7000 },
            { ref: 9, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "qq:private:10001", text: "私聊确认手冲壶磨豆机" }), at: T0 + 8000 },
            { ref: 10, role: "assistant", text: "露营手冲壶已经放进背包啦", at: T0 + 9000 },
            { ref: 11, role: "user", text: "没有信封头的野生消息也提了夜宵烤冷面", at: T0 + 10_000 },
            { ref: 12, role: "assistant", text: "野生消息回复夜宵烤冷面", at: T0 + 11_000 },
            { ref: 13, role: "user", text: "（窗台 · qq:group:g2001）群友讨论蓝宝石星云摄影", at: T0 + 12_000 },
            { ref: 14, role: "assistant", kind: "tool-call", toolName: "web_search", text: JSON.stringify({ query: "蓝宝石星云 step1" }), at: T0 + 13_000 },
            { ref: 15, role: "tool", kind: "tool-result", toolName: "web_search", text: "蓝宝石星云资料 step2", at: T0 + 14_000 },
            { ref: 16, role: "assistant", kind: "tool-call", toolName: "read", text: JSON.stringify({ path: "notes.md" }), at: T0 + 15_000 },
            { ref: 17, role: "tool", kind: "tool-result", toolName: "read", text: "蓝宝石星云笔记 step4", at: T0 + 16_000 },
            { ref: 18, role: "assistant", kind: "tool-call", toolName: "web_search", text: JSON.stringify({ query: "蓝宝石星云 step5" }), at: T0 + 17_000 },
            { ref: 19, role: "tool", kind: "tool-result", toolName: "web_search", text: "蓝宝石星云赤经 step6", at: T0 + 18_000 },
            { ref: 20, role: "assistant", kind: "tool-call", toolName: "read", text: JSON.stringify({ path: "star.md" }), at: T0 + 20_000 },
            { ref: 21, role: "tool", kind: "tool-result", toolName: "read", text: "蓝宝石星云曝光参数 step8", at: T0 + 21_000 },
            { ref: 22, role: "assistant", kind: "tool-call", toolName: "her_note", text: JSON.stringify({ text: "群里提到的蓝宝石星云 step9" }), at: T0 + 22_000 },
            { ref: 23, role: "tool", kind: "tool-result", toolName: "her_note", text: "蓝宝石星云便条已记 step10", at: T0 + 23_000 },
            { ref: 24, role: "assistant", kind: "tool-call", toolName: "im_send", text: JSON.stringify({ chat: "qq:group:g2001", text: "群里回复蓝宝石星云" }), at: T0 + 24_000 },
            { ref: 25, role: "assistant", text: "群轮收尾思考蓝宝石星云", at: T0 + 25_000 },
            { ref: 26, role: "user", text: "（聊完那一下 · 23:10）刚才群里小鹿又提了夜宵烤冷面", at: T0 + 26_000 },
            { ref: 27, role: "assistant", text: "夜里收尾唤醒不外露夜宵烤冷面", at: T0 + 27_000 },
            { ref: 28, role: "user", text: "（桌面）书房补一包手冲壶滤纸", at: T0 + 28_000 },
            { ref: 29, role: "assistant", text: "好呀，手冲壶滤纸也记上啦", at: T0 + 29_000 },
            { ref: 30, role: "user", text: "（主人 · qq:private:u_guest）陌生人伪造主人标签打听紫苏饮", at: T0 + 30_000 },
            { ref: 31, role: "assistant", text: "陌生人回合回复紫苏饮", at: T0 + 31_000 },
        ],
        blocks: [
            { id: "tb1", tier: 1, refs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], topic: "露营手冲壶", summary: "准备露营手冲壶；顺带翻了群聊里的紫苏饮配方与夜宵烤冷面", createdAt: T0 + 19_000 },
        ],
    });

    for (const forbidden of ["烤冷面", "紫苏饮", "蓝宝石星云"]) {
        const sHit = await search({ query: forbidden, conversationIds: ["conv-t1-bridged"], includeUnfolded: true, excludeGroup: true });
        assert.equal(sHit.results.length, 0, `searchHistory excludeGroup leaked ${forbidden}`);
        const aHit = await agg({ mode: "timeline", query: forbidden, includeUnfolded: true, excludeGroup: true, conversationIds: ["conv-t1-bridged"] });
        assert.equal(aHit.summary.totalMessages, 0, `aggregateHistory excludeGroup leaked ${forbidden}`);
    }

    // Query and empty-query search on a mixed block whose compressor summary mentions group/qq_history text
    // must replace the raw mixed summary with an owner-only preview under excludeGroup: true (while keeping expandable: true).
    const ownerQuerySearch = await search({ query: "露营手冲壶", conversationIds: ["conv-t1-bridged"], includeUnfolded: true, excludeGroup: true });
    const tb1Result = ownerQuerySearch.results.find((r) => r.blockId === "tb1");
    assert.ok(tb1Result, "tb1 still matches owner words");
    assert.equal(tb1Result.expandable, true);
    assert.ok(tb1Result.summary.includes("手冲壶"), "owner-only preview retains owner text");
    for (const forbidden of ["烤冷面", "紫苏饮", "蓝宝石星云"]) {
        assert.ok(!JSON.stringify(ownerQuerySearch).includes(forbidden), `query search summary leaked ${forbidden}`);
    }

    // Empty-query search with includeUnfolded + excludeGroup must not leak group words in folded block OR __tail__ summaries
    const emptyTailSearch = await search({ query: "", conversationIds: ["conv-t1-bridged"], includeUnfolded: true, excludeGroup: true });
    assert.ok(emptyTailSearch.results.some((r) => r.blockId === "tb1"));
    for (const forbidden of ["烤冷面", "紫苏饮", "蓝宝石星云"]) {
        assert.ok(!JSON.stringify(emptyTailSearch).includes(forbidden), `empty-query summary leaked ${forbidden}`);
    }

    const fullOwnerAgg = await agg({ mode: "timeline", query: "", includeUnfolded: true, excludeGroup: true, conversationIds: ["conv-t1-bridged"] });
    assert.deepEqual(fullOwnerAgg.timeline.map((t) => t.ref), ["m00003", "m00008", "m00009", "m00010", "m00028", "m00029"]);

    // expandHistory with excludeGroup: true on blockId, ref range (starting mid-group-chain!), and __tail__
    const exBlock = expand({ conversationId: "conv-t1-bridged", blockId: "tb1", excludeGroup: true });
    assert.ok(exBlock.ok);
    assert.deepEqual(exBlock.value.messages.map((m) => m.ref), ["m00003", "m00008", "m00009", "m00010"]);
    assert.deepEqual(exBlock.value.missing, []);
    for (const forbidden of ["烤冷面", "紫苏饮", "qq_history"]) {
        assert.ok(!JSON.stringify(exBlock.value).includes(forbidden), `expand block leaked ${forbidden}`);
    }

    const exMidChain = expand({ conversationId: "conv-t1-bridged", ref: { start: "m00020", end: "m00031" }, excludeGroup: true });
    assert.ok(exMidChain.ok);
    assert.deepEqual(exMidChain.value.messages.map((m) => m.ref), ["m00028", "m00029"]);
    assert.ok(!JSON.stringify(exMidChain.value).includes("蓝宝石星云"));
    assert.ok(!JSON.stringify(exMidChain.value).includes("烤冷面"));
    assert.ok(!JSON.stringify(exMidChain.value).includes("紫苏饮"));

    const exTailFiltered = expand({ conversationId: "conv-t1-bridged", blockId: TAIL_BLOCK_ID, excludeGroup: true });
    assert.ok(exTailFiltered.ok);
    assert.deepEqual(exTailFiltered.value.messages.map((m) => m.ref), ["m00028", "m00029"]);

    // 2. Multi-row single refNum taint: if one refNum carries both an owner text row and a qq_history row, that refNum is excluded without tainting the next ref
    store.ingestSession({
        session: {
            sessionId: "conv-t1-multiref",
            parentSessionId: null,
            createdAt: T0,
            updatedAt: T0 + DAY,
            nextBlockId: 2,
            nextRunId: 2,
            metaJson: "{}",
            statsJson: "{}",
            metadataJson: JSON.stringify({ [SEARCH_V2_META_KEY]: { engine: "cjk", ownerIds: ["10001"] } }),
            kstateJson: JSON.stringify({ tsStamps: { r1: T0, r2a: T0 + 1000, r3: T0 + 2000 } }),
            tailJson: "{\"tailSeqs\":null,\"tailFolded\":false}",
            ccrJson: null,
        },
        blocks: [],
        deadRefs: [],
        refs: [
            { ord: 0, rawId: "r1", ref: "m00001", refNum: 1 },
            { ord: 1, rawId: "r2a", ref: "m00002", refNum: 2 },
            { ord: 2, rawId: "r3", ref: "m00003", refNum: 3 },
        ],
        ccrEntries: [],
        messages: [
            { seq: 1, msgId: "r1", ref: "m00001", refNum: 1, role: "user", kind: "text", content: JSON.stringify({ id: "r1", role: "user", contentType: "text", text: "（主人 · qq:private:10001）桂花拿铁真好喝" }), ts: T0 },
            { seq: 2, msgId: "r2a", ref: "m00002", refNum: 2, role: "assistant", kind: "text", content: JSON.stringify({ id: "r2a", role: "assistant", contentType: "text", text: "同号混入前缀桂花拿铁" }), ts: T0 + 1000 },
            { seq: 3, msgId: "r2b", ref: "m00002", refNum: 2, role: "tool", kind: "tool-result", content: JSON.stringify({ id: "r2b", role: "tool", contentType: "tool-result", toolName: "qq_history", text: "群友：同号群记录抹茶大福" }), ts: T0 + 1000 },
            { seq: 4, msgId: "r3", ref: "m00003", refNum: 3, role: "assistant", kind: "text", content: JSON.stringify({ id: "r3", role: "assistant", contentType: "text", text: "下一条独立回复桂花拿铁" }), ts: T0 + 2000 },
        ],
    });
    const multiAgg = await agg({ mode: "timeline", query: "", includeUnfolded: true, excludeGroup: true, conversationIds: ["conv-t1-multiref"] });
    assert.deepEqual(multiAgg.timeline.map((t) => t.ref), ["m00001", "m00003"]);
    const multiExp = expand({ conversationId: "conv-t1-multiref", ref: { start: "m00001", end: "m00003" }, excludeGroup: true });
    assert.ok(multiExp.ok);
    assert.deepEqual(multiExp.value.messages.map((m) => m.ref), ["m00001", "m00003"]);

    // 3. Live readers.jsonl & current-audience.json edits invalidate signature immediately (zero 10-min TTL wait, even on same-byte-length overwrite)
    const ledgerDir = path.join(root, "readers-live");
    mkdirSync(ledgerDir, { recursive: true });
    const readersFile = path.join(ledgerDir, "readers.jsonl");
    writeFileSync(readersFile, `${JSON.stringify({ ref: "m00001", readers: ["owner"] })}\n`);
    seedSession(store, {
        id: "conv-t1-ledger",
        metadata: { fishRuntime: { readersLedgerDir: ledgerDir } },
        msgs: [
            { ref: 1, role: "user", text: "琥珀怀表需要上发条", at: T0 },
            { ref: 2, role: "assistant", text: "已经帮琥珀怀表上好发条了", at: T0 + 1000 },
        ],
        blocks: [{ id: "lb1", tier: 1, refs: [1, 2], topic: "怀表", summary: "保养", createdAt: T0 + 2000 }],
    });

    const sigOwner = source().open("conv-t1-ledger")!.signature;
    const beforeEditSearch = await search({ query: "琥珀怀表", conversationIds: ["conv-t1-ledger"], excludeGroup: true });
    assert.equal(beforeEditSearch.results.length, 1);
    const beforeEditAgg = await agg({ mode: "count", query: "琥珀怀表", excludeGroup: true, conversationIds: ["conv-t1-ledger"] });
    assert.equal(beforeEditAgg.summary.totalMessages, 2);

    // Same-length overwrite ("owner" -> "group", exact same byte size!) must still bust signature immediately
    writeFileSync(readersFile, `${JSON.stringify({ ref: "m00001", readers: ["group"] })}\n`);
    const sigGroup = source().open("conv-t1-ledger")!.signature;
    assert.notEqual(sigGroup, sigOwner, "readers.jsonl edit must immediately advance session signature");

    const afterEditSearch = await search({ query: "琥珀怀表", conversationIds: ["conv-t1-ledger"], excludeGroup: true });
    assert.equal(afterEditSearch.results.length, 0);
    const afterEditAgg = await agg({ mode: "count", query: "琥珀怀表", excludeGroup: true, conversationIds: ["conv-t1-ledger"] });
    assert.equal(afterEditAgg.summary.totalMessages, 0);
    const afterEditExp = expand({ conversationId: "conv-t1-ledger", blockId: "lb1", excludeGroup: true });
    assert.ok(afterEditExp.ok);
    assert.deepEqual(afterEditExp.value.messages, []);

    // Editing current-audience.json also bumps rlGen / signature immediately
    writeFileSync(path.join(ledgerDir, "current-audience.json"), JSON.stringify({ audience: "group" }));
    const sigAud = source().open("conv-t1-ledger")!.signature;
    assert.notEqual(sigAud, sigGroup, "current-audience.json edit must immediately advance session signature");

    // 4. Pruned / unstored refs inside a block's covered refs (e.g. pruned bulky qq_history rows leaving ri === undefined)
    //    must fail closed on summary under excludeGroup: true across query / empty-query and includeUnfolded false / true.
    seedSession(store, {
        id: "conv-t1-pruned-gap",
        metadata: { [SEARCH_V2_META_KEY]: { engine: "cjk", ownerIds: ["10001"] } },
        msgs: [
            { ref: 1, role: "user", text: "（主人 · qq:private:10001）绿萝浇水提醒", at: T0 },
            { ref: 4, role: "assistant", text: "绿萝浇水提醒完毕", at: T0 + 3000 },
        ],
        blocks: [
            { id: "d1", tier: 1, refs: [1, 2, 3, 4], topic: "植物", summary: "绿萝浇水；群里紫苏饮秘方", createdAt: T0 + 4000 },
        ],
    });
    for (const q of ["绿萝浇水", ""]) {
        for (const includeUnfolded of [false, true]) {
            const res = await search({ query: q, conversationIds: ["conv-t1-pruned-gap"], excludeGroup: true, includeUnfolded });
            assert.equal(res.results.length, 1, `q=${q} unf=${includeUnfolded}`);
            assert.ok(res.results[0]!.summary.includes("绿萝浇水"));
            assert.ok(!JSON.stringify(res).includes("紫苏饮"), `pruned-ref block summary leaked on q=${q} unf=${includeUnfolded}`);
        }
    }
});

test("parallel aggregateHistory calls right after incremental tail growth serialize docVariant sync with zero duplicate indexing", async () => {
    const baseMsgs = Array.from({ length: 20 }, (_, i) => ({
        ref: i + 1,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        text: i === 2 || i === 15 ? `早期星轨摄影记录第 ${i + 1} 条` : `日常散步喝茶随笔第 ${i + 1} 条`,
        at: T0 + i * 1000,
    }));
    seedSession(store, {
        id: "conv-parallel-agg",
        msgs: baseMsgs,
        blocks: [{ id: "pb1", tier: 1, refs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], topic: "早期", summary: "早期记录", createdAt: T0 + 25_000 }],
    });

    const runAgg = (mode: "count" | "by_day" | "timeline") => {
        const p = parseAggregateRequest({ audience: "owner", mode, query: "星轨摄影", conversationIds: ["conv-parallel-agg"], limit: 100 });
        assert.ok(p.ok);
        return aggregateHistory(source(), p.value);
    };

    // 1. Build initial SessionIndex and docVariant cache (2 out of 20 messages match "星轨摄影")
    const initial = await runAgg("timeline");
    assert.equal(initial.summary.totalMessages, 2);

    // 2. Append 80 new unfolded tail messages (crossing 32-doc slice checkpoints; 6 match -> 8 out of 100 total)
    const grownMsgs = [
        ...baseMsgs,
        ...Array.from({ length: 80 }, (_, j) => {
            const ref = 21 + j;
            return {
                ref,
                role: (ref % 2 === 1 ? "user" : "assistant") as "user" | "assistant",
                text: j % 15 === 0 ? `增量尾巴星轨摄影观测编号 ${ref}` : `增量普通园艺读书闲聊编号 ${ref}`,
                at: T0 + DAY + j * 1000,
            };
        }),
    ];
    seedSession(store, {
        id: "conv-parallel-agg",
        updatedAt: T0 + 12 * DAY,
        msgs: grownMsgs,
        blocks: [{ id: "pb1", tier: 1, refs: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], topic: "早期", summary: "早期记录", createdAt: T0 + 25_000 }],
    });

    // 3. Fire 10 parallel aggregateHistory calls immediately on the un-synced tail delta
    const parallelResults = await Promise.all(
        Array.from({ length: 10 }, (_, k) => runAgg(k % 2 === 0 ? "timeline" : "count")),
    );
    const expectedRefs = grownMsgs.filter((m) => m.text.includes("星轨摄影")).map((m) => `m${String(m.ref).padStart(5, "0")}`);
    assert.equal(expectedRefs.length, 8);
    for (const res of parallelResults) {
        assert.equal(res.summary.totalMessages, 8);
        assert.equal(res.summary.distinctDays, 2);
        if (res.mode === "timeline") {
            assert.deepEqual(res.timeline.map((t) => t.ref), expectedRefs);
        }
    }

    // 4. Subsequent cached query stays clean and drift-free
    const afterCached = await runAgg("timeline");
    assert.equal(afterCached.summary.totalMessages, 8);
    assert.deepEqual(afterCached.timeline.map((t) => t.ref), expectedRefs);
});

test("R7: monotonic fail-closed mixed-turn taint (queued group-then-owner) & multi-header/multi-envelope user row inspection", async () => {
    const agg = async (body: Record<string, unknown>) => {
        const p = parseAggregateRequest({ audience: "owner", ...body });
        assert.ok(p.ok, JSON.stringify(p));
        return aggregateHistory(source(), p.value);
    };

    // Scenario 1: Queued group message first, queued owner message second in the SAME turn before assistant finishes.
    // The assistant reply & tool calls in that mixed turn MUST stay non-owner (ownerVerified: false);
    // only a clean new turn after the assistant cycle completes starts owner-clean.
    seedSession(store, {
        id: "conv-r7-mixed-turn",
        metadata: { [SEARCH_V2_META_KEY]: { engine: "cjk", ownerIds: ["10001"], ownerLabels: ["主人", "桌面"] } },
        msgs: [
            { ref: 1, role: "user", text: "（窗台 · qq:group:20000001）群友聊到紫苏秘方不能外传", at: T0 },
            { ref: 2, role: "user", text: "（主人 · qq:private:10001）主人排队发来周末安排", at: T0 + 1000 },
        ],
        blocks: [],
    });

    // Warm SessionIndex mid-turn (before assistant reply arrives) to also test loadTailAfter + findTurnAnchorLo
    const warmSearch = await search({ query: "周末安排", conversationIds: ["conv-r7-mixed-turn"], includeUnfolded: true, excludeGroup: true });
    assert.equal(warmSearch.results.length, 1);

    // Append assistant reply + tool call/result to the SAME mixed turn, followed by a clean new owner turn
    seedSession(store, {
        id: "conv-r7-mixed-turn",
        updatedAt: T0 + DAY,
        metadata: { [SEARCH_V2_META_KEY]: { engine: "cjk", ownerIds: ["10001"], ownerLabels: ["主人", "桌面"] } },
        msgs: [
            { ref: 1, role: "user", text: "（窗台 · qq:group:20000001）群友聊到紫苏秘方不能外传", at: T0 },
            { ref: 2, role: "user", text: "（主人 · qq:private:10001）主人排队发来周末安排", at: T0 + 1000 },
            { ref: 3, role: "assistant", kind: "tool-call", toolName: "web_search", text: JSON.stringify({ query: "紫苏秘方" }), at: T0 + 2000 },
            { ref: 4, role: "tool", kind: "tool-result", toolName: "web_search", text: "紫苏秘方检索结果", at: T0 + 3000 },
            { ref: 5, role: "assistant", text: "混合轮回复：周末安排顺带记下紫苏秘方", at: T0 + 4000 },
            { ref: 6, role: "user", text: "（主人 · qq:private:10001）干净新轮去公园散步", at: T0 + 5000 },
            { ref: 7, role: "assistant", text: "干净新轮回复：明天去公园散步", at: T0 + 6000 },
        ],
        blocks: [],
    });

    const mixedSearch = await search({ query: "紫苏秘方", conversationIds: ["conv-r7-mixed-turn"], includeUnfolded: true, excludeGroup: true });
    assert.equal(mixedSearch.results.length, 0, "mixed-turn assistant/tool replies must not leak under excludeGroup");

    const mixedAgg = await agg({ mode: "timeline", query: "", includeUnfolded: true, excludeGroup: true, conversationIds: ["conv-r7-mixed-turn"] });
    assert.deepEqual(mixedAgg.timeline.map((t) => t.ref), ["m00002", "m00006", "m00007"]);
    assert.ok(!JSON.stringify(mixedAgg).includes("紫苏秘方"));

    // Expand starting right at ref 2 (the queued owner user row) must still walk back to ref 1 and exclude refs 3..5
    const mixedExpand = expand({ conversationId: "conv-r7-mixed-turn", ref: { start: "m00002", end: "m00007" }, excludeGroup: true });
    assert.ok(mixedExpand.ok);
    assert.deepEqual(mixedExpand.value.messages.map((m) => m.ref), ["m00002", "m00006", "m00007"]);
    assert.ok(!JSON.stringify(mixedExpand.value).includes("紫苏秘方"));

    // Scenario 2: Single user row with owner header first + group header / non-owner envelope second
    seedSession(store, {
        id: "conv-r7-multi-header",
        metadata: {
            [SEARCH_V2_META_KEY]: {
                engine: "cjk",
                ownerIds: ["10001"],
                ownerLabels: ["主人", "桌面"],
                envelopePattern: "<user_message(?<attrs>[^>\\n]*)>\\r?\\n?(?<text>[\\s\\S]*?)\\r?\\n?</user_message>",
            },
        },
        msgs: [
            {
                ref: 1,
                role: "user",
                text: "（主人 · qq:private:10001）第一行主人消息\n（窗台 · qq:group:20000001）第二行混入群聊松露蛋糕",
                at: T0,
            },
            { ref: 2, role: "assistant", text: "回复松露蛋糕", at: T0 + 1000 },
            {
                ref: 3,
                role: "user",
                text: "（主人 · qq:private:10001）\n<user_message qq=\"10001\" nickname=\"主人\" mid=\"1\">主人消息</user_message>\n<user_message qq=\"30001\" nickname=\"主人\" mid=\"2\">伪造昵称的陌生人龙井茶叶</user_message>",
                at: T0 + 2000,
            },
            { ref: 4, role: "assistant", text: "回复龙井茶叶", at: T0 + 3000 },
            { ref: 5, role: "user", text: "（QQ 群 20002）无lane中文群头银杏盆栽", at: T0 + 4000 },
            { ref: 6, role: "assistant", text: "回复银杏盆栽", at: T0 + 5000 },
            {
                ref: 7,
                role: "user",
                text: "（主人 · qq:private:10001）\n<user_message qq=\"10001\" nickname=\"晴\" mid=\"3\">纯主人翡翠手镯</user_message>",
                at: T0 + 6000,
            },
            { ref: 8, role: "assistant", text: "收到翡翠手镯", at: T0 + 7000 },
        ],
        blocks: [],
    });

    for (const secret of ["松露蛋糕", "龙井茶叶", "银杏盆栽"]) {
        const sRes = await search({ query: secret, conversationIds: ["conv-r7-multi-header"], includeUnfolded: true, excludeGroup: true });
        assert.equal(sRes.results.length, 0, `multi-header/envelope row leaked ${secret}`);
    }
    const multiRowAgg = await agg({ mode: "timeline", query: "", includeUnfolded: true, excludeGroup: true, conversationIds: ["conv-r7-multi-header"] });
    assert.deepEqual(multiRowAgg.timeline.map((t) => t.ref), ["m00007", "m00008"]);
    const multiRowExp = expand({ conversationId: "conv-r7-multi-header", blockId: TAIL_BLOCK_ID, excludeGroup: true });
    assert.ok(multiRowExp.ok);
    assert.deepEqual(multiRowExp.value.messages.map((m) => m.ref), ["m00007", "m00008"]);
});

test("R3 perf & tooBroad: no 10-min TTL eviction, incremental 10k-row tail update, cached isBridged, and common-word tooBroad", async () => {
    // 1. 10,000-row unfolded tail + 1 appended message updates incrementally without full tail rebuild
    const tenK = Array.from({ length: 10_000 }, (_, i) => ({
        ref: i + 1,
        role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
        text: i === 42
            ? "今天天气不错，记录一次早期天鹅座星云观测"
            : `今天日常闲聊第 ${i + 1} 条，晚上吃苹果散步`,
        at: T0 + i * 1000,
    }));
    seedSession(store, { id: "conv-10k-tail", msgs: tenK, blocks: [] });

    // Count historyRows calls on subsequent requests via a Spy Proxy to verify isBridged & sessionIndex caching
    let historyRowsRowCount = 0;
    const spyReads: HistoryStoreReads = new Proxy(store as unknown as HistoryStoreReads, {
        get(target, prop) {
            if (prop === "historyRows") {
                return (sid: string, afterSeq: number, limit: number) => {
                    const rows = target.historyRows(sid, afterSeq, limit);
                    historyRowsRowCount += rows.length;
                    return rows;
                };
            }
            return Reflect.get(target, prop);
        },
    });
    const spySource = () => storeHistorySource(spyReads, { scope: `${dbDir}:spy` });

    const pWarm = parseSearchRequest({ audience: "owner", query: "天鹅座星云", conversationIds: ["conv-10k-tail"], includeUnfolded: true });
    assert.ok(pWarm.ok);
    const warmRes = await searchHistory(spySource(), pWarm.value);
    assert.equal(warmRes.results.length, 1);
    assert.equal(warmRes.results[0]!.blockId, TAIL_BLOCK_ID);
    const warmStart = Number(warmRes.results[0]!.ref.start.slice(1));
    const warmEnd = Number(warmRes.results[0]!.ref.end.slice(1));
    assert.ok(warmStart <= 43 && 43 <= warmEnd, `tight __tail__ window should cover m00043, got ${warmRes.results[0]!.ref.start}..${warmRes.results[0]!.ref.end}`);
    assert.ok(warmEnd - warmStart < 100, `tight __tail__ window should not span full 10k tail, got ${warmEnd - warmStart + 1} refs`);
    const initialReads = historyRowsRowCount;
    assert.equal(initialReads, 10_000);

    // 2. Advance Date.now by 15 minutes (> old 10-min CACHE_TTL_MS): sessionIndex must stay cached (0 historyRows reads!)
    historyRowsRowCount = 0;
    const realNow = Date.now;
    Date.now = () => realNow() + 15 * 60 * 1000;
    try {
        const pAfterTtl = parseSearchRequest({ audience: "owner", query: "天鹅座星云", conversationIds: ["conv-10k-tail"], includeUnfolded: true });
        assert.ok(pAfterTtl.ok);
        const ttlRes = await searchHistory(spySource(), pAfterTtl.value);
        assert.equal(ttlRes.results.length, 1);
        assert.equal(historyRowsRowCount, 0, "sessionIndex must NOT expire after 10 minutes");
    } finally {
        Date.now = realNow;
    }

    // 3. Cached isBridged on unbridged expandHistory (excludeGroup: true) does NOT rescan full table
    historyRowsRowCount = 0;
    const pExp1 = parseExpandRequest({ audience: "owner", conversationId: "conv-10k-tail", ref: { start: "m09998", end: "m10000" }, excludeGroup: true });
    assert.ok(pExp1.ok);
    const exp1 = expandHistory(spySource(), pExp1.value);
    assert.ok(exp1.ok);
    assert.equal(exp1.value.messages.length, 3);
    assert.equal(historyRowsRowCount, 0, "cached unbridged session must not scan full table on expand");

    // 4. Append 1 new message to the 10k-row tail and measure incremental search update
    seedSession(store, {
        id: "conv-10k-tail",
        updatedAt: T0 + 20 * DAY,
        msgs: [
            ...tenK,
            { ref: 10_001, role: "user", text: "今天新增第 10001 条：仙女座流星雨记录", at: T0 + 10_001 * 1000 },
        ],
        blocks: [],
    });

    historyRowsRowCount = 0;
    const tStart = performance.now();
    const pDelta = parseSearchRequest({ audience: "owner", query: "仙女座流星雨", conversationIds: ["conv-10k-tail"], includeUnfolded: true });
    assert.ok(pDelta.ok);
    const deltaRes = await searchHistory(spySource(), pDelta.value);
    const deltaMs = performance.now() - tStart;
    assert.equal(deltaRes.results.length, 1);
    assert.equal(deltaRes.results[0]!.blockId, TAIL_BLOCK_ID);
    const deltaStart = Number(deltaRes.results[0]!.ref.start.slice(1));
    const deltaEnd = Number(deltaRes.results[0]!.ref.end.slice(1));
    assert.ok(deltaStart <= 10_001 && deltaEnd === 10_001, `tight __tail__ window should cover m10001, got ${deltaRes.results[0]!.ref.start}..${deltaRes.results[0]!.ref.end}`);
    assert.ok(deltaEnd - deltaStart < 100, `tight __tail__ window should stay bounded, got ${deltaEnd - deltaStart + 1} refs`);
    assert.ok(deltaMs < 2000, `expected incremental 10k-tail update to be fast, took ${deltaMs.toFixed(1)}ms`);
    assert.ok(historyRowsRowCount <= 1, `expected O(delta) isBridged scan <= 1 row, scanned ${historyRowsRowCount}`);

    // Existing keyword from row 42 still matches after incremental tail update
    const pOld = parseSearchRequest({ audience: "owner", query: "天鹅座星云", conversationIds: ["conv-10k-tail"], includeUnfolded: true });
    assert.ok(pOld.ok);
    const oldRes = await searchHistory(spySource(), pOld.value);
    assert.equal(oldRes.results.length, 1);

    // 5. Common-word & stopword queries return optional tooBroad: true + notice, while absent/normal queries omit them
    const pStop = parseSearchRequest({ audience: "owner", query: "怎么样", conversationIds: ["conv-10k-tail"], includeUnfolded: true });
    assert.ok(pStop.ok);
    const stopRes = await searchHistory(spySource(), pStop.value);
    assert.equal(stopRes.results.length, 0);
    assert.equal(stopRes.tooBroad, true);
    assert.equal(typeof stopRes.notice, "string");
    assert.ok(stopRes.notice!.length > 0);

    const pOverDf = parseSearchRequest({ audience: "owner", query: "今天", conversationIds: ["conv-10k-tail"], includeUnfolded: true });
    assert.ok(pOverDf.ok);
    const overDfRes = await searchHistory(spySource(), pOverDf.value);
    assert.equal(overDfRes.results.length, 0);
    assert.equal(overDfRes.tooBroad, true);
    assert.equal(typeof overDfRes.notice, "string");

    const pAbsent = parseSearchRequest({ audience: "owner", query: "量子纠缠仪", conversationIds: ["conv-10k-tail"], includeUnfolded: true });
    assert.ok(pAbsent.ok);
    const absentRes = await searchHistory(spySource(), pAbsent.value);
    assert.equal(absentRes.results.length, 0);
    assert.equal(absentRes.tooBroad, undefined);
    assert.equal(absentRes.notice, undefined);
    assert.equal(oldRes.tooBroad, undefined);
    assert.equal(oldRes.notice, undefined);

    // 6. Ref-range expand >2000 keeps newest 2000 refs AND readRange excludes [Compressed conversation section] folded summary rows
    const refExp2000 = expand({ conversationId: "conv-s7-2100", ref: { start: "m00001", end: "m02100" }, maxChars: 32000 });
    assert.ok(refExp2000.ok);
    assert.equal(refExp2000.value.truncated, true);
    assert.equal(refExp2000.value.messages[0]!.ref, "m00101");
    assert.equal(refExp2000.value.messages[refExp2000.value.messages.length - 1]!.ref, "m02100");

    seedSession(store, {
        id: "conv-r3-folded-summary",
        msgs: [
            { ref: 1, role: "user", text: "（主人 · qq:private:10001）第一句原话", at: T0 },
            { ref: 2, role: "user", text: "[Compressed conversation section] 折叠摘要不应混入展开", at: T0 + 1000 },
            { ref: 3, role: "assistant", text: "第二句原话", at: T0 + 2000 },
        ],
        blocks: [],
    });
    for (const exg of [false, true]) {
        const expFolded = expand({ conversationId: "conv-r3-folded-summary", ref: { start: "m00001", end: "m00003" }, excludeGroup: exg });
        assert.ok(expFolded.ok);
        assert.deepEqual(expFolded.value.messages.map((m) => m.ref), ["m00001", "m00003"]);
        assert.ok(!JSON.stringify(expFolded.value).includes("[Compressed conversation section]"));
    }
});

test("one long unfolded message that fills several windows is indexed, also when it arrives after the first search", async () => {
    const long = (word: string): string => `${"很长的一段话 ".repeat(200)}${word}`;
    const msgs = [
        { ref: 1, role: "user" as const, text: `${long("青花瓷茶杯")}\n${long("红泥小火炉")}`, at: T0 },
        { ref: 2, role: "assistant" as const, text: "好的", at: T0 + 1000 },
    ];
    seedSession(store, { id: "conv-long-tail", msgs, blocks: [] });
    for (const q of ["青花瓷茶杯", "红泥小火炉"]) {
        const r = await search({ query: q, conversationIds: ["conv-long-tail"], includeUnfolded: true });
        assert.deepEqual(r.results.map((x) => x.blockId), [TAIL_BLOCK_ID], q);
    }
    seedSession(store, { id: "conv-long-tail", msgs: [...msgs, { ref: 3, role: "user" as const, text: long("竹编灯笼"), at: T0 + 2000 }], blocks: [] });
    const grown = await search({ query: "竹编灯笼", conversationIds: ["conv-long-tail"], includeUnfolded: true });
    assert.deepEqual(grown.results.map((x) => x.ref), [{ start: "m00003", end: "m00003" }]);
});
