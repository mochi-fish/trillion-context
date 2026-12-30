import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createInitialState, type CompressionState } from "acp-kernel";
import { SessionStore, relPathFor } from "../src/persist.ts";
import { MediaCompanion, companionFor } from "../src/media-companion.ts";
import { BLOCK_COMPANION_SUFFIX } from "../src/block-companion.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import type { BlockContent, Session } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

/** A fold's originals never change after the fold, yet every save rewrote all
 *  of them. They now land once in `<session>.blocks.jsonl`; the envelope refers
 *  to them by hash. */

process.env.TRILLION_PERSIST_ZSTD = "0";
delete process.env.TRILLION_ENCRYPTION_KEY;

const META = { protocol: "openai" as const, upstreamOrigin: "http://upstream.example" };
const MODES = ["legacy", "shadow", "full"] as const;

function original(id: string, chars = 40_000): BlockContent {
    const line = `[user]\n${id} 说过的话 said in ${id}. `;
    return { one: null, full: { text: line.repeat(Math.ceil(chars / line.length)), count: 7 } };
}

function block(id: string, createdAt = 1): CompressionState["blocks"][number] {
    return { blockId: id, summary: `summary of ${id}`, active: true, tier: 1, createdAt, effectiveMessageIds: [`h_${id}`], directMessageIds: [`h_${id}`] } as unknown as CompressionState["blocks"][number];
}

function session(id: string, contents: Record<string, BlockContent>, route: { protocol: "openai"; upstreamOrigin: string } = META): Session {
    const state = createInitialState();
    state.blocks = Object.keys(contents).map((b) => block(b));
    state.nextBlockId = state.blocks.length + 1;
    return {
        id, meta: { ...route },
        stats: { requests: 1, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: { kept: "as is" }, state, createdAt: Date.now(), lastSeen: Date.now(),
        blockContents: new Map(Object.entries(contents)), inFlight: 1, persisted: false, pendingRetrievals: [],
    };
}

async function withDir(mode: string, run: (dir: string, open: (logs?: string[]) => SessionStore) => Promise<void>): Promise<void> {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "trillion-blocks-"));
    const stores: SessionStore[] = [];
    const before = process.env.TRILLION_STORAGE_UNIFIED;
    process.env.TRILLION_STORAGE_UNIFIED = mode;
    try {
        await run(dir, (logs) => {
            const s = new SessionStore({ dir, debounceMs: 0, enabled: true, log: (_l, m) => logs?.push(m) });
            stores.push(s);
            return s;
        });
    } finally {
        for (const s of stores) { s.cancelAll(); s.closeQuietly(); }
        if (before === undefined) delete process.env.TRILLION_STORAGE_UNIFIED;
        else process.env.TRILLION_STORAGE_UNIFIED = before;
        rmrf(dir);
    }
}

const fileOf = (dir: string, id: string, origin = META.upstreamOrigin): string => path.join(dir, relPathFor(id, META.protocol, origin));
const blocksOf = (dir: string, id: string, origin?: string): string => companionFor(fileOf(dir, id, origin), BLOCK_COMPANION_SUFFIX);
const contentsOf = (s: Session | null | undefined): Record<string, BlockContent> => Object.fromEntries(s!.blockContents);

