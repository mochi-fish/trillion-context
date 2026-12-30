import { test } from "node:test";
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { createInitialState } from "acp-kernel";
import { SessionStore } from "../src/persist.ts";
import { isDroppedMetadata, type Session } from "../src/session.ts";
import { rmrf } from "./tmp-rm.ts";

// #5506: the post-settle resident-metadata fold (runIdleSpillIfIdle →
// dropResidentMetadata) replaced the live metadata object with a fresh
// disk-backed lazy proxy even when the live object carried mutations that NO
// save had ever committed (direct field writes do not bump revisionEpoch, so
// the old epoch-equality gate let the fold through). The next save then
// rebuilt metadata purely from disk bytes and the unsaved mutation was lost
// until the host happened to re-stamp it — observed in production as the PFA
// stamp silently missing after restart, and as the load-dependent CI flake
// "PFA stamp must be on disk after restart" in
// tests/issue2129-restart-measurement-state.test.ts:327.
// The fix gates the fold on a fingerprint match between the live persisted-shape
// metadata and the bytes last CONFIRMED committed to disk. These tests pin both
// directions: divergent ⇒ fold refused (negative), matching ⇒ fold proceeds
// (positive), never-saved ⇒ fold refused (conservative default).

function makeSession(id: string): Session {
    return {
        id,
        meta: {},
        stats: { requests: 0, tokensSaved: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, cacheSamples: 0, lastInputTokens: 0, compressCreditTokens: 0, contextTokens: 0, retrieveCalls: 0, retrieveHits: 0, retrieveMisses: 0, storedBytes: 0, storeBytesSaved: 0, rangeRestores: 0 },
        metadata: {},
        state: createInitialState(),
        createdAt: Date.now(),
        lastSeen: Date.now(),
        blockContents: new Map(),
        inFlight: 0,
        persisted: false,
        pendingRetrievals: [],
    };
}

const foldGate = (store: SessionStore): { dropResidentMetadata(session: Session): void } =>
    store as unknown as { dropResidentMetadata(session: Session): void };

test("metadata fold is refused while live metadata diverges from the last committed bytes (#5506)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trillion-fpgate-neg-"));
    try {
        const store = new SessionStore({ dir, debounceMs: 60000, enabled: true });
        const s = makeSession("fpgate-negative");
        s.metadata.anonymousPrefixAffinity = { depth: 22, tailHash: "test-tail", via: "prefix" };
        await store.writeNow(s);
        // A late stamp lands WITHOUT markDirty (the #5506 hazard class: direct
        // writes bump no epoch). If writeNow's own post-save fold already ran,
        // this set re-materializes the proxy from disk and adds the key in memory.
        (s.metadata as Record<string, unknown>).lateStamp = "unsaved";
        foldGate(store).dropResidentMetadata(s);
        assert.equal(isDroppedMetadata(s.metadata), false, "fold must be refused while live metadata diverges from committed bytes");
        assert.equal((s.metadata as Record<string, unknown>).lateStamp, "unsaved", "the unsaved mutation must stay resident");
    } finally {
        rmrf(dir);
    }
});

test("metadata fold proceeds once the divergent mutation has been committed (#5506 positive direction)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trillion-fpgate-pos-"));
    try {
        const store = new SessionStore({ dir, debounceMs: 60000, enabled: true });
        const s = makeSession("fpgate-positive");
        s.metadata.anonymousPrefixAffinity = { depth: 22, tailHash: "test-tail", via: "prefix" };
        await store.writeNow(s);
        (s.metadata as Record<string, unknown>).lateStamp = "unsaved";
        foldGate(store).dropResidentMetadata(s);
        assert.equal(isDroppedMetadata(s.metadata), false, "precondition: fold refused while divergent");
        // Commit the mutation; the post-save fold must now see matching fingerprints.
        await store.writeNow(s);
        assert.equal(isDroppedMetadata(s.metadata), true, "fold must proceed once live == committed");
        const reloaded = new SessionStore({ dir, debounceMs: 60000, enabled: true });
        const back = reloaded.loadSync("fpgate-positive");
        assert.ok(back, "session reloaded");
        assert.equal((back?.metadata as Record<string, unknown>).lateStamp, "unsaved", "committed mutation survives the round trip");
        await reloaded.flushAll([]);
    } finally {
        rmrf(dir);
    }
});

test("metadata fold stays closed for a session with no committed save yet (#5506 conservative default)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trillion-fpgate-cold-"));
    try {
        const store = new SessionStore({ dir, debounceMs: 60000, enabled: true });
        const s = makeSession("fpgate-cold");
        (s.metadata as Record<string, unknown>).onlyInMemory = true;
        foldGate(store).dropResidentMetadata(s);
        assert.equal(isDroppedMetadata(s.metadata), false, "no commit proof yet ⇒ fold must stay closed");
        assert.equal((s.metadata as Record<string, unknown>).onlyInMemory, true);
    } finally {
        rmrf(dir);
    }
});

test("a view read back from storage still matches what was committed, in every storage mode", async (t) => {
    // The fingerprint is the JSON a save writes, field order included, so the
    // copy that comes back must keep that order or metadata would stay resident.
    const prior = process.env.TRILLION_STORAGE_UNIFIED;
    try {
        for (const mode of ["legacy", "shadow", "full"]) {
            await t.test(mode, async () => {
                process.env.TRILLION_STORAGE_UNIFIED = mode;
                const dir = mkdtempSync(join(tmpdir(), "trillion-fpgate-back-"));
                const store = new SessionStore({ dir, debounceMs: 60000, enabled: true });
                try {
                    const s = makeSession("fpgate-back");
                    s.metadata.zebra = { z: 1, a: 2 };
                    s.metadata.apple = { "10": "ten", b: 1, "2": "two" };
                    await store.writeNow(s);
                    assert.equal(isDroppedMetadata(s.metadata), true, "precondition: dropped after the save");
                    assert.deepEqual((s.metadata as Record<string, unknown>).zebra, { z: 1, a: 2 });
                    assert.equal(isDroppedMetadata(s.metadata), false, "precondition: reading brought it back");
                    foldGate(store).dropResidentMetadata(s);
                    assert.equal(isDroppedMetadata(s.metadata), true, "unchanged metadata can be dropped again");
                } finally {
                    store.closeQuietly();
                    rmrf(dir);
                }
            });
        }
    } finally {
        if (prior === undefined) delete process.env.TRILLION_STORAGE_UNIFIED;
        else process.env.TRILLION_STORAGE_UNIFIED = prior;
    }
});

test("checking the metadata of a long session does not rebuild it key by key", async () => {
    const dir = mkdtempSync(join(tmpdir(), "trillion-fpgate-cost-"));
    const sort = Array.prototype.sort;
    try {
        const store = new SessionStore({ dir, debounceMs: 60000, enabled: true });
        const s = makeSession("fpgate-cost");
        // The fold ledger keeps one small record per folded message.
        s.metadata.foldAnchors = Object.fromEntries(Array.from({ length: 5_000 }, (_, i) => [`h_${i}`, { h: "a", i, n: "b" }]));
        let sorted = 0;
        Array.prototype.sort = function (this: unknown[], ...args) { sorted += 1; return sort.apply(this, args); };
        await store.writeNow(s);
        Array.prototype.sort = sort;
        assert.equal(isDroppedMetadata(s.metadata), true, "precondition: the gate ran and let the drop through");
        assert.ok(sorted < 1_000, `one save sorted ${sorted} lists for 5,000 ledger entries`);
    } finally {
        Array.prototype.sort = sort;
        rmrf(dir);
    }
});
