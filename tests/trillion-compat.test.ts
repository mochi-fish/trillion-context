// trillion-context 1.0.0: the rename from billion-context keeps every
// inherited name working. One file pins the migration contract:
//   - the four XDG roots (+ the project dir) are decided once per process:
//     new dir → new; only the old one → old in place; neither → new; new dir
//     EMPTY while the old one holds data → old, loudly; never copy/move/delete;
//     the config and log file names follow the dir;
//   - the code reads TRILLION_* / TRILLION_CONTEXT_*; a legacy BILI_* /
//     BILLION_CONTEXT_* is copied onto its unset trillion name (new name wins,
//     legacy entries stay, legacy-only use logged once), every node entry
//     imports the copy first, and our own names written for a child carry
//     their legacy twins;
//   - /__trillion/ and /trillion/ are aliases at the request entry, and every
//     own-address check accepts both spellings; x-trillion-* request headers
//     are aliases of x-bili-* (our clients keep sending x-bili-*);
//   - the web panel's browser-storage keys are trillion-*; an old bili-* value
//     is carried over once and the old key is left in place;
//   - markers: inherited written forms stay, the trillion forms are recognised;
//     the A-class wording is the fork's;
//   - upstream billion-context next to us: profile co-install detection, the
//     health rule (never adopt / never shut down), thirdparty-scan conflict.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
    _resetRootChoicesForTest,
    cacheDir,
    configDir,
    configFile,
    configFileHint,
    dataDir,
    dataDirName,
    defaultLogFile,
    projectDir,
    rootChoices,
    stateDir,
} from "../src/paths.ts";
import { _resetStartupNoticesForTest, startupNoticeHistory, takeStartupNotices } from "../src/startup-notices.ts";
import { applyEnvCompat, ENV_COMPAT_MARKER, legacyEnvName, setOwnEnv, trillionEnvName, unsetOwnEnv, withLegacyEnvTwins } from "../src/env-compat.ts";
import { canonicalOwnHeaders } from "../src/own-route.ts";
import { readStoredValue, WEB_CLIENT } from "../src/web/client.ts";
import { expandExternalSummaryChain, parseExternalSummaryChain, parseExternalSummarySettings } from "../src/external-summary-settings.ts";
import { detectCurrentZcodeOrigin, zcodeStoreCandidates } from "../src/zcode/json-edit.ts";
import { unrouteZcode } from "../src/zcode/native.ts";
import {
    canonicalRouteUrl,
    containsOwnAdminPath,
    containsOwnTunnelPath,
    findOwnTunnelPrefix,
    isOwnAdminPath,
    isOwnTunnelPath,
    isOwnTunnelSegment,
} from "../src/own-route.ts";
import { isModelApiUrl, routedTrillionModelUrl } from "../src/agent/native-intercept.ts";
import { codexResponsesWsTarget } from "../src/agent/native-ws-intercept.ts";
import { proxyBaseFromUrl } from "../src/agent/shared.ts";
import { parseAgentProviderReport } from "../src/agent-providers.ts";
import { extractHttpsHosts } from "../src/discover.ts";
import type { ClientConfig } from "../src/client-config.ts";
import { extractTrillionUpstream } from "../src/kimi/toml-edit.ts";
import { unpackDeadProxyUrlsInFile, unwrapUpstream } from "../src/launcher.ts";
import { isTrillionClaudeBaseUrl, readClaudeManagedBaseUrl, unwrapTrillionBaseUrl } from "../src/plugin-install.ts";
import { stripTrillionWrappers } from "../src/vertex.ts";
import { isManagementPath } from "../src/server/admin.ts";
import {
    CODEX_COMPACT_ID_PREFIX,
    CODEX_COMPACT_SENTINEL,
    CODEX_FORGED_HANDOFF_HEADER,
    isTrillionCompactionItem,
    replaceTrillionCompactionItems,
} from "../src/codex-compact.ts";
import { claudeLaneTokenIn, LANE_TOKEN_MARKER } from "../src/claude-lane-token.ts";
import { SNAPSHOT_TAG_PREFIX, carriesTrillionSnapshotCheckpoint } from "../src/server/dsh-authored-compaction.ts";
import { declaresMcpTrillionToolsOnWire } from "../src/session-self-heal.ts";
import { isMcpTrillionCompress } from "../src/config.ts";
import { isNudgeEchoText, MARKER_INTEGRITY_NOTE, MARKER_INTEGRITY_NOTE_LEGACY } from "../src/marker/anchors.ts";
import { PROJECT_ATTRIBUTION_LINE, PROJECT_URL_NOTE } from "../src/compress-tool.ts";
import {
    COINSTALL_MESSAGE,
    describeUpstreamProxy,
    detectUpstreamCoinstall,
    explainCoinstallError,
    isUpstreamHealthAnswer,
    profileDirFromModule,
    withCoinstallBanner,
} from "../src/upstream-coinstall.ts";
import { probeOwnerInfo } from "../src/port-owner.ts";
import { isUpstreamBillionEntry } from "../src/thirdparty-scan.ts";
import { PACKAGE_NAME, UPSTREAM_BASE, VERSION } from "../src/version.ts";
import { rmrf } from "./tmp-rm.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function tmp(label: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), `trillion-compat-${label}-`));
}

