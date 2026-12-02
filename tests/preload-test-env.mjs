// #5107: hermetic data roots for the whole suite.
//
// Without this layer every test process inherits the developer's real XDG
// homes, and anything resolving the src/paths.ts defaults (TRILLION_SESSIONS_DIR /
// XDG_DATA_HOME unset) persists straight into the PRODUCTION tree —
// ~/.local/share/billion-context/sessions plus its index.db. #5082/#5091
// forensics found hundreds of test sessions in a live index.db; this host's
// own tree showed the same (e2e codex "请只回复" probes among real agent
// sessions). Per-test isolation (_setStoreForTest, mkdtemp dirs, explicit env)
// stays authoritative — it runs after this preload; this only replaces the
// ambient default, so a forgotten test degrades to a throwaway root instead of
// the production tree. node --test gives every FILE its own process, so each
// gets its own mkdtemp root: parallel shards never collide, and the OS tmp
// cleanup discards them. Unconditional assignment (deliberately NOT ??=): a
// distro-set ambient XDG_DATA_HOME is still somebody's real data area, and the
// suite must not depend on the host layout either way. HOME is untouched —
// bili's path resolution only consults homedir() as the XDG fallback, and
// spawned tools (npm/git) need the real HOME.
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = mkdtempSync(path.join(tmpdir(), "trillion-test-"));
// trillion-context: every entry that loads src/env-compat.ts copies a legacy BILI_* /
// BILLION_CONTEXT_* value onto its unset TRILLION_* name, so a developer's ambient value in
// either spelling would un-pin the fixtures below (an ambient BILI_CONFIG_FILE would shadow
// the XDG fixtures exactly like #4599). Drop them all, with the marker an ancestor left —
// except the storage-mode pin tests/preload-storage-baseline.mjs (imported first) just set.
for (const k of Object.keys(process.env)) {
    if (k === "TRILLION_STORAGE_UNIFIED") continue;
    if (k.startsWith("TRILLION_") || k.startsWith("BILI_") || k.startsWith("BILLION_CONTEXT_")) delete process.env[k];
}
process.env.TRILLION_SESSIONS_DIR = path.join(root, "sessions");
// DELETE rather than pin TRILLION_CONFIG_FILE (#4599): configFile() (src/paths.ts)
// consults that env BEFORE the XDG default, so ANY pinned value shadows every
// fixture that re-points XDG_CONFIG_HOME at its own dir and writes the default
// config path (claude-native attach-gate tests, #3436 compat tests). Deleting
// both un-shadows those fixtures and drops a developer's ambient pin, leaving
// the XDG_CONFIG_HOME root below as the sole config authority.
delete process.env.TRILLION_CONFIG_FILE;
process.env.XDG_DATA_HOME = path.join(root, "data");
process.env.XDG_STATE_HOME = path.join(root, "state");
process.env.XDG_CACHE_HOME = path.join(root, "cache");
process.env.XDG_CONFIG_HOME = path.join(root, "config");
// Materialize every advertised dir (#5121 CI red): an explicit TRILLION_SESSIONS_DIR
// pointing at a MISSING dir is not the pristine default layout — #2180/#1937
// deliberately keep that loud (walkSessionFiles top-level ENOENT propagates,
// /__bili/overview 500s instead of resolving to an empty index), so the harness
// must point at dirs that exist. An existing EMPTY dir is the normal
// "no sessions yet" state the read paths already handle.
for (const name of ["sessions", "data", "state", "cache", "config"]) mkdirSync(path.join(root, name), { recursive: true });
// fish-ledger P0: the proxy's ledger root defaults to <homedir>/.dsh-fish-ledger on the DSH lane, and on
// Windows os.homedir() follows USERPROFILE only — a test that swaps HOME (the #4977 suite starts real
// DSH-lane proxies exactly like that) would still resolve the developer's REAL home. Pin an absolute,
// never-created root for the whole suite (unconditional, same discipline as the XDG roots above): every
// child spawned with `...process.env` inherits it and lands on no-root/missing. Tests that exercise a
// ledger point FISH_LEDGER_DIR at their own tmp root and restore it afterwards.
process.env.FISH_LEDGER_DIR = path.join(root, "no-fish-ledger");
// #4313 default-on follow-up: the PRODUCTION default for message-timestamp
// display is now ON (src/config.ts resolveMessageTimestamps), so an unpinned
// ambient would flip every byte-comparing baseline in the suite into
// time-stamped wire bytes. Pin the display gate OFF here — same unconditional-
// assignment discipline as the XDG roots above: byte-stable pre-feature
// baselines everywhere by default. Suites exercising the ON path set
// TRILLION_MESSAGE_TIMESTAMPS / compress.messageTimestamps explicitly (see
// tests/issue4313-message-timestamp-toggle.test.ts and
// tests/message-timestamps-default-on.test.ts). Storage-layer stamping runs
// regardless of this flag.
process.env.TRILLION_MESSAGE_TIMESTAMPS = "0";
