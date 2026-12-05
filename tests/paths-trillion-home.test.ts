// mochi-fish/trillion-context#5: TRILLION_HOME relocates all four roots at once
// and never reuses an existing billion-context dir in place.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { _resetRootChoicesForTest, cacheDir, configDir, configFile, dataDir, defaultLogFile, sessionsDir, stateDir } from "../src/paths.ts";

const KEYS = ["TRILLION_HOME", "TRILLION_CONFIG_FILE", "TRILLION_SESSIONS_DIR", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"] as const;

function withEnv(env: Partial<Record<(typeof KEYS)[number], string>>, fn: () => void): void {
    const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    try {
        for (const k of KEYS) delete process.env[k];
        Object.assign(process.env, env);
        _resetRootChoicesForTest();
        fn();
    } finally {
        for (const k of KEYS) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
        _resetRootChoicesForTest();
    }
}

test("TRILLION_HOME puts config/data/state/cache under one dir, even with a legacy billion-context dir present", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-home-"));
    try {
        const xdg = path.join(tmp, "xdg");
        for (const sub of ["config", "share", "state", "cache"]) {
            const legacy = path.join(xdg, sub, "billion-context");
            fs.mkdirSync(legacy, { recursive: true });
            fs.writeFileSync(path.join(legacy, "keep.txt"), "live data");
        }
        const home = path.join(tmp, "sandbox");
        withEnv({
            TRILLION_HOME: home,
            XDG_CONFIG_HOME: path.join(xdg, "config"),
            XDG_DATA_HOME: path.join(xdg, "share"),
            XDG_STATE_HOME: path.join(xdg, "state"),
            XDG_CACHE_HOME: path.join(xdg, "cache"),
        }, () => {
            assert.equal(configDir(), path.join(home, "config"));
            assert.equal(dataDir(), path.join(home, "data"));
            assert.equal(stateDir(), path.join(home, "state"));
            assert.equal(cacheDir(), path.join(home, "cache"));
            assert.equal(configFile(), path.join(home, "config", "trillion-context.json"));
            assert.equal(sessionsDir(), path.join(home, "data", "sessions"));
            assert.equal(defaultLogFile(), path.join(home, "state", "trillion.log"));
        });
        // without it, the same XDG bases fall back to the legacy dirs in place (unchanged behaviour)
        withEnv({
            XDG_CONFIG_HOME: path.join(xdg, "config"),
            XDG_DATA_HOME: path.join(xdg, "share"),
            XDG_STATE_HOME: path.join(xdg, "state"),
            XDG_CACHE_HOME: path.join(xdg, "cache"),
        }, () => {
            assert.equal(dataDir(), path.join(xdg, "share", "billion-context"));
            assert.equal(stateDir(), path.join(xdg, "state", "billion-context"));
        });
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});

test("TRILLION_CONFIG_FILE and TRILLION_SESSIONS_DIR still win under TRILLION_HOME; blank TRILLION_HOME is unset", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "tc-home-"));
    try {
        const file = path.join(tmp, "elsewhere", "c.json");
        const sess = path.join(tmp, "sess");
        withEnv({ TRILLION_HOME: path.join(tmp, "h"), TRILLION_CONFIG_FILE: file, TRILLION_SESSIONS_DIR: sess }, () => {
            assert.equal(configFile(), file);
            assert.equal(sessionsDir(), sess);
            assert.equal(dataDir(), path.join(tmp, "h", "data"));
        });
        withEnv({ TRILLION_HOME: "   ", XDG_DATA_HOME: path.join(tmp, "x") }, () => {
            assert.equal(dataDir(), path.join(tmp, "x", "trillion-context"));
        });
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
});