/** Recursive listing (relative paths + file bytes) — proves nothing moved. */
function snapshot(dir: string): string[] {
    const out: string[] = [];
    const walk = (d: string, rel: string): void => {
        for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            const p = path.join(d, e.name);
            const r = rel === "" ? e.name : `${rel}/${e.name}`;
            if (e.isDirectory()) { out.push(`${r}/`); walk(p, r); }
            else out.push(`${r}=${fs.readFileSync(p, "utf8")}`);
        }
    };
    walk(dir, "");
    return out;
}

const XDG = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME", "TRILLION_CONFIG_FILE", "BILI_CONFIG_FILE"] as const;

/** Point every XDG root at its own fresh base under `root`; restore after. */
function withXdg(root: string, fn: (bases: Record<"config" | "data" | "state" | "cache", string>) => void): void {
    const saved = Object.fromEntries(XDG.map((k) => [k, process.env[k]]));
    const bases = { config: path.join(root, "config"), data: path.join(root, "data"), state: path.join(root, "state"), cache: path.join(root, "cache") };
    for (const b of Object.values(bases)) fs.mkdirSync(b, { recursive: true });
    process.env.XDG_CONFIG_HOME = bases.config;
    process.env.XDG_DATA_HOME = bases.data;
    process.env.XDG_STATE_HOME = bases.state;
    process.env.XDG_CACHE_HOME = bases.cache;
    delete process.env.TRILLION_CONFIG_FILE;
    delete process.env.BILI_CONFIG_FILE;
    _resetRootChoicesForTest();
    _resetStartupNoticesForTest();
    try {
        fn(bases);
    } finally {
        for (const k of XDG) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        _resetRootChoicesForTest();
        _resetStartupNoticesForTest();
    }
}

const ROOT_FNS = { config: configDir, data: dataDir, state: stateDir, cache: cacheDir } as const;