for (const mode of MODES) {
    test(`${mode}: a fold's originals are written once and every reader still gets them`, async () => {
        await withDir(mode, async (dir, open) => {
            const store = open();
            const contents = { b1: original("b1"), b2: { one: null, full: { text: "short", count: 1 } }, b3: { one: { text: "summary view ".repeat(400), count: 2 }, full: original("b3").full } };
            const s = session("once", contents);
            await store.writeNow(s);
            const size = fs.statSync(blocksOf(dir, "once")).size;
            const envelope = fs.statSync(fileOf(dir, "once")).size;
            assert.ok(envelope < 5_000, `the envelope holds references only, got ${envelope}`);
            for (let i = 0; i < 5; i++) {
                s.stats.requests++;
                await store.writeNow(s);
            }
            assert.equal(fs.statSync(blocksOf(dir, "once")).size, size, "later saves append nothing");

            const loaded = open().loadSync("once", META);
            assert.deepEqual(contentsOf(loaded), contents);
            assert.deepEqual([...loaded!.blockContents.keys()], ["b1", "b2", "b3"], "in the order of the folds");
            assert.deepEqual(Object.keys(loaded!.metadata).filter((k) => /original/i.test(k)), [], "references stay on disk");
            assert.equal(loaded!.metadata.kept, "as is");
            assert.deepEqual(contentsOf((await open().loadAll()).get("once")), contents);
            assert.deepEqual(contentsOf((await open().boot({ maxSessions: 5, maxBytes: 10_000_000 })).get("once")), contents);
            assert.deepEqual(contentsOf(await open().loadSessionFromFile(fileOf(dir, "once"), "once")), contents);
            const raw = await open().readRawFile(fileOf(dir, "once")) as { payload: { blockContents: unknown } };
            assert.deepEqual(raw.payload.blockContents, contents);
            assert.ok((await open().decodedBytesOf(fileOf(dir, "once")))! > 80_000, "size budgets still count the originals");
        });
    });

    test(`${mode}: after a restart a new fold appends only itself`, async () => {
        await withDir(mode, async (dir, open) => {
            await open().writeNow(session("grow", { b1: original("b1") }));
            const one = fs.statSync(blocksOf(dir, "grow")).size;
            const store = open();
            const s = store.loadSync("grow", META)!;
            s.inFlight = 1;
            s.stats.requests++;
            s.blockContents.set("b2", original("b2"));
            s.state.blocks.push(block("b2"));
            s.state.nextBlockId = 3;
            assert.equal(store.flushSync(s), true);
            assert.ok(Math.abs(fs.statSync(blocksOf(dir, "grow")).size - 2 * one) < 10);
            assert.deepEqual(contentsOf(open().loadSync("grow", META)), { b1: original("b1"), b2: original("b2") });
        });
    });
}

test("a session file written before this change loads and converts on its next save", async () => {
    await withDir("legacy", async (dir, open) => {
        const contents = { b1: original("b1") };
        await open().writeNow(session("old", contents));
        const env = JSON.parse(fs.readFileSync(fileOf(dir, "old"), "utf8")) as { payload: { blockContents: unknown; metadata: object } };
        env.payload.blockContents = contents;
        env.payload.metadata = { kept: "as is" };
        fs.writeFileSync(fileOf(dir, "old"), JSON.stringify(env));
        fs.rmSync(blocksOf(dir, "old"));

        const store = open();
        const loaded = store.loadSync("old", META)!;
        assert.deepEqual(contentsOf(loaded), contents);
        loaded.stats.requests++;
        await store.writeNow(loaded);
        assert.ok(fs.statSync(fileOf(dir, "old")).size < 5_000);
        assert.deepEqual(contentsOf(open().loadSync("old", META)), contents);
    });
});

test("originals come back after an older build has loaded and saved the session", async () => {
    await withDir("legacy", async (dir, open) => {
        await open().writeNow(session("down", { b1: original("b1"), b2: original("b2") }));
        // What 1.1.14 makes of it: a block whose `full` has no text has no
        // content, metadata is copied through, a fold of its own is inline.
        const env = JSON.parse(fs.readFileSync(fileOf(dir, "down"), "utf8")) as { payload: { blockContents: Record<string, unknown>; state: CompressionState; stats: { requests: number } } };
        env.payload.blockContents = { b2: original("folded again"), b3: original("b3") };
        env.payload.state.blocks.push(block("b3"));
        env.payload.stats.requests++;
        fs.writeFileSync(fileOf(dir, "down"), JSON.stringify(env));

        const store = open();
        const loaded = store.loadSync("down", META)!;
        assert.deepEqual(contentsOf(loaded), { b1: original("b1"), b2: original("folded again"), b3: original("b3") });
        loaded.stats.requests++;
        await store.writeNow(loaded);
        assert.deepEqual(contentsOf(open().loadSync("down", META)), { b1: original("b1"), b2: original("folded again"), b3: original("b3") });
    });
});

