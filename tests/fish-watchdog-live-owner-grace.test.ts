// trillion-context: a LIVE owner whose heartbeats stall for ~25s (busy Windows
// desktop, transient loopback EACCES, the proxy itself mid-ingest) must not be
// removed by the watchdog — the proxy used to shut itself down under the
// owner's in-flight turn, which was then refused locally. Only a recycled pid
// needs the heartbeat window; a dead, non-recycled owner is still caught by
// kill-0 (see tests/issue3890-parent-gone-confirm-drain.test.ts).
import test from "node:test";
import assert from "node:assert/strict";
import { WATCHER_HEARTBEAT_GRACE_MS, effectiveHeartbeatGrace, watcherIsDead } from "../src/server.ts";

test("the heartbeat window tolerates minutes of silence from a live owner", () => {
    assert.ok(WATCHER_HEARTBEAT_GRACE_MS >= 300_000, `grace ${WATCHER_HEARTBEAT_GRACE_MS}ms is too short for a stalled live owner`);
    const now = 10_000_000;
    for (const silentMs of [25_000, 60_000, 240_000]) {
        assert.equal(watcherIsDead(true, now - silentMs, now, effectiveHeartbeatGrace(WATCHER_HEARTBEAT_GRACE_MS, undefined)), false, `a live owner silent for ${silentMs}ms stays`);
    }
});

test("a dead owner is still dead regardless of the heartbeat window", () => {
    const now = 10_000_000;
    assert.equal(watcherIsDead(false, now - 1_000, now, WATCHER_HEARTBEAT_GRACE_MS), true);
    assert.equal(watcherIsDead(false, undefined, now, WATCHER_HEARTBEAT_GRACE_MS), true);
});

test("a recycled pid that never beats again ages out after the window", () => {
    const now = 10_000_000;
    assert.equal(watcherIsDead(true, now - WATCHER_HEARTBEAT_GRACE_MS - 1, now, WATCHER_HEARTBEAT_GRACE_MS), true);
});