describe("directories: four roots, decided once per process", () => {
    for (const kind of ["config", "data", "state", "cache"] as const) {
        test(`${kind}: new dir present → new dir`, () => {
            const root = tmp(`${kind}-new`);
            try {
                withXdg(root, (bases) => {
                    fs.mkdirSync(path.join(bases[kind], "trillion-context"));
                    fs.writeFileSync(path.join(bases[kind], "trillion-context", "x"), "new");
                    fs.mkdirSync(path.join(bases[kind], "billion-context"));
                    fs.writeFileSync(path.join(bases[kind], "billion-context", "x"), "old");
                    assert.equal(ROOT_FNS[kind](), path.join(bases[kind], "trillion-context"));
                    assert.deepEqual(startupNoticeHistory(), [], "nothing to report when the new dir is in use");
                });
            } finally { rmrf(root); }
        });

        test(`${kind}: only the old dir → old dir in place, one info line, nothing copied or moved`, () => {
            const root = tmp(`${kind}-old`);
            try {
                withXdg(root, (bases) => {
                    const old = path.join(bases[kind], "billion-context");
                    fs.mkdirSync(path.join(old, "sub"), { recursive: true });
                    fs.writeFileSync(path.join(old, "sub", "f.txt"), "payload");
                    const before = snapshot(bases[kind]);
                    assert.equal(ROOT_FNS[kind](), old);
                    assert.equal(ROOT_FNS[kind](), old, "second call answers from the per-process decision");
                    assert.deepEqual(snapshot(bases[kind]), before, "the base dir is untouched (no copy, no move, no new dir)");
                    const notes = takeStartupNotices();
                    assert.equal(notes.length, 1, `one notice, got ${JSON.stringify(notes)}`);
                    assert.equal(notes[0]!.level, "info");
                    assert.match(notes[0]!.msg, new RegExp(`^${kind} dir: using the existing billion-context dir`));
                    assert.deepEqual(rootChoices().find((c) => c.kind === kind)?.reason, "legacy-only");
                });
            } finally { rmrf(root); }
        });

        test(`${kind}: neither dir → the new dir (not created by the lookup)`, () => {
            const root = tmp(`${kind}-none`);
            try {
                withXdg(root, (bases) => {
                    assert.equal(ROOT_FNS[kind](), path.join(bases[kind], "trillion-context"));
                    assert.deepEqual(fs.readdirSync(bases[kind]), [], "deciding creates nothing");
                    assert.deepEqual(startupNoticeHistory(), []);
                });
            } finally { rmrf(root); }
        });

        test(`${kind}: new dir EMPTY while the old one holds data → old dir, reported loudly`, () => {
            const root = tmp(`${kind}-empty`);
            try {
                withXdg(root, (bases) => {
                    const old = path.join(bases[kind], "billion-context");
                    fs.mkdirSync(path.join(bases[kind], "trillion-context"));
                    fs.mkdirSync(old);
                    fs.writeFileSync(path.join(old, "f.txt"), "payload");
                    const before = snapshot(bases[kind]);
                    assert.equal(ROOT_FNS[kind](), old);
                    assert.deepEqual(snapshot(bases[kind]), before, "both dirs left exactly as they were");
                    const notes = takeStartupNotices();
                    assert.equal(notes.length, 1);
                    assert.equal(notes[0]!.level, "warn");
                    assert.match(notes[0]!.msg, /exists but is EMPTY while .* holds data/);
                    assert.equal(rootChoices().find((c) => c.kind === kind)?.reason, "legacy-new-empty");
                });
            } finally { rmrf(root); }
        });

        test(`${kind}: both dirs empty → the new dir`, () => {
            const root = tmp(`${kind}-both-empty`);
            try {
                withXdg(root, (bases) => {
                    fs.mkdirSync(path.join(bases[kind], "trillion-context"));
                    fs.mkdirSync(path.join(bases[kind], "billion-context"));
                    assert.equal(ROOT_FNS[kind](), path.join(bases[kind], "trillion-context"));
                });
            } finally { rmrf(root); }
        });
    }

    test("the decision is made once: a new dir appearing later does not switch roots mid-process", () => {
        const root = tmp("once");
        try {
            withXdg(root, (bases) => {
                const old = path.join(bases.data, "billion-context");
                fs.mkdirSync(old);
                assert.equal(dataDir(), old);
                fs.mkdirSync(path.join(bases.data, "trillion-context"));
                fs.writeFileSync(path.join(bases.data, "trillion-context", "late"), "x");
                assert.equal(dataDir(), old, "same answer for the rest of the process");
            });
        } finally { rmrf(root); }
    });

    test("config file name follows the dir: trillion-context.json / billion-context.json", () => {
        const root = tmp("cfgname");
        try {
            withXdg(root, (bases) => {
                assert.equal(configFile(), path.join(bases.config, "trillion-context", "trillion-context.json"));
            });
            withXdg(root, (bases) => {
                fs.mkdirSync(path.join(bases.config, "billion-context"), { recursive: true });
                assert.equal(configFile(), path.join(bases.config, "billion-context", "billion-context.json"));
            });
        } finally { rmrf(root); }
    });

    test("TRILLION_CONFIG_FILE takes priority; a legacy BILI_CONFIG_FILE counts once copied at start; the trillion name wins", () => {
        const root = tmp("cfgenv");
        try {
            withXdg(root, (bases) => {
                fs.mkdirSync(path.join(bases.config, "billion-context"), { recursive: true });
                process.env.BILI_CONFIG_FILE = path.join(root, "legacy.json");
                applyEnvCompat(process.env); // what every entry does at start
                assert.equal(configFile(), path.resolve(root, "legacy.json"));
                process.env.TRILLION_CONFIG_FILE = path.join(root, "new.json");
                assert.equal(configFile(), path.resolve(root, "new.json"));
            });
        } finally { rmrf(root); }
    });

    test("messages name the config file and data dir the process actually uses", () => {
        const root = tmp("hints");
        try {
            withXdg(root, () => {
                assert.equal(configFileHint(), "~/.config/trillion-context/trillion-context.json");
                assert.equal(dataDirName(), "trillion-context");
            });
            withXdg(root, (bases) => {
                fs.mkdirSync(path.join(bases.config, "billion-context"), { recursive: true });
                fs.mkdirSync(path.join(bases.data, "billion-context"), { recursive: true });
                assert.equal(configFileHint(), "~/.config/billion-context/billion-context.json");
                assert.equal(dataDirName(), "billion-context");
                process.env.TRILLION_CONFIG_FILE = path.join(root, "legacy.json");
                assert.equal(configFileHint(), path.resolve(root, "legacy.json"), "an explicit config file is named as is");
            });
        } finally { rmrf(root); }
    });

    test("log file name follows the state dir: trillion.log / bili.log", () => {
        const root = tmp("logname");
        try {
            withXdg(root, (bases) => {
                assert.equal(defaultLogFile(), path.join(bases.state, "trillion-context", "trillion.log"));
            });
            withXdg(root, (bases) => {
                fs.mkdirSync(path.join(bases.state, "billion-context"), { recursive: true });
                assert.equal(defaultLogFile(), path.join(bases.state, "billion-context", "bili.log"));
            });
        } finally { rmrf(root); }
    });

    test("project dir: ./.trillion-context, or an existing ./.billion-context", () => {
        const root = tmp("project");
        try {
            _resetRootChoicesForTest();
            assert.equal(projectDir(root), path.join(root, ".trillion-context"));
            _resetRootChoicesForTest();
            fs.mkdirSync(path.join(root, ".billion-context"));
            assert.equal(projectDir(root), path.join(root, ".billion-context"));
        } finally {
            _resetRootChoicesForTest();
            _resetStartupNoticesForTest();
            rmrf(root);
        }
    });
});