test("without its companion a session keeps its folds; the index gives the text back when there is one", async () => {
    for (const mode of MODES) {
        await withDir(mode, async (dir, open) => {
            await open().writeNow(session("lost", { b1: original("b1") }));
            const text = fs.readFileSync(blocksOf(dir, "lost"));
            fs.rmSync(blocksOf(dir, "lost"));
            const logs: string[] = [];
            const direct = await open(logs).loadSessionFromFile(fileOf(dir, "lost"), "lost");
            assert.equal(direct!.state.blocks[0]!.summary, "summary of b1");
            assert.ok(logs.some((l) => l.includes("original text of 1 folded block(s)")), logs.join("\n"));
            assert.deepEqual(contentsOf(direct), mode === "legacy" ? {} : { b1: original("b1") });

            const store = open();
            const s = store.loadSync("lost", META)!;
            s.stats.requests++;
            await store.writeNow(s);
            if (mode === "legacy") return;
            assert.deepEqual(fs.readFileSync(blocksOf(dir, "lost")), text, "the next save writes the file again");
        });
    }
});

test("originals that cannot be read for a while keep their place, and only that session goes without", async () => {
    // Locked by another program (a directory in its place fails the same way),
    // or a session file copied to a new machine before its companion.
    for (const away of ["unreadable", "missing"]) {
        await withDir("legacy", async (dir, open) => {
            const contents = { b1: original("b1"), b2: original("b2") };
            await open().writeNow(session("away", contents));
            await open().writeNow(session("other", { b1: original("other") }));
            const aside = path.join(dir, "aside");
            fs.renameSync(blocksOf(dir, "away"), aside);
            if (away === "unreadable") fs.mkdirSync(blocksOf(dir, "away"));

            const logs: string[] = [];
            const store = open(logs);
            for (const all of [await store.boot({ maxSessions: 5, maxBytes: 10_000_000 }), await open().boot(), await open().loadAll()]) {
                assert.deepEqual(contentsOf(all.get("other")), { b1: original("other") }, away);
                assert.deepEqual(contentsOf(all.get("away")), {}, away);
            }
            // The conversation goes on: one fold is dropped, one is made, over several saves.
            const s = store.loadSync("away", META)!;
            s.state.blocks.shift();
            s.state.blocks.push(block("b3"));
            s.state.nextBlockId = 4;
            s.blockContents.set("b3", original("b3"));
            for (let i = 0; i < 3; i++) {
                s.inFlight = i % 2;
                s.stats.requests++;
                await store.writeNow(s);
            }
            assert.equal(logs.filter((l) => l.includes("away: the original text of 2")).length, 1, logs.join("\n"));

            if (away === "unreadable") fs.rmdirSync(blocksOf(dir, "away"));
            fs.appendFileSync(blocksOf(dir, "away"), fs.readFileSync(aside));
            assert.deepEqual(contentsOf(open().loadSync("away", META)), { b3: original("b3"), b2: original("b2") }, away);
        });
    }
});

test("a session that starts over does not get the text of its former folds", async () => {
    await withDir("legacy", async (dir, open) => {
        await open().writeNow(session("reset", { b1: original("b1"), b2: original("b2") }));
        const aside = path.join(dir, "aside");
        fs.renameSync(blocksOf(dir, "reset"), aside);
        const store = open();
        const s = store.loadSync("reset", META)!;
        s.state.blocks = [block("b1", 2), block("b2", 3)];
        s.blockContents.set("b1", { one: null, full: { text: "short", count: 1 } });
        s.stats.requests++;
        await store.writeNow(s);
        fs.renameSync(aside, blocksOf(dir, "reset"));
        assert.deepEqual(contentsOf(open().loadSync("reset", META)), { b1: { one: null, full: { text: "short", count: 1 } } });
    });
});

