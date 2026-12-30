import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import { createInitialState, type CoreMessage } from "acp-kernel";
import { SessionStore, relPathFor } from "../src/persist.ts";
import { mediaCompanionFor } from "../src/media-companion.ts";
import { gcSessionFiles } from "../src/session-gc.ts";
import type { Session } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

/** Issue 26: every save rewrote every retained image, twice. Images now land
 *  once in `<session>.media.jsonl`; the envelope refers to them by hash. */

process.env.TRILLION_PERSIST_ZSTD = "0";
process.env.TRILLION_STORAGE_UNIFIED = "legacy";
delete process.env.TRILLION_ENCRYPTION_KEY;

const META = { protocol: "openai" as const, upstreamOrigin: "http://upstream.example" };

function bytes(seed: string, chars = 40_000): string {
    let out = "";
    for (let i = 0; out.length < chars; i++) out += createHash("sha512").update(`${seed}:${i}`).digest("base64").replace(/=/g, "");
    return out.slice(0, chars);
}

function image(id: string, b64: string): CoreMessage {
    return {
        id, role: "user", text: "[image]", imagePart: true, imageMediaType: "image/png", imageBase64: b64,
        rawOpenaiContent: { type: "image_url", image_url: { url: `data:image/png;base64,${b64}`, detail: "low" } },
    } as unknown as CoreMessage;
}