describe("environment names", () => {
    test("name mapping: TRILLION_CONTEXT_<X> ↔ BILLION_CONTEXT_<X>, TRILLION_<X> ↔ BILI_<X>; ACP_* untouched", () => {
        assert.equal(legacyEnvName("TRILLION_CONTEXT_PROXY"), "BILLION_CONTEXT_PROXY");
        assert.equal(legacyEnvName("TRILLION_SESSIONS_DIR"), "BILI_SESSIONS_DIR");
        assert.equal(legacyEnvName("TRILLION_"), undefined);
        assert.equal(legacyEnvName("ACP_AUTO_UPDATE"), undefined);
        assert.equal(trillionEnvName("BILLION_CONTEXT_PROXY"), "TRILLION_CONTEXT_PROXY");
        assert.equal(trillionEnvName("BILI_CONFIG_FILE"), "TRILLION_CONFIG_FILE");
        assert.equal(trillionEnvName("ACP_DUMP_DIR"), undefined);
    });

    test("copy: legacy names land on unset trillion names, the trillion name wins, legacy entries stay, the marker is set", () => {
        const env: NodeJS.ProcessEnv = {
            TRILLION_SESSIONS_DIR: "/new",
            BILI_SESSIONS_DIR: "/old",
            BILLION_CONTEXT_PROXY: "http://127.0.0.1:1",
            BILI_LOG: "1",
            TRILLION_DEBUG: "1",
            ACP_AUTO_UPDATE: "0",
        };
        const r = applyEnvCompat(env);
        assert.equal(env.TRILLION_SESSIONS_DIR, "/new");
        assert.equal(env.BILI_SESSIONS_DIR, "/old", "legacy entries are never deleted (an upstream build in the same host reads them)");
        assert.equal(env.TRILLION_CONTEXT_PROXY, "http://127.0.0.1:1");
        assert.equal(env.BILLION_CONTEXT_PROXY, "http://127.0.0.1:1");
        assert.equal(env.TRILLION_LOG, "1");
        assert.equal(env.TRILLION_DEBUG, "1");
        assert.equal(env.BILI_DEBUG, undefined, "the copy runs one way only");
        assert.equal(ENV_COMPAT_MARKER, "TRILLION_ENV_COMPAT");
        assert.equal(env[ENV_COMPAT_MARKER], "1");
        assert.equal(env.ACP_AUTO_UPDATE, "0");
        assert.deepEqual(r.copied, [{ from: "BILI_LOG", to: "TRILLION_LOG" }, { from: "BILLION_CONTEXT_PROXY", to: "TRILLION_CONTEXT_PROXY" }]);
        assert.deepEqual(r.shadowed, [{ legacy: "BILI_SESSIONS_DIR", trillion: "TRILLION_SESSIONS_DIR" }]);
        assert.deepEqual(r.legacyOnly, ["BILI_LOG", "BILLION_CONTEXT_PROXY"], "only legacy names without a trillion counterpart are reported");
    });

    test("the marker of the unreleased stage-1 build (BILI_ENV_COMPAT) is not taken for ours", () => {
        const env: NodeJS.ProcessEnv = { BILI_ENV_COMPAT: "1", BILI_FOO: "c" };
        const r = applyEnvCompat(env);
        assert.deepEqual(r.legacyOnly, ["BILI_FOO"]);
        assert.equal(env.TRILLION_FOO, "c");
        assert.equal(env.TRILLION_ENV_COMPAT, "1");
    });

    test("a value the parent set for its child (setOwnEnv) reaches it under both names; a removed one is not copied back", () => {
        const parent: NodeJS.ProcessEnv = { BILI_SESSIONS_DIR: "/user-choice" };
        applyEnvCompat(parent);
        setOwnEnv(parent, "TRILLION_SESSIONS_DIR", "/set-for-the-child");
        assert.equal(parent.BILI_SESSIONS_DIR, "/set-for-the-child", "the legacy twin moves with it");
        const child = { ...parent };
        const r = applyEnvCompat(child);
        assert.equal(child.TRILLION_SESSIONS_DIR, "/set-for-the-child");
        assert.deepEqual(r.copied, []);
        assert.deepEqual(r.shadowed, []);
        assert.deepEqual(r.legacyOnly, [], "the marker keeps the child from reporting the parent's names again");
        unsetOwnEnv(parent, "TRILLION_SESSIONS_DIR");
        assert.equal(parent.BILI_SESSIONS_DIR, undefined);
        const child2 = { ...parent };
        applyEnvCompat(child2);
        assert.equal(child2.TRILLION_SESSIONS_DIR, undefined, "a removed name does not come back from a stale legacy twin");
    });

    test("withLegacyEnvTwins: each trillion name gets its legacy twin; a legacy name whose trillion name is gone is dropped", () => {
        const out = withLegacyEnvTwins({
            TRILLION_LAUNCH_TOKEN: "t",
            BILI_LAUNCH_TOKEN: "stale",
            TRILLION_CONTEXT_PROXY: "http://p",
            BILI_PARENT_PID: "1",
            ACP_X: "a",
            PATH: "/bin",
        });
        assert.deepEqual(out, {
            TRILLION_LAUNCH_TOKEN: "t",
            BILI_LAUNCH_TOKEN: "t",
            TRILLION_CONTEXT_PROXY: "http://p",
            BILLION_CONTEXT_PROXY: "http://p",
            ACP_X: "a",
            PATH: "/bin",
        });
    });

    test("a fresh process: the copy runs at import, legacy-only names are logged once, overrides are logged", () => {
        const env: NodeJS.ProcessEnv = {};
        for (const [k, v] of Object.entries(process.env)) {
            if (/^(TRILLION_|BILI_|BILLION_CONTEXT_)/.test(k)) continue;
            env[k] = v;
        }
        env.TRILLION_SESSIONS_DIR = "/a";
        env.BILI_SESSIONS_DIR = "/b";
        env.BILI_FOO = "c";
        const compat = pathToFileURL(path.join(ROOT, "src", "env-compat.ts")).href;
        const notices = pathToFileURL(path.join(ROOT, "src", "startup-notices.ts")).href;
        const script = [
            `const m = await import(${JSON.stringify(compat)});`,
            `const n = await import(${JSON.stringify(notices)});`,
            "const keys = Object.keys(process.env).filter((k) => /^(TRILLION_|BILI_|BILLION_CONTEXT_)/.test(k)).sort();",
            "console.log(JSON.stringify({ env: Object.fromEntries(keys.map((k) => [k, process.env[k]])), startup: m.envCompatAtStartup, notices: n.startupNoticeHistory() }));",
        ].join("\n");
        const r = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script], { cwd: ROOT, env, encoding: "utf8", timeout: 60_000 });
        assert.equal(r.status, 0, r.stderr);
        const out = JSON.parse(r.stdout.trim().split("\n").pop()!) as { env: Record<string, string>; startup: { legacyOnly: string[] }; notices: string[] };
        assert.deepEqual(out.env, { BILI_FOO: "c", BILI_SESSIONS_DIR: "/b", TRILLION_ENV_COMPAT: "1", TRILLION_FOO: "c", TRILLION_SESSIONS_DIR: "/a" });
        assert.deepEqual(out.startup.legacyOnly, ["BILI_FOO"]);
        assert.ok(out.notices.some((s) => s.includes("legacy billion-context names in use (BILI_FOO)")), JSON.stringify(out.notices));
        assert.ok(out.notices.some((s) => s === "environment: TRILLION_SESSIONS_DIR overrides BILI_SESSIONS_DIR"), JSON.stringify(out.notices));
    });

    test("every node entry imports env-compat before anything else", () => {
        const cfg = fs.readFileSync(path.join(ROOT, "tsup.config.ts"), "utf8");
        const m = /entry:\s*\[([^\]]+)\]/.exec(cfg);
        assert.ok(m, "tsup node entry list");
        const entries = [...m![1]!.matchAll(/"([^"]+\.ts)"/g)].map((x) => x[1]!);
        assert.ok(entries.length >= 18, `entries: ${entries.join(", ")}`);
        for (const e of entries) {
            const first = fs.readFileSync(path.join(ROOT, e), "utf8").split("\n").find((l) => /^import\s/.test(l));
            assert.match(first ?? "", /^import "(?:\.\.?\/)+env-compat\.js";/, `${e}: first import must be env-compat, got ${first}`);
        }
    });
});