test("an index an older build filled from this session file does not hide the originals", async () => {
    await withDir("full", async (dir, open) => {
        const contents = { b1: original("b1"), b2: original("b2") };
        const store = open();
        await store.writeNow(session("rebuilt", contents));
        const envelope = fs.readFileSync(fileOf(dir, "rebuilt"));
        store.closeQuietly();
        // It reads no companion, so its index says the folds never had a text.
        for (const f of fs.readdirSync(dir).filter((n) => n.startsWith("index.db"))) fs.rmSync(path.join(dir, f));
        const older = open();
        const bare = session("rebuilt", contents);
        bare.blockContents.clear();
        await older.writeNow(bare);
        older.closeQuietly();
        fs.writeFileSync(fileOf(dir, "rebuilt"), envelope);

        const next = open();
        const s = next.loadSync("rebuilt", META)!;
        assert.deepEqual(contentsOf(s), contents);
        s.inFlight = 0;
        s.stats.requests++;
        await next.writeNow(s);
        assert.deepEqual(contentsOf(s), contents, "also when read again after the save");
        assert.deepEqual(contentsOf((await open().loadAll()).get("rebuilt")), contents);
        fs.rmSync(blocksOf(dir, "rebuilt"));
        assert.deepEqual(contentsOf(open().loadSync("rebuilt", META)), contents, "the index has them again");
    });
});

test("cut off while appending: the previous save still loads whole", async () => {
    await withDir("legacy", async (dir, open) => {
        await open().writeNow(session("torn", { b1: original("b1") }));
        const envelope = fs.readFileSync(fileOf(dir, "torn"));
        const s = session("torn", { b1: original("b1"), b2: original("b2") });
        s.stats.requests = 2;
        await open().writeNow(s);
        // Killed before the envelope was replaced, at any byte of the append.
        const whole = fs.readFileSync(blocksOf(dir, "torn"));
        fs.writeFileSync(fileOf(dir, "torn"), envelope);
        for (const cut of [whole.length, whole.length - 1, whole.length - 500, Math.ceil(whole.length / 2) + 1]) {
            fs.writeFileSync(blocksOf(dir, "torn"), whole.subarray(0, cut));
            assert.deepEqual(contentsOf(open().loadSync("torn", META)), { b1: original("b1") });
        }
        // The fold is saved again, on a line of its own after the torn one.
        await open().writeNow(s);
        assert.deepEqual(contentsOf(open().loadSync("torn", META)), { b1: original("b1"), b2: original("b2") });
    });
});

test("when the companion cannot be written the originals stay in the session file", async () => {
    await withDir("legacy", async (dir, open) => {
        fs.mkdirSync(blocksOf(dir, "blocked"), { recursive: true });
        const logs: string[] = [];
        await open(logs).writeNow(session("blocked", { b1: original("b1") }));
        assert.ok(logs.some((l) => l.includes("keeping the originals of folded blocks inside the session file")));
        assert.deepEqual(contentsOf(open().loadSync("blocked", META)), { b1: original("b1") });
    });
});

test("running out of memory while reading originals is an error, not a loss", () => {
    const codec = { encode: (s: string) => Buffer.from(`x${s}`), decode: (): string => { throw new RangeError("Array buffer allocation failed"); } };
    const dir = fs.mkdtempSync(path.join(tmpdir(), "trillion-blocks-"));
    try {
        const file = path.join(dir, `s${BLOCK_COMPANION_SUFFIX}`);
        fs.writeFileSync(file, `${Buffer.from("anything").toString("base64")}\n`);
        assert.throws(() => new MediaCompanion(codec, codec).read(file), /allocation failed/);
    } finally {
        rmrf(dir);
    }
});

