/**
 * #4609: verdict cache + background quick_check.
 *
 *   1. sync path (small store, cache miss): open() checks before migrations,
 *      writes index.db.chk, and close() refreshes the key — the second
 *      open must NOT recheck (counter stays put).
 *   2. any stat change (mtime bump) invalidates the cache → recheck.
 *   3. cached failure → open throws StorageIntegrityError (the #4175
 *      loud-degrade trigger: files stay where they are, next open fails fast)
 *      without rescanning.
 *   4. large store (threshold overridden to 1 byte): open returns without
 *      blocking; a worker-thread check completes in the background, writes
 *      the cache, and the counter reaches 1.
 *   5. TRILLION_STORAGE_QUICK_CHECK=0: no check, no cache IO.
 *   6. corrupt small store still throws synchronously (cache or no cache).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, statSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { UnifiedStore, StorageIntegrityError } from "../src/storage/store.js";
import { setLogCapture } from "../src/logger.ts";
import {
    integrityCachePath,
    readIntegrityCache,
    resetIntegrityCheckStateForTests,
    integrityCheckRunsForTests,
    setIntegritySyncThresholdForTests,
    backgroundIntegrityInflightForTests,
} from "../src/storage/integrity-check.js";

function tmpDir(): string {
    return mkdtempSync(join(tmpdir(), "trillion-integrity-"));
}

async function waitFor(predicate: () => boolean, ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
        if (predicate()) return true;
        await new Promise((r) => setTimeout(r, 25));
    }
    return predicate();
}

test("sync check writes the verdict cache; a reopen on an unchanged file set skips the rescan", () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        assert.equal(integrityCheckRunsForTests(), 1, "first open ran the sync check");
        assert.ok(existsSync(integrityCachePath(dbPath)), "verdict cache written");
        const cache = readIntegrityCache(dbPath);
        assert.ok(cache !== null && cache.ok === true, "cache holds the ok verdict");
        store.close();
        // close() refreshed the cache onto post-close stats — the second
        // open is a cache hit and must not recheck.
        const again = UnifiedStore.open(dbPath);
        assert.equal(integrityCheckRunsForTests(), 1, "cache hit skipped the rescan");
        again.close();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("touching the db file invalidates the cache and forces a recheck", () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        store.close();
        const before = integrityCheckRunsForTests();
        utimesSync(dbPath, new Date(), new Date(Date.now() + 5000));
        const again = UnifiedStore.open(dbPath);
        assert.equal(integrityCheckRunsForTests(), before + 1, "changed mtime forced a recheck");
        again.close();
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a STALE cached FAIL (older-version leftover) no longer blocks boots — fresh rescan decides (#4609/#5123)", () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        store.close(); // cache now holds ok for the closed file set
        const cache = readIntegrityCache(dbPath);
        assert.ok(cache !== null);
        writeFileSync(integrityCachePath(dbPath), JSON.stringify({ ...cache, ok: false, detail: "simulated older-version failure" }));
        // Owner policy 2026-10-30: runtime/background findings are alarms, never
        // boot-blockers. A FAIL verdict left by an OLDER build is treated as a
        // plain cache miss: loud warn, then a FRESH scan decides.
        const before = integrityCheckRunsForTests();
        let warned = "";
        setLogCapture((_level, m) => { if (m.includes("stale verdicts no longer block boots")) warned = m; });
        try {
            const again = UnifiedStore.open(dbPath);
            again.close();
        } finally {
            setLogCapture(null);
        }
        assert.ok(warned.length > 0, "the stale FAIL must be called out loudly in the log");
        assert.equal(integrityCheckRunsForTests(), before + 1, "a fresh scan ran instead of trusting the old verdict");
        const after = readIntegrityCache(dbPath);
        assert.equal(after?.ok, true, "the healthy file set re-cached a PASS verdict (fast path restored)");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a large store (threshold overridden) checks in the background without blocking open", async () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(1); // every store is "large"
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath); // must return immediately — an empty store's worker may already be done
        const done = await waitFor(() => !backgroundIntegrityInflightForTests(dbPath) && existsSync(integrityCachePath(dbPath)), 15000);
        assert.ok(done, "background check completed within 15s");
        assert.equal(integrityCheckRunsForTests(), 1, "exactly one background check ran");
        const cache = readIntegrityCache(dbPath);
        assert.ok(cache !== null && cache.ok === true, "background verdict cached as ok");
        store.close();
    } finally {
        setIntegritySyncThresholdForTests(null);
        rmSync(dir, { recursive: true, force: true });
    }
});

test("TRILLION_STORAGE_QUICK_CHECK=0 skips the check and all cache IO", () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    const dir = tmpDir();
    const prev = process.env.TRILLION_STORAGE_QUICK_CHECK;
    process.env.TRILLION_STORAGE_QUICK_CHECK = "0";
    try {
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        assert.equal(integrityCheckRunsForTests(), 0, "env opt-out ran no check");
        assert.ok(!existsSync(integrityCachePath(dbPath)), "no cache written");
        store.close();
        assert.ok(!existsSync(integrityCachePath(dbPath)), "close wrote no cache under the opt-out");
    } finally {
        if (prev === undefined) delete process.env.TRILLION_STORAGE_QUICK_CHECK;
        else process.env.TRILLION_STORAGE_QUICK_CHECK = prev;
        rmSync(dir, { recursive: true, force: true });
    }
});

test("a corrupt small store still fails open synchronously and writes no ok-cache", () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        writeFileSync(dbPath, Buffer.from("this is definitely not a sqlite database file, not even close"));
        assert.throws(() => UnifiedStore.open(dbPath), /quick_check|integrity|not a database|SQLite/i);
        const cache = readIntegrityCache(dbPath);
        assert.ok(cache === null || cache.ok === false, "no ok verdict cached for a corrupt store");
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// Seeds a real db whose WAL holds committed frames, and keeps the seeding
// connection OPEN — the last connection closing would auto-checkpoint and
// delete the -wal, destroying the very state under test. Returns the wal size.
function seedWal(dir: string): { seed: DatabaseSync; dbPath: string; walSize: number } {
    const dbPath = join(dir, "index.db");
    const seed = new DatabaseSync(dbPath);
    try {
        seed.exec("PRAGMA journal_mode=WAL;");
        seed.exec("CREATE TABLE t (k TEXT PRIMARY KEY, v TEXT);");
        const ins = seed.prepare("INSERT INTO t (k, v) VALUES (?, ?);");
        for (let i = 0; i < 50; i++) ins.run("k" + i, "v".repeat(200));
    } catch (err) {
        seed.close();
        throw err;
    }
    const walSize = statSync(dbPath + "-wal").size;
    assert.ok(walSize > 0, "the seeded WAL holds committed frames");
    return { seed, dbPath, walSize };
}

// #7156 fix 2 (owner 2026-11-20) said: while a live foreign writer is proven
// present (the #4175 lockfile), the open-time and close-time TRUNCATE
// checkpoints must SKIP — a TRUNCATE reclaims the WAL file and its -shm
// index state out from under a peer holding a STALE view of it (the
// incident's old sidecar ran exactly this: its shutdown checkpoint while its
// replacement was already writing).
//
// #7674 (owner 2026-11-24) supersedes the skip with a stronger guarantee:
// the open/close checkpoints are now PASSIVE, which by definition never
// touches the WAL file — the reclaim vector is gone for every peer, alive
// or not, so there is nothing left to suppress. This suite pins the new
// contract in both directions: under a live foreign writer the file must
// NEVER shrink (frames may backfill, the floor must not move), and the data
// must stay intact; the pre-fix tree truncates the file here (size → 0
// plus bootstrap residue), so the no-shrink assertion is the discriminator.
test("a live foreign writer: open/close checkpoints never shrink the WAL file (#7156 → #7674)", { timeout: 30_000 }, async (t) => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    const dir = tmpDir();
    const holder = spawn(process.execPath, ["--input-type=module", "-e", "setTimeout(() => {}, 30000);"], { stdio: "ignore" });
    t.after(() => { try { holder.kill("SIGKILL"); } catch { /* gone */ } });
    await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
            if (holder.pid !== undefined) return resolve();
            if (Date.now() > deadline) return reject(new Error("holder pid never assigned"));
            setTimeout(tick, 10);
        };
        tick();
    });
    let seed: DatabaseSync | null = null;
    try {
        // ---- foreign writer present: the checkpoints run, but NEVER shrink the file ----
        const seeded = seedWal(dir);
        seed = seeded.seed;
        const dbPath = join(dir, "index.db");
        writeFileSync(dbPath + ".lock", JSON.stringify({ pid: holder.pid, boot: Date.now() }));
        try {
            const store = UnifiedStore.open(dbPath);
            // The seeded frames must still be in the file: a TRUNCATE would
            // have reclaimed them (wal → 0, then small bootstrap residue). A
            // PASSIVE may backfill frames into the main db (safe) but the
            // FILE can only stay put or grow.
            assert.ok(walSizeOf(dbPath) >= seeded.walSize, `open() did NOT reclaim the WAL out from under the live peer (now ${walSizeOf(dbPath)}, seeded ${seeded.walSize})`);
            store.setKv("test", "key", { x: 1 }); // a committed frame stays in the WAL
            store.close();
            assert.ok(statSync(dbPath + "-wal").size >= seeded.walSize, "close() did NOT shrink the WAL file under a live peer — the floor is not reclaimed from under the successor");
        } finally {
            setLogCapture(null);
        }
        // The data the peer wrote on top of the seeded frames must survive the
        // whole dance.
        const verify = new DatabaseSync(dbPath);
        const kvRow = verify.prepare("SELECT value_json FROM kv_store WHERE namespace = ? AND key = ?").get("test", "key") as { value_json: string };
        assert.ok(kvRow.value_json.length > 0, "the kv row must survive open+close over the live peer");
        verify.close();
        seed?.close();

        // ---- control: no foreign writer → PASSIVE converges the tail, file stays ----
        const dir2 = tmpDir();
        t.after(() => rmSync(dir2, { recursive: true, force: true }));
        const seeded2 = seedWal(dir2);
        seed = seeded2.seed;
        const db2 = join(dir2, "index.db");
        const store2 = UnifiedStore.open(db2);
        assert.ok(walSizeOf(db2) >= seeded2.walSize, "open() must NOT truncate the WAL file even without a peer (#7674: PASSIVE never shrinks)");
        store2.setKv("test", "key", { x: 1 });
        assert.ok(walSizeOf(db2) > 0, "the committed frame is in the WAL before close");
        store2.close();
        assert.ok(walSizeOf(db2) >= seeded2.walSize, "close() leaves the WAL file at its high-water mark (single-writer behavior under #7674)");
        const verify2 = new DatabaseSync(db2);
        const rows = verify2.prepare("SELECT count(*) AS n FROM t").get() as { n: number };
        assert.equal(rows.n, 50, "seeded rows must survive the open/close checkpoints");
        verify2.close();
        // seed is closed by the outer finally.
    } finally {
        seed?.close();
        setIntegritySyncThresholdForTests(null);
        rmSync(dir, { recursive: true, force: true });
    }
});