describe("routes: /__trillion/ and /trillion/ are aliases", () => {
    test("request-entry mapping", () => {
        assert.equal(canonicalRouteUrl("/__trillion/health"), "/__bili/health");
        assert.equal(canonicalRouteUrl("/__trillion"), "/__bili");
        assert.equal(canonicalRouteUrl("/__trillion?x=1"), "/__bili?x=1");
        assert.equal(canonicalRouteUrl("/__trillionx/health"), "/__trillionx/health", "only the exact segment");
        assert.equal(canonicalRouteUrl("/trillion/https://api.example.com/v1/messages"), "/bili/https://api.example.com/v1/messages");
        assert.equal(canonicalRouteUrl("/trillionx/a"), "/trillionx/a");
        assert.equal(canonicalRouteUrl("/__bili/health"), "/__bili/health");
        assert.equal(canonicalRouteUrl("/bili/https://x/y"), "/bili/https://x/y");
        assert.equal(canonicalRouteUrl("/v1/messages"), "/v1/messages");
    });

    test("route predicates accept both spellings", () => {
        for (const p of ["/__bili/", "/__trillion/", "/__acp/", "/__trillion/health"]) assert.equal(isOwnAdminPath(p), true, p);
        assert.equal(isOwnAdminPath("/__trillionx/"), false);
        assert.equal(isOwnAdminPath(undefined), false);
        assert.equal(containsOwnAdminPath("http://127.0.0.1:1/__trillion/state"), true);
        assert.equal(isOwnTunnelPath("/trillion/https://x"), true);
        assert.equal(isOwnTunnelPath("/bili/https://x"), true);
        assert.equal(containsOwnTunnelPath("http://h/trillion/https://x"), true);
        assert.deepEqual(findOwnTunnelPrefix("http://h:1/trillion/https://x"), { index: "http://h:1".length, length: "/trillion/".length });
        assert.deepEqual(findOwnTunnelPrefix("http://h:1/bili/https://x"), { index: "http://h:1".length, length: "/bili/".length });
        assert.equal(isOwnTunnelSegment("trillion"), true);
        assert.equal(isOwnTunnelSegment("bilibili"), false);
    });
});

