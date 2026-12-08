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
import { _setHistoryIndexCapForTest, expandHistory, HistoryStoreError, parseExpandRequest, parseSearchRequest, searchHistory } from "../src/history/core.ts";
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