test("a session that moves to another upstream takes its originals along", async () => {
    await withDir("legacy", async (dir, open) => {
        await open().writeNow(session("route", { b1: original("b1") }));
        const other = "http://other.example";
        const store = open();
        await store.boot({ maxSessions: 5, maxBytes: 10_000_000 });
        const s = store.loadSync("route", { protocol: "openai", upstreamOrigin: other })!;
        s.stats.requests++;
        await store.writeNow(s);
        for (const f of [fileOf(dir, "route"), blocksOf(dir, "route")]) fs.rmSync(f);
        assert.deepEqual(contentsOf(open().loadSync("route", { protocol: "openai", upstreamOrigin: other })), { b1: original("b1") });
    });
});

test("originals no session file refers to are dropped, unless a set-aside copy might", async () => {
    for (const setAside of [false, true]) {
        await withDir("legacy", async (dir, open) => {
            const store = open();
            await store.writeNow(session("compact", { b1: original("big", 9_000_000) }));
            if (setAside) fs.copyFileSync(fileOf(dir, "compact"), `${fileOf(dir, "compact")}.corrupt-preoom-1`);
            const s = session("compact", { b1: original("small") });
            for (let i = 0; i < 2; i++) {
                s.stats.requests++;
                await store.writeNow(s);
            }
            const { size } = fs.statSync(blocksOf(dir, "compact"));
            assert.ok(setAside ? size > 9_000_000 : size < 100_000, `set aside ${setAside}: ${size}`);
            assert.deepEqual(contentsOf(open().loadSync("compact", META)), { b1: original("small") });
        });
    }
});

test("compacting keeps an original the session has not read yet", async () => {
    await withDir("legacy", async (dir, open) => {
        await open().writeNow(session("late", { b1: original("big", 9_000_000) }));
        const aside = path.join(dir, "aside");
        fs.renameSync(blocksOf(dir, "late"), aside);
        const store = open();
        const s = store.loadSync("late", META)!;
        fs.renameSync(aside, blocksOf(dir, "late"));
        s.state.blocks.push(block("b2"));
        s.state.nextBlockId = 3;
        s.inFlight = 1;
        s.blockContents.set("b2", original("b2"));
        for (let i = 0; i < 3; i++) {
            s.stats.requests++;
            await store.writeNow(s);
        }
        assert.deepEqual(contentsOf(open().loadSync("late", META)), { b1: original("big", 9_000_000), b2: original("b2") });
    });
});

test("encrypted sessions keep their originals encrypted", async () => {
    process.env.TRILLION_ENCRYPTION_KEY = "ab".repeat(32);
    try {
        await withDir("full", async (dir, open) => {
            await open().writeNow(session("enc", { b1: original("b1") }));
            const raw = fs.readFileSync(blocksOf(dir, "enc"), "utf8");
            assert.ok(!raw.includes("said in") && !raw.includes('"h"'));
            assert.deepEqual(contentsOf(open().loadSync("enc", META)), { b1: original("b1") });
        });
    } finally {
        delete process.env.TRILLION_ENCRYPTION_KEY;
    }
});

test("removing a session removes its originals; GC sweeps orphans but not live ones", async () => {
    await withDir("legacy", async (dir, open) => {
        const store = open();
        await store.writeNow(session("gone", { b1: original("b1") }));
        await store.writeNow(session("kept", { b1: original("b1") }));
        await store.removeSession("gone");
        assert.deepEqual(fs.readdirSync(path.dirname(fileOf(dir, "gone"))).sort(), [fileOf(dir, "kept"), blocksOf(dir, "kept")].map((f) => path.basename(f)).sort());

        fs.writeFileSync(blocksOf(dir, "gone"), "{}\n");
        const old = new Date(Date.now() - 90 * 86_400_000);
        for (const f of [blocksOf(dir, "gone"), blocksOf(dir, "kept")]) fs.utimesSync(f, old, old);
        process.env.TRILLION_SESSION_GC = "1";
        try {
            await gcSessionFiles({ dir, store, imgRoot: path.join(dir, "img") });
        } finally {
            delete process.env.TRILLION_SESSION_GC;
        }
        assert.ok(!fs.existsSync(blocksOf(dir, "gone")), "orphan swept");
        assert.ok(fs.existsSync(blocksOf(dir, "kept")), "a live session keeps its originals");
    });
});