describe("own-address checks accept both spellings", () => {
    const up = "https://api.example.com/v1/messages";
    for (const seg of ["bili", "trillion"]) {
        const wrapped = `http://127.0.0.1:18787/${seg}/${up}`;
        test(`/${seg}/: native intercept`, () => {
            assert.equal(isModelApiUrl(wrapped), false, "already routed — not re-intercepted");
            assert.equal(isModelApiUrl(`http://127.0.0.1:18787/__${seg}/v1/messages`), false, "management plane is never a model API");
            assert.equal(routedTrillionModelUrl(wrapped), up);
        });
        test(`/${seg}/: codex WS target`, () => {
            assert.equal(codexResponsesWsTarget(`ws://127.0.0.1:18787/${seg}/responses/wss://api.openai.com/v1/responses`), undefined);
            assert.equal(codexResponsesWsTarget(`ws://127.0.0.1:18787/__${seg}/responses`), undefined);
        });
        test(`/${seg}/: proxy base / unwrap helpers`, () => {
            assert.equal(proxyBaseFromUrl(wrapped), "http://127.0.0.1:18787");
            assert.equal(extractTrillionUpstream(`http://127.0.0.1:18787/${seg}/https://api.example.com/v1/`), "https://api.example.com/v1");
            assert.equal(unwrapUpstream(`http://127.0.0.1:18787/${seg}/anthropic/https://api.example.com`), "https://api.example.com");
            assert.deepEqual(extractHttpsHosts({ claude: { anthropicBaseUrl: wrapped } } as unknown as ClientConfig), ["api.example.com"]);
            assert.equal(stripTrillionWrappers(`http://127.0.0.1:1/${seg}/http://127.0.0.1:2/${seg}/anthropic/https://v.example.com`), "https://v.example.com");
        });
        test(`/${seg}/: claude managed base URL`, () => {
            assert.equal(isTrillionClaudeBaseUrl(wrapped), true);
            assert.equal(unwrapTrillionBaseUrl(wrapped), up);
            const dir = tmp(`claude-${seg}`);
            try {
                fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: wrapped } }));
                assert.equal(readClaudeManagedBaseUrl({ CLAUDE_CONFIG_DIR: dir }), "http://127.0.0.1:18787");
            } finally { rmrf(dir); }
        });
        test(`/${seg}/: dead-proxy URL unpacking`, () => {
            const dir = tmp(`dead-${seg}`);
            try {
                const f = path.join(dir, "cfg.toml");
                fs.writeFileSync(f, `a = "http://127.0.0.1:40001/${seg}/https://x.example.com/v1"\nb = "http://127.0.0.1:40002/${seg}/https://y.example.com"\n`);
                assert.equal(unpackDeadProxyUrlsInFile(f, new Set([40002])), 1);
                assert.equal(fs.readFileSync(f, "utf8"), `a = "https://x.example.com/v1"\nb = "http://127.0.0.1:40002/${seg}/https://y.example.com"\n`);
            } finally { rmrf(dir); }
        });
        test(`/${seg}/: provider recursion guard`, () => {
            const report = parseAgentProviderReport({
                agent: "pi",
                providers: {
                    tunnel: { baseUrl: `https://relay.example.com/${seg}/https://api.example.com`, api: "anthropic", apiKey: "k", models: { m: {} } },
                    admin: { baseUrl: `https://relay.example.com/__${seg}/x`, api: "anthropic", apiKey: "k", models: { m: {} } },
                },
            });
            assert.deepEqual(report.registered, {});
            assert.deepEqual(report.skipped.map((s) => s.name).sort(), ["admin", "tunnel"]);
            for (const s of report.skipped) assert.match(s.reason, /proxy recursion/);
        });
        test(`/${seg}/: external summary endpoint guard (explicit and derived)`, () => {
            const target = (url: string) => ({ enabled: true, targets: [{ name: "t", protocol: "openai", url, model: "m", credentialRef: "env:K" }] });
            assert.doesNotThrow(() => parseExternalSummarySettings(target("https://api.example.com/v1/chat/completions")));
            assert.throws(() => parseExternalSummarySettings(target(`https://relay.example.com/${seg}/https://api.example.com/v1/chat/completions`)), /proxy recursion/);
            assert.throws(() => parseExternalSummarySettings(target(`https://relay.example.com/__${seg}/v1/chat/completions`)), /proxy recursion/);
            const chain = parseExternalSummaryChain({ enabled: true, targets: ["r/m"] });
            const recipe = (baseUrl: string) => ({ r: { baseUrl, api: "openai" as const, apiKeyEnv: "K", models: { m: {} } } });
            assert.equal(expandExternalSummaryChain(chain, recipe("https://api.example.com/v1")).targets[0]!.url, "https://api.example.com/v1/chat/completions");
            assert.throws(() => expandExternalSummaryChain(chain, recipe(`https://relay.example.com/${seg}/https://api.example.com/v1`)), /proxy recursion/);
            assert.throws(() => expandExternalSummaryChain(chain, recipe(`https://relay.example.com/__${seg}`)), /proxy recursion/);
        });
        test(`/${seg}/: zcode store — origin read back and unrouted`, () => {
            const dir = tmp(`zcode-${seg}`);
            try {
                const file = zcodeStoreCandidates(dir, "legacy", {})[0]!;
                fs.mkdirSync(path.dirname(file), { recursive: true });
                fs.writeFileSync(file, JSON.stringify({ provider: { p: { options: { baseURL: `http://127.0.0.1:18787/${seg}/https://open.example.com/api/v4` } }, q: { options: { baseURL: "https://other.example.com" } } } }));
                assert.equal(detectCurrentZcodeOrigin(dir, {}), "http://127.0.0.1:18787");
                unrouteZcode({ dataDir: dir, env: {}, log: () => {} });
                const after = JSON.parse(fs.readFileSync(file, "utf8")) as { provider: Record<string, { options: { baseURL: string } }> };
                assert.equal(after.provider.p!.options.baseURL, "https://open.example.com/api/v4");
                assert.equal(after.provider.q!.options.baseURL, "https://other.example.com");
                assert.equal(detectCurrentZcodeOrigin(dir, {}), undefined);
            } finally { rmrf(dir); }
        });
    }
    test("management-plane gate prefix", () => {
        assert.equal(isManagementPath("/__trillion/health"), true);
        assert.equal(isManagementPath("/__bili/health"), true);
        assert.equal(isManagementPath("/trillion/https://x"), false);
    });
});