function walSizeOf(dbPath: string): number {
    try { return statSync(dbPath + "-wal").size; } catch { return 0; }
}
// #7156: the close-time cache refresh used to be unconditional on
// lastIntegrityOk — a process that booted healthy (cache hit or sync ok) but
// whose file was then corrupted by a CONCURRENT second writer (the incident:
// a wedged predecessor still holding index.db when its replacement opened it)
// stamped a FRESH "ok" verdict onto the corrupted stats at close, so every
// later boot hit the poisoned cache, skipped the rescan, and died on the
// first write. The refresh is now gated on there being no live foreign
// writer: with one present, close() leaves the verdict untouched so the next
// boot re-scans fresh.
test("close skips the integrity-cache refresh while a live foreign writer holds the lock (#7156)", { timeout: 30_000 }, async (t) => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    const dir = tmpDir();
    // A live foreign process whose pid we plant in <db>.lock BEFORE open —
    // the #7156 shape (a predecessor still holding index.db when the
    // replacement boots). open() captures it as the foreign lock holder,
    // then overwrites the file with its own pid.
    const holder = spawn(process.execPath, ["--input-type=module", "-e", "setTimeout(() => {}, 30000);"], { stdio: "ignore" });
    t.after(() => { try { holder.kill("SIGKILL"); } catch { /* gone */ } });
    await new Promise<void>((resolve, reject) => {
        const deadline = Date.now() + 5000;
        const tick = () => {
            if (holder.pid !== undefined) return resolve();
            if (Date.now() > deadline) return reject(new Error("holder pid never assigned"));
            setTimeout(tick, 10);
        };
        tick();
    });
    try {
        const dbPath = join(dir, "index.db");
        writeFileSync(dbPath + ".lock", JSON.stringify({ pid: holder.pid, boot: Date.now() }));
        let skipping = "";
        let bootCache: { at: number; ok: boolean } | null = null;
        setLogCapture((level, m) => { if (level === "info" && m.includes("skipping the close-time integrity-cache refresh")) skipping = m; });
        try {
            const store = UnifiedStore.open(dbPath);
            bootCache = readIntegrityCache(dbPath);
            assert.ok(bootCache !== null && bootCache.ok === true, "boot cached an ok verdict");
            store.setKv("test", "key", { x: 1 }); // a write — lands in the -wal
            await new Promise((r) => setTimeout(r, 30)); // separate the boot/close timestamps
            store.close();
        } finally {
            setLogCapture(null);
        }
        assert.ok(skipping.length > 0, "close() reported skipping the cache refresh for the live foreign writer");
        const afterClose = readIntegrityCache(dbPath);
        assert.ok(afterClose !== null, "the boot-time verdict is still present (not clobbered)");
        assert.equal(afterClose.at, bootCache!.at, "the verdict still carries the BOOT timestamp — close() did not refresh it onto post-checkpoint stats");
    } finally {
        setIntegritySyncThresholdForTests(null);
        rmSync(dir, { recursive: true, force: true });
    }
});

// Control: with NO foreign writer, close() still refreshes the cache onto the
// post-checkpoint stats (the #4609 fast path is preserved — the gate must not
// regress the normal single-writer case).
test("close still refreshes the integrity cache when no foreign writer is present (#7156 control)", { timeout: 30_000 }, async () => {
    resetIntegrityCheckStateForTests();
    setIntegritySyncThresholdForTests(null);
    const dir = tmpDir();
    try {
        const dbPath = join(dir, "index.db");
        const store = UnifiedStore.open(dbPath);
        const bootCache = readIntegrityCache(dbPath);
        assert.ok(bootCache !== null && bootCache.ok === true, "boot cached an ok verdict");
        store.setKv("test", "key", { x: 1 });
        await new Promise((r) => setTimeout(r, 30));
        store.close();
        const afterClose = readIntegrityCache(dbPath);
        assert.ok(afterClose !== null, "the verdict is present after close");
        assert.ok(afterClose.at > bootCache!.at, "close() refreshed the verdict onto the post-checkpoint stats (fast path preserved)");
    } finally {
        setIntegritySyncThresholdForTests(null);
        rmSync(dir, { recursive: true, force: true });
    }
});