function session(id: string, messages: CoreMessage[]): Session {
    return {
        id, meta: { ...META },
        stats: { requests: 1, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, contextTokens: 0, compressCreditTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {}, state: createInitialState(), createdAt: Date.now(), lastSeen: Date.now(),
        blockContents: new Map(), inFlight: 1, persisted: false, pendingRetrievals: [], lastMessages: messages,
    };
}

async function withDir(run: (dir: string, open: (logs?: string[]) => SessionStore) => Promise<void>): Promise<void> {
    const dir = fs.mkdtempSync(path.join(tmpdir(), "trillion-media-"));
    const stores: SessionStore[] = [];
    try {
        await run(dir, (logs) => {
            const s = new SessionStore({ dir, debounceMs: 0, enabled: true, log: (_l, m) => logs?.push(m) });
            stores.push(s);
            return s;
        });
    } finally {
        for (const s of stores) { s.cancelAll(); s.closeQuietly(); }
        rmrf(dir);
    }
}

const fileOf = (dir: string, id: string): string => path.join(dir, relPathFor(id, META.protocol, META.upstreamOrigin));

test("an image is written once, and a reload returns the messages unchanged", async () => {
    await withDir(async (dir, open) => {
        const store = open();
        const msgs = [image("a", bytes("a")), { id: "t", role: "user", text: "hello" } as CoreMessage, image("b", bytes("b"))];
        const before = structuredClone(msgs);
        const s = session("once", msgs);
        await store.writeNow(s);
        const envelope = fileOf(dir, "once");
        const media = mediaCompanionFor(envelope);
        const size = fs.statSync(media).size;
        assert.ok(size > 80_000 && size < 82_000, `both images stored once each, got ${size}`);
        assert.ok(fs.statSync(envelope).size < 10_000, "envelope holds references only");
        for (let i = 0; i < 5; i++) { s.stats.requests++; await store.writeNow(s); }
        assert.equal(fs.statSync(media).size, size, "later saves append nothing");
        assert.deepEqual(s.lastMessages, before, "the live messages are not modified");

        assert.deepEqual(open().loadSync("once", META)?.lastMessages, before);
        assert.deepEqual((await open().loadAll()).get("once")?.lastMessages, before);
        const viaPath = await open().loadSessionFromFile(envelope, "once");
        assert.deepEqual(viaPath?.lastMessages, before);
        assert.ok((await open().decodedBytesOf(envelope))! > 80_000, "size budgets still see the images");
    });
});

test("flushSync, a restart and a new image append only the new image", async () => {
    await withDir(async (dir, open) => {
        const s = session("grow", [image("a", bytes("a"))]);
        assert.equal(open().flushSync(s), true);
        const media = mediaCompanionFor(fileOf(dir, "grow"));
        const one = fs.statSync(media).size;
        s.stats.requests++;
        s.lastMessages = [...s.lastMessages!, image("b", bytes("b"))];
        const second = open();
        await second.writeNow(s);
        assert.ok(Math.abs(fs.statSync(media).size - 2 * one) < 10);
        assert.deepEqual(open().loadSync("grow", META)?.lastMessages, s.lastMessages);
    });
});

test("Gemini and Anthropic image slots and pluginSnapshot round-trip", async () => {
    await withDir(async (dir, open) => {
        const msgs = [
            { id: "g", role: "user", text: "x", rawGoogleParts: [{ inlineData: { mimeType: "image/png", data: bytes("g") } }] },
            { id: "n", role: "user", text: "y", rawAnthropicBlock: { type: "image", source: { type: "base64", media_type: "image/png", data: bytes("n") } } },
        ] as unknown as CoreMessage[];
        const s = session("slots", msgs);
        s.metadata.publicSnapshotRetained = true;
        s.pluginSnapshot = msgs;
        await open().writeNow(s);
        assert.ok(!fs.readFileSync(fileOf(dir, "slots"), "utf8").includes(bytes("g").slice(0, 100)));
        const back = open().loadSync("slots", META);
        assert.deepEqual(back?.lastMessages, msgs);
        assert.deepEqual(back?.pluginSnapshot, msgs);
    });
});

test("a session file written before this change loads and converts on its next save", async () => {
    await withDir(async (dir, open) => {
        const msgs = [image("a", bytes("a"))];
        await open().writeNow(session("old", msgs));
        const file = fileOf(dir, "old");
        const env = JSON.parse(fs.readFileSync(file, "utf8")) as { payload: Record<string, unknown> };
        env.payload.messages = msgs;
        delete env.payload.mediaRefs;
        fs.writeFileSync(file, JSON.stringify(env));
        fs.rmSync(mediaCompanionFor(file));

        const store = open();
        const loaded = store.loadSync("old", META)!;
        assert.deepEqual(loaded.lastMessages, msgs);
        loaded.stats.requests++;
        loaded.inFlight = 1;
        await store.writeNow(loaded);
        assert.ok(fs.existsSync(mediaCompanionFor(file)));
        assert.deepEqual(open().loadSync("old", META)?.lastMessages, msgs);
    });
});

test("text that looks like a reference is left alone", async () => {
    await withDir(async (_dir, open) => {
        const text = `data:image/png;base64,{$media:${"0".repeat(64)}}`;
        const msgs = [{ id: "t", role: "user", text, rawOpenaiContent: { x: { $media: "1".repeat(64) } } } as unknown as CoreMessage, image("a", bytes("a"))];
        await open().writeNow(session("lookalike", msgs));
        assert.deepEqual(open().loadSync("lookalike", META)?.lastMessages, msgs);
    });
});

test("a torn last line loses only its own image; the message keeps its text", async () => {
    await withDir(async (dir, open) => {
        const msgs = [image("a", bytes("a")), image("b", bytes("b"))];
        await open().writeNow(session("torn", msgs));
        const media = mediaCompanionFor(fileOf(dir, "torn"));
        fs.truncateSync(media, fs.statSync(media).size - 500);
        const logs: string[] = [];
        const store = open(logs);
        const loaded = store.loadSync("torn", META)!;
        assert.deepEqual(loaded.lastMessages![0], msgs[0]);
        const lost = loaded.lastMessages![1] as unknown as Record<string, unknown>;
        assert.deepEqual(Object.keys(lost).sort(), ["id", "role", "text"]);
        assert.match(String(lost.text), /^\[image\]\n\[image data missing/);
        assert.ok(logs.some((l) => l.includes("1 of 2 saved image(s) not found")));

        // The client sends its history again: the image is stored again, on a
        // line of its own after the torn one.
        const s = session("torn", msgs);
        s.stats.requests = 9;
        await store.writeNow(s);
        assert.deepEqual(open().loadSync("torn", META)?.lastMessages, msgs);
    });
});

test("when the companion cannot be written the images stay in the session file", async () => {
    await withDir(async (dir, open) => {
        const file = fileOf(dir, "blocked");
        fs.mkdirSync(mediaCompanionFor(file), { recursive: true });
        const logs: string[] = [];
        const msgs = [image("a", bytes("a"))];
        await open(logs).writeNow(session("blocked", msgs));
        assert.ok(logs.some((l) => l.includes("keeping the images inside the session file")));
        assert.deepEqual(open().loadSync("blocked", META)?.lastMessages, msgs);
    });
});

test("images no longer in the session are dropped from the companion once they dominate it", async () => {
    await withDir(async (dir, open) => {
        const store = open();
        const s = session("compact", [image("big", bytes("big", 9_000_000)), image("a", bytes("a"))]);
        await store.writeNow(s);
        const media = mediaCompanionFor(fileOf(dir, "compact"));
        s.lastMessages = [image("a", bytes("a"))];
        s.stats.requests++;
        await store.writeNow(s);
        assert.ok(fs.statSync(media).size > 9_000_000, "one save later the previous envelope's images are still kept");
        s.stats.requests++;
        await store.writeNow(s);
        assert.ok(fs.statSync(media).size < 100_000);
        assert.deepEqual(open().loadSync("compact", META)?.lastMessages, s.lastMessages);
    });
});

test("encrypted sessions keep their images encrypted", async () => {
    process.env.TRILLION_ENCRYPTION_KEY = "ab".repeat(32);
    try {
        await withDir(async (dir, open) => {
            const msgs = [image("a", bytes("a"))];
            await open().writeNow(session("enc", msgs));
            const raw = fs.readFileSync(mediaCompanionFor(fileOf(dir, "enc")), "utf8");
            assert.ok(!raw.includes(bytes("a").slice(0, 64)) && !raw.includes('"h"'));
            assert.deepEqual(open().loadSync("enc", META)?.lastMessages, msgs);
        });
    } finally {
        delete process.env.TRILLION_ENCRYPTION_KEY;
    }
});

test("once a key is set the next save encrypts the images already on disk, shown or not", async () => {
    await withDir(async (dir, open) => {
        const media = mediaCompanionFor(fileOf(dir, "later"));
        for (const after of [[image("a", bytes("a"))], [{ id: "t", role: "user", text: "hello" } as CoreMessage]]) {
            fs.rmSync(media, { force: true });
            const s = session("later", [image("a", bytes("a"))]);
            await open().writeNow(s);
            assert.ok(fs.readFileSync(media, "utf8").includes(bytes("a")));
            process.env.TRILLION_ENCRYPTION_KEY = "ab".repeat(32);
            try {
                s.stats.requests++;
                s.lastMessages = after;
                await open().writeNow(s);
                const raw = fs.readFileSync(media, "utf8");
                assert.ok(raw.length > 40_000 && !raw.includes(bytes("a").slice(0, 64)) && !raw.includes('"h"'));
                assert.deepEqual(open().loadSync("later", META)?.lastMessages, after);
            } finally {
                delete process.env.TRILLION_ENCRYPTION_KEY;
            }
            fs.rmSync(fileOf(dir, "later"));
        }
    });
});

test("GC keeps the images of a session file that was set aside", async () => {
    await withDir(async (dir, open) => {
        const msgs = [image("a", bytes("a"))];
        const store = open();
        await store.writeNow(session("aside", msgs));
        const file = fileOf(dir, "aside");
        fs.renameSync(file, `${file}.corrupt-1`);
        const old = new Date(Date.now() - 90 * 86_400_000);
        fs.utimesSync(mediaCompanionFor(file), old, old);
        process.env.TRILLION_SESSION_GC = "1";
        try {
            await gcSessionFiles({ dir, store, imgRoot: path.join(dir, "img") });
        } finally {
            delete process.env.TRILLION_SESSION_GC;
        }
        fs.renameSync(`${file}.corrupt-1`, file);
        assert.deepEqual(open().loadSync("aside", META)?.lastMessages, msgs);
    });
});

test("removing a session removes its images; GC sweeps orphans but not live ones", async () => {
    await withDir(async (dir, open) => {
        const store = open();
        await store.writeNow(session("gone", [image("a", bytes("a"))]));
        await store.writeNow(session("kept", [image("b", bytes("b"))]));
        const gone = mediaCompanionFor(fileOf(dir, "gone"));
        const kept = mediaCompanionFor(fileOf(dir, "kept"));
        await store.removeSession("gone");
        assert.ok(!fs.existsSync(gone));

        fs.writeFileSync(gone, "{}\n");
        const old = new Date(Date.now() - 90 * 86_400_000);
        fs.utimesSync(gone, old, old);
        fs.utimesSync(kept, old, old);
        process.env.TRILLION_SESSION_GC = "1";
        try {
            await gcSessionFiles({ dir, store, imgRoot: path.join(dir, "img") });
        } finally {
            delete process.env.TRILLION_SESSION_GC;
        }
        assert.ok(!fs.existsSync(gone), "orphan swept");
        assert.ok(fs.existsSync(kept), "a live session keeps its images");
    });
});