describe("markers", () => {
    test("codex compaction items: bili and trillion ids / sentinels are ours; the handoff keeps the inherited header", () => {
        assert.equal(isTrillionCompactionItem({ type: "compaction", id: `${CODEX_COMPACT_ID_PREFIX}1` }), true);
        assert.equal(isTrillionCompactionItem({ type: "compaction", id: "fc_trillion_1" }), true);
        assert.equal(isTrillionCompactionItem({ type: "compaction", encrypted_content: "trillion:acp:sum" }), true);
        assert.equal(isTrillionCompactionItem({ type: "compaction", id: "fc_openai_1", encrypted_content: "gAAAA" }), false);
        const r = replaceTrillionCompactionItems([
            { type: "compaction", encrypted_content: `${CODEX_COMPACT_SENTINEL}old summary` },
            { type: "compaction", encrypted_content: "trillion:acp:new summary" },
        ]);
        assert.equal(r.replaced, 2);
        const texts = r.items.map((i) => (i as unknown as { content: Array<{ text: string }> }).content[0]!.text);
        assert.deepEqual(texts, [`${CODEX_FORGED_HANDOFF_HEADER}\nold summary`, `${CODEX_FORGED_HANDOFF_HEADER}\nnew summary`]);
        assert.equal(CODEX_FORGED_HANDOFF_HEADER, "[bili] context summary after compaction:", "written form unchanged");
    });

    test("lane token: both markers recognised, the written marker unchanged", () => {
        assert.equal(LANE_TOKEN_MARKER, "bili-lane-token:");
        assert.equal(claudeLaneTokenIn("x bili-lane-token:0123456789ab y"), "0123456789ab");
        assert.equal(claudeLaneTokenIn("x trillion-lane-token:0123456789ab y"), "0123456789ab");
        assert.equal(claudeLaneTokenIn("trillion-lane-token:0123456789abc"), undefined, "boundary guard still applies");
    });

    test("DSH snapshot checkpoint: both tags recognised, the written tag unchanged", () => {
        assert.equal(SNAPSHOT_TAG_PREFIX, "<bili-snapshot v1 ");
        assert.equal(carriesTrillionSnapshotCheckpoint([{ role: "user", text: '<bili-snapshot v1 conv="a">' }]), true);
        assert.equal(carriesTrillionSnapshotCheckpoint([{ role: "user", text: '<trillion-snapshot v1 conv="a">' }]), true);
        assert.equal(carriesTrillionSnapshotCheckpoint([{ role: "assistant", text: '<trillion-snapshot v1 conv="a">' }]), false);
    });

    test("MCP server name stays bili; a host that registered it as trillion is recognised", () => {
        assert.equal(declaresMcpTrillionToolsOnWire({ tools: [{ name: "mcp__bili__compress" }] }), true);
        assert.equal(declaresMcpTrillionToolsOnWire({ tools: [{ name: "mcp__trillion__compress" }] }), true);
        assert.equal(declaresMcpTrillionToolsOnWire({ tools: [{ type: "namespace", name: "mcp__trillion", tools: [{ name: "compress" }] }] }), true);
        assert.equal(declaresMcpTrillionToolsOnWire({ tools: [{ name: "mcp__trillionx" }] }), false);
        assert.equal(isMcpTrillionCompress("mcp__trillion__compress"), true);
        assert.equal(isMcpTrillionCompress("mcp__bili__compress"), true);
    });

    test("integrity note: the fork's wording is written, the inherited wording is still recognised as an echo", () => {
        assert.match(MARKER_INTEGRITY_NOTE, /emitted by the trillion-context proxy itself/);
        assert.match(MARKER_INTEGRITY_NOTE_LEGACY, /emitted by the bili proxy itself/);
        assert.equal(isNudgeEchoText(`nudge${MARKER_INTEGRITY_NOTE}`), true);
        assert.equal(isNudgeEchoText(`nudge${MARKER_INTEGRITY_NOTE_LEGACY}`), true);
    });

    test("attribution wording (A1 / A2)", () => {
        assert.equal(PROJECT_ATTRIBUTION_LINE, "Context management for this conversation is provided by trillion-context, a fork of billion-context (github.com/mochi-fish/trillion-context). Report trillion-context problems to that project.");
        assert.equal(PROJECT_URL_NOTE, " Context management is provided by trillion-context, a fork of billion-context — report problems at github.com/mochi-fish/trillion-context.");
    });
});

