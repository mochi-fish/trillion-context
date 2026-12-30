import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createInitialState, type CompressionState } from "acp-kernel";
import { SessionStore, relPathFor } from "../src/persist.ts";
import { MediaCompanion, companionFor } from "../src/media-companion.ts";
import { BLOCK_COMPANION_SUFFIX } from "../src/block-companion.ts";
import { createStorageCodec } from "../src/encrypt.ts";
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

async function withEnv(env: Record<string, string>, run: () => Promise<unknown>): Promise<void> {
    const before = Object.keys(env).map((k) => [k, process.env[k]] as const);
    Object.assign(process.env, env);
    try {
        await run();
    } finally {
        for (const [k, v] of before) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    }
}
const withKey = (run: () => Promise<unknown>): Promise<void> => withEnv({ TRILLION_ENCRYPTION_KEY: "ab".repeat(32) }, run);
const allEncrypted = (file: string): boolean =>
    fs.readFileSync(file, "utf8").split("\n").filter(Boolean).every((line) => Buffer.from(line, "base64").toString("latin1").startsWith("BILIENC1"));

/** 90 days without a visit, for the file and for what it says of itself. */
function age(file: string): void {
    const old = Date.now() - 90 * 86_400_000;
    if (file.endsWith(".json")) {
        const env = JSON.parse(fs.readFileSync(file, "utf8")) as { savedAt: number; payload: { savedAt: number } };
        env.savedAt = env.payload.savedAt = old;
        fs.writeFileSync(file, JSON.stringify(env));
    }
    fs.utimesSync(file, new Date(old), new Date(old));
}
const sweep = (dir: string, store: SessionStore): Promise<void> =>
    withEnv({ TRILLION_SESSION_GC: "1" }, () => gcSessionFiles({ dir, store, imgRoot: path.join(dir, "img") }));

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

test("an older file from another upstream does not take the place of originals that cannot be read", async () => {
    const former = { protocol: "openai" as const, upstreamOrigin: "http://other.example" };
    const contents = { b1: original("b1"), b2: original("b2") };
    const olderFiles: Record<string, BlockContent>[] = [{}, { b1: original("b1") }, { b1: original("b1 as first told") }];
    for (const older of olderFiles) {
        for (const away of ["unreadable", "missing"]) {
            await withDir("legacy", async (dir, open) => {
                const what = `${away}, ${Object.keys(older).length} fold(s) in the older file`;
                await open().writeNow(session("moved", older, former));
                age(fileOf(dir, "moved", former.upstreamOrigin));
                const current = session("moved", contents);
                current.stats.requests = 5;
                await open().writeNow(current);
                const aside = path.join(dir, "aside");
                fs.renameSync(blocksOf(dir, "moved"), aside);
                if (away === "unreadable") fs.mkdirSync(blocksOf(dir, "moved"));

                const store = open();
                await store.boot({ maxSessions: 5, maxBytes: 10_000_000 });
                const s = store.loadSync("moved", META)!;
                assert.equal(s.state.blocks.length, 2, what);
                // The session list and the clean-up read the older file as well.
                await store.readRawFile(fileOf(dir, "moved", former.upstreamOrigin));
                for (let i = 0; i < 2; i++) {
                    s.stats.requests++;
                    await store.writeNow(s);
                }

                if (away === "unreadable") fs.rmdirSync(blocksOf(dir, "moved"));
                fs.renameSync(aside, blocksOf(dir, "moved"));
                assert.deepEqual(contentsOf(open().loadSync("moved", META)), contents, what);
            });
        }
    }
});