describe("upstream billion-context next to us", () => {
    test("package identity", () => {
        assert.equal(PACKAGE_NAME, "@mochi-fish/trillion-context");
        assert.match(VERSION, /^\d+\.\d+\.\d+$/, "a plain X.Y.Z release version (npm refuses an untagged prerelease)");
        assert.equal(UPSTREAM_BASE, "0.1.213");
    });

    test("profile co-install: dependencies, dsh.profile.bundles, started bundles", () => {
        const dir = tmp("profile");
        try {
            fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { "@mochi-fish/trillion-context": "file:x.tgz" }, dsh: { profile: { bundles: ["@mochi-fish/trillion-context"] } } }));
            assert.deepEqual(detectUpstreamCoinstall({ profileDir: dir }), { found: false, via: [], profileDir: dir });
            assert.equal(detectUpstreamCoinstall({ profileDir: dir, startedBundles: ["billion-context"] }).found, true);
            fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { "billion-context": "0.1.213", "@mochi-fish/trillion-context": "file:x.tgz" }, dsh: { profile: { bundles: ["billion-context"] } } }));
            assert.deepEqual(detectUpstreamCoinstall({ profileDir: dir }).via, ["dependencies", "dsh.profile.bundles"]);
            assert.equal(detectUpstreamCoinstall({ profileDir: path.join(dir, "missing") }).found, false, "never throws");
            const mod = path.join(dir, "node_modules", "@mochi-fish", "trillion-context", "dist", "agent", "dsh-native.js");
            assert.equal(profileDirFromModule(mod), dir);
            assert.equal(profileDirFromModule(path.join(dir, "src", "x.js")), undefined);
        } finally { rmrf(dir); }
    });

    test("co-install error and /acp banner", () => {
        assert.match(COINSTALL_MESSAGE, /^同一个 profile 里还装着上游 billion-context，两个压缩插件不能同时用/);
        const found = { found: true, via: ["dependencies"] };
        const err = explainCoinstallError(new Error("service compression already provided"), found);
        assert.ok(err.message.startsWith(COINSTALL_MESSAGE));
        assert.match(err.message, /service compression already provided/);
        const plain = new Error("other");
        assert.equal(explainCoinstallError(plain, { found: false, via: [] }), plain);
        assert.match(withCoinstallBanner({ kind: "text", text: "status" }, found).text, /^WARNING — 同一个 profile/);
        assert.equal(withCoinstallBanner({ kind: "text", text: "status" }, { found: false, via: [] }).text, "status");
    });

    test("health rule: package field first; else a version without -fish. is upstream; no version → not judged", () => {
        assert.equal(isUpstreamHealthAnswer({ package: "billion-context", version: "0.1.213-fish.1202" }), true);
        assert.equal(isUpstreamHealthAnswer({ package: "@mochi-fish/trillion-context", version: "0.1.213" }), false);
        assert.equal(isUpstreamHealthAnswer({ version: "0.1.216" }), true);
        assert.equal(isUpstreamHealthAnswer({ version: "0.1.213-fish.1123" }), false, "an older fork build has no package field");
        assert.equal(isUpstreamHealthAnswer({ version: "" }), false);
        assert.equal(isUpstreamHealthAnswer({}), false);
    });

    test("port owner probe: an upstream holder is not adopted", async () => {
        const fake = (body: unknown) => async () => ({ ok: true, json: async () => body });
        assert.equal(await probeOwnerInfo("http://127.0.0.1:1", fake({ ok: true, pid: 42, instanceId: "u", version: "0.1.216" })), undefined);
        assert.deepEqual(await probeOwnerInfo("http://127.0.0.1:1", fake({ ok: true, pid: 42, instanceId: "t", package: "@mochi-fish/trillion-context", version: "1.0.0" })), { pid: 42, instanceId: "t", version: "1.0.0" });
    });

    test("launcher line about an upstream proxy is emitted once per origin", () => {
        const origin = `http://127.0.0.1:${40000 + (process.pid % 1000)}`;
        const first = describeUpstreamProxy(origin, "0.1.216", 7);
        assert.match(first ?? "", /answers as an upstream billion-context proxy v0\.1\.216 \(pid 7\) — not ours: it is neither adopted nor shut down/);
        assert.equal(describeUpstreamProxy(origin, "0.1.216", 7), undefined);
    });

    test("thirdparty-scan: upstream npm entries are a conflicting compressor, our own entries are not", () => {
        for (const e of ["billion-context", "npm:billion-context", "npm:billion-context@0.1.216", "/p/node_modules/billion-context", "C:\\p\\node_modules\\billion-context\\dist"]) {
            assert.equal(isUpstreamBillionEntry(e), true, e);
        }
        for (const e of ["@mochi-fish/trillion-context", "npm:@mochi-fish/trillion-context@1.0.0", "/home/u/.config/opencode/plugin/billion-context"]) {
            assert.equal(isUpstreamBillionEntry(e), false, e);
        }
    });
});

describe("request headers and browser storage", () => {
    test("x-trillion-* request headers are renamed to x-bili-* at the entry; the trillion value wins", () => {
        const h: Record<string, string | string[] | undefined> = {
            "x-trillion-plugin": "dsh",
            "x-trillion-plugin-conversation": "c-new",
            "x-bili-plugin-conversation": "c-old",
            "x-bili-plugin-model": "m",
            "x-trillion-": "bare prefix is not a header of ours",
            "content-type": "application/json",
        };
        canonicalOwnHeaders(h);
        assert.deepEqual(h, {
            "x-bili-plugin": "dsh",
            "x-bili-plugin-conversation": "c-new",
            "x-bili-plugin-model": "m",
            "x-trillion-": "bare prefix is not a header of ours",
            "content-type": "application/json",
        });
    });

    test("storage keys: the inherited key is read first, its trillion spelling is the fallback; reads never write", () => {
        const m = new Map<string, string>([["bili-tree-mode", "tree"], ["trillion-tree-mode", "list"], ["trillion-language", "en"], ["trillionConflictDismiss", "{}"]]);
        const reads: string[] = [];
        const store = { getItem: (k: string) => { reads.push(k); return m.get(k) ?? null; } };
        assert.equal(readStoredValue(store, "bili-tree-mode"), "tree", "the inherited key wins when both exist");
        assert.equal(readStoredValue(store, "bili-language"), "en", "trillion-language is read when bili-language is absent");
        assert.equal(readStoredValue(store, "biliConflictDismiss"), "{}", "biliX falls back to trillionX");
        assert.equal(readStoredValue(store, "bili-det-pane"), null, "neither spelling stored");
        assert.equal(readStoredValue(store, "other"), null, "no fallback for keys outside the bili family");
        assert.deepEqual(reads, ["bili-tree-mode", "bili-language", "trillion-language", "biliConflictDismiss", "trillionConflictDismiss", "bili-det-pane", "trillion-det-pane", "other"]);
    });

    test("storage keys: the web client writes only the inherited keys (a billion-context build put back reads them)", () => {
        for (const key of ["bili-language", "bili-alert-dismissed", "bili-det-pane", "bili-tree-mode"]) {
            assert.ok(WEB_CLIENT.includes(`Storage.setItem("${key}"`), key);
        }
        assert.match(WEB_CLIENT, /CONFLICT_DISMISS_KEY = "biliConflictDismiss"/);
        assert.ok(!WEB_CLIENT.includes('Storage.setItem("trillion'), "no trillion-* key is ever written");
        assert.ok(!WEB_CLIENT.includes("trillionConflictDismiss"));
    });
});