test("a deleted session is forgotten: one that takes its id does not name its originals", async () => {
    for (const how of ["removed", "swept"]) {
        await withDir("legacy", async (dir, open) => {
            await open().writeNow(session("again", { b1: original("b1") }));
            fs.rmSync(blocksOf(dir, "again"));
            const store = open();
            const s = store.loadSync("again", META)!;
            if (how === "removed") {
                await store.removeSession("again");
            } else {
                // Started over, so that nothing of value is in the file.
                s.state.blocks = [];
                s.stats.requests++;
                await store.writeNow(s);
                age(fileOf(dir, "again"));
                await sweep(dir, store);
            }
            assert.ok(!fs.existsSync(fileOf(dir, "again")), how);

            const next = session("again", { b1: original("b1") });
            next.blockContents.clear();
            await store.writeNow(next);
            assert.ok(!fs.readFileSync(fileOf(dir, "again"), "utf8").includes("blockOriginals"), how);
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

test("once a key is set the next save encrypts the originals already on disk", async () => {
    for (const zstd of ["0", "1"]) {
        for (const mode of ["legacy", "full"]) {
            await withDir(mode, async (dir, open) => {
                await withEnv({ TRILLION_PERSIST_ZSTD: zstd }, () => open().writeNow(session("later", { b1: original("b1") })));
                assert.ok(!allEncrypted(blocksOf(dir, "later")));
                await withKey(async () => {
                    const store = open();
                    const s = store.loadSync("later", META)!;
                    s.stats.requests++;
                    await store.writeNow(s);
                    const first = fs.readFileSync(blocksOf(dir, "later"));
                    assert.ok(allEncrypted(blocksOf(dir, "later")), `zstd ${zstd}, ${mode}`);
                    s.stats.requests++;
                    await store.writeNow(s);
                    assert.deepEqual(fs.readFileSync(blocksOf(dir, "later")), first, "and only that one save");
                    assert.deepEqual(contentsOf(open().loadSync("later", META)), { b1: original("b1") });
                });
            });
        }
    }
});

test("originals that cannot be encrypted where they are go into the session file, which is", async () => {
    await withDir("legacy", async (dir, open) => {
        await open().writeNow(session("stuck", { b1: original("b1") }));
        const inTheWay = path.join(path.dirname(blocksOf(dir, "stuck")), `.tmp-${path.basename(blocksOf(dir, "stuck"))}-${process.pid}`);
        fs.mkdirSync(inTheWay);
        await withKey(async () => {
            const logs: string[] = [];
            const store = open(logs);
            const s = store.loadSync("stuck", META)!;
            s.stats.requests++;
            await store.writeNow(s);
            assert.ok(logs.some((l) => l.includes("keeping the originals of folded blocks inside the session file")), logs.join("\n"));
            assert.ok(fs.statSync(fileOf(dir, "stuck")).size > 40_000);
            assert.deepEqual(contentsOf(open().loadSync("stuck", META)), { b1: original("b1") });

            fs.rmdirSync(inTheWay);
            s.stats.requests++;
            await store.writeNow(s);
            assert.ok(allEncrypted(blocksOf(dir, "stuck")));
            assert.ok(fs.statSync(fileOf(dir, "stuck")).size < 5_000);
            assert.deepEqual(contentsOf(open().loadSync("stuck", META)), { b1: original("b1") });
        });
    });
});

test("rewriting a companion carries over the lines it cannot read", () => {
    const payload = (text: string): Map<string, string> => new Map([[createHash("sha256").update(text, "utf8").digest("hex"), text]]);
    const keyed = (byte: number): MediaCompanion => {
        const codec = createStorageCodec({ key: Buffer.alloc(32, byte) })!;
        return new MediaCompanion(codec, codec);
    };
    const texts = (c: MediaCompanion, file: string): string[] => [...c.read(file).values()].map((t) => t.slice(0, 20)).sort();
    const dir = fs.mkdtempSync(path.join(tmpdir(), "trillion-blocks-"));
    try {
        const file = path.join(dir, `s${BLOCK_COMPANION_SUFFIX}`);
        keyed(1).store(file, payload("under the first key"));
        new MediaCompanion(undefined, createStorageCodec({ compress: true })!).store(file, payload("under no key"));
        const torn = `{"h":"0","b":"cut off in the mid`;
        fs.appendFileSync(file, torn);

        const now = keyed(2);
        now.store(file, payload("under the second key"));
        assert.ok(allEncrypted(file), "nothing readable is left, not even the torn line");
        assert.deepEqual(texts(now, file), ["under no key", "under the second key"]);
        assert.deepEqual(texts(keyed(1), file), ["under the first key"]);
        const second = createStorageCodec({ key: Buffer.alloc(32, 2) })!;
        const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => {
            try { return second.decode(Buffer.from(line, "base64")); } catch { return ""; }
        });
        assert.ok(lines.includes(torn));
        const settled = fs.readFileSync(file);
        now.store(file, payload("under the second key"));
        assert.deepEqual(fs.readFileSync(file), settled);

        // The same when payloads nobody refers to are dropped.
        now.store(file, payload("x".repeat(9_000_000)));
        for (let i = 0; i < 2; i++) now.store(file, payload("under the second key"));
        now.compact(file);
        assert.ok(fs.statSync(file).size < 10_000);
        assert.deepEqual(texts(now, file), ["under the second key"]);
        assert.deepEqual(texts(keyed(1), file), ["under the first key"]);
    } finally {
        rmrf(dir);
    }
});

test("GC keeps the originals of a session file that was moved to the cold tree or set aside", async () => {
    const cases: Record<string, (file: string, dir: string, store: SessionStore) => Promise<string>> = {
        "cold tree": async (file, dir) => {
            const to = path.join(`${dir}-cold`, path.relative(dir, file));
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.renameSync(file, to);
            return to;
        },
        "cold tree, no folder of its own": async (file, dir) => {
            const to = path.join(`${dir}-cold`, path.basename(file));
            fs.mkdirSync(path.dirname(to), { recursive: true });
            fs.renameSync(file, to);
            return to;
        },
        "set aside": async (file) => {
            fs.renameSync(file, `${file}.corrupt-1`);
            return `${file}.corrupt-1`;
        },
        "set aside, then started over": async (file, _dir, store) => {
            fs.renameSync(file, `${file}.corrupt-1`);
            await store.writeNow(session("apart", {}));
            age(file);
            return `${file}.corrupt-1`;
        },
    };
    for (const [name, move] of Object.entries(cases)) {
        await withDir("legacy", async (dir, open) => {
            try {
                const store = open();
                await store.writeNow(session("apart", { b1: original("b1") }));
                const file = fileOf(dir, "apart");
                const moved = await move(file, dir, store);
                age(blocksOf(dir, "apart"));
                await sweep(dir, store);
                assert.ok(!fs.existsSync(file), name);
                fs.copyFileSync(moved, file);
                assert.deepEqual(contentsOf(open().loadSync("apart", META)), { b1: original("b1") }, name);

                fs.rmSync(file);
                fs.rmSync(moved);
                await sweep(dir, store);
                assert.ok(!fs.existsSync(blocksOf(dir, "apart")), `${name}: swept once that file is gone too`);
            } finally {
                rmrf(`${dir}-cold`);
            }
        });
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
