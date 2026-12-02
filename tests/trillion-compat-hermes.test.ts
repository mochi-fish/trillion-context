// trillion-context 0.1.213-fish.1202: the hermes Python plugin carries its own
// copy of the migration rules (src/paths.ts, src/env-compat.ts,
// src/upstream-coinstall.ts). Each scenario runs the plugin module in a fresh
// python subprocess so the import-time env fold sees exactly the env we hand it.
import test, { describe } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rmrf } from "./tmp-rm.ts";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN = path.join(ROOT, "hermes-plugin", "__init__.py");

function findPython(): string | null {
    for (const cand of ["python3", "python"]) {
        const r = spawnSync(cand, ["--version"], { encoding: "utf8" });
        if (!r.error && r.status === 0) return cand;
    }
    return null;
}
const PY = findPython();

const DRIVER = String.raw`
import importlib.util
import json
import logging
import os
import sys
from pathlib import Path

scenario, plugin, base = sys.argv[1], sys.argv[2], Path(sys.argv[3])
messages = []

class Grab(logging.Handler):
    def emit(self, record):
        messages.append((record.levelname, record.getMessage()))

root = logging.getLogger()
root.setLevel(logging.INFO)
root.addHandler(Grab())

spec = importlib.util.spec_from_file_location("bc_hermes_compat", plugin)
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

out = {}
if scenario == "env":
    keys = sorted(k for k in os.environ if k.startswith(("TRILLION_", "BILI_", "BILLION_CONTEXT_")))
    out["env"] = {k: os.environ[k] for k in keys}
    out["log"] = [m for _, m in messages if "environment:" in m]
    own = {"BILI_X": "old", "BILI_LAUNCH_TOKEN": "stale"}
    mod.set_own_env(own, "TRILLION_LAUNCH_TOKEN", "t")
    mod.set_own_env(own, "TRILLION_CONTEXT_PROXY", "http://p")
    out["own_set"] = dict(own)
    mod.set_own_env(own, "TRILLION_CONTEXT_PROXY", None)
    out["own_unset"] = dict(own)
elif scenario == "roots":
    def case(name, make):
        b = base / name
        b.mkdir(parents=True)
        make(b)
        def listing():
            return sorted((str(p.relative_to(b)), p.read_text() if p.is_file() else None) for p in b.rglob("*"))
        before = listing()
        mod._root_choices.clear()
        del messages[:]
        first = mod.choose_root("data", b)
        unchanged = listing() == before
        levels = [lvl for lvl, m in messages if "dir:" in m]
        # a new dir with data appearing later does not switch the decision
        (b / "trillion-context").mkdir(exist_ok=True)
        (b / "trillion-context" / "late").write_text("x")
        again = mod.choose_root("data", b)
        out[name] = {"dir": first.name, "same_again": first == again, "levels": levels, "unchanged": unchanged}
    def old_with_data(b):
        (b / "billion-context").mkdir()
        (b / "billion-context" / "f.txt").write_text("payload")
    case("new", lambda b: ((b / "trillion-context").mkdir(), (b / "trillion-context" / "x").write_text("n"), old_with_data(b)))
    case("old-only", old_with_data)
    case("neither", lambda b: None)
    case("new-empty", lambda b: ((b / "trillion-context").mkdir(), old_with_data(b)))
    # the config file follows its dir; TRILLION_CONFIG_FILE wins (a legacy BILI_CONFIG_FILE is copied onto it at import)
    cfg = base / "cfg"
    (cfg / "billion-context").mkdir(parents=True)
    os.environ["XDG_CONFIG_HOME"] = str(cfg)
    os.environ.pop("TRILLION_CONFIG_FILE", None)
    os.environ.pop("BILI_CONFIG_FILE", None)
    mod._root_choices.clear()
    out["config_legacy"] = str(mod.config_file_path().relative_to(cfg))
    cfg2 = base / "cfg2"
    cfg2.mkdir()
    os.environ["XDG_CONFIG_HOME"] = str(cfg2)
    mod._root_choices.clear()
    out["config_fresh"] = str(mod.config_file_path().relative_to(cfg2))
    os.environ["BILI_CONFIG_FILE"] = str(base / "legacy.json")
    mod.apply_env_compat(os.environ)
    out["config_bili_env"] = mod.config_file_path().name
    os.environ["TRILLION_CONFIG_FILE"] = str(base / "new.json")
    out["config_trillion_env"] = mod.config_file_path().name
    st = base / "st"
    (st / "billion-context").mkdir(parents=True)
    os.environ["XDG_STATE_HOME"] = str(st)
    mod._root_choices.clear()
    out["state_dir"] = mod.state_dir().name
elif scenario == "health":
    cases = [
        {"package": "billion-context", "version": "0.1.213-fish.1202"},
        {"package": "@mochi-fish/trillion-context", "version": "0.1.213"},
        {"version": "0.1.216"},
        {"version": "0.1.213-fish.1123"},
        {"version": ""},
        {},
        "not-a-dict",
    ]
    out["verdicts"] = [mod.is_upstream_health(c) for c in cases]
    del messages[:]
    mod.note_upstream("http://127.0.0.1:1", {"version": "0.1.216", "pid": 7})
    mod.note_upstream("http://127.0.0.1:1", {"version": "0.1.216", "pid": 7})
    out["note_lines"] = len([m for _, m in messages if "upstream" in m])
print(json.dumps(out))
`;

function run(scenario: string, extraEnv: Record<string, string> = {}): Record<string, unknown> {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), `trillion-compat-hermes-${scenario}-`));
    try {
        const driver = path.join(base, "driver.py");
        fs.writeFileSync(driver, DRIVER);
        const env: NodeJS.ProcessEnv = {};
        for (const [k, v] of Object.entries(process.env)) if (!/^(TRILLION_|BILI_|BILLION_CONTEXT_)/.test(k)) env[k] = v;
        const work = path.join(base, "work");
        fs.mkdirSync(work);
        // -B: no __pycache__ next to the plugin source in the checkout.
        const r = spawnSync(PY!, ["-I", "-B", driver, scenario, PLUGIN, work], {
            encoding: "utf8",
            timeout: 60_000,
            env: { ...env, XDG_STATE_HOME: path.join(base, "xdg-state"), XDG_DATA_HOME: path.join(base, "xdg-data"), XDG_CONFIG_HOME: path.join(base, "xdg-config"), ...extraEnv },
        });
        assert.equal(r.status, 0, `driver failed: ${r.error?.message ?? ""} ${r.stderr}`);
        return JSON.parse(r.stdout.trim().split("\n").pop()!) as Record<string, unknown>;
    } finally {
        rmrf(base);
    }
}

describe("hermes python plugin: migration rules", { skip: PY === null && "no python3/python interpreter" }, () => {
    test("env at import: legacy names copied onto unset TRILLION_* (new name wins), legacy kept, legacy-only names logged", () => {
        const out = run("env", { TRILLION_SESSIONS_DIR: "/a", BILI_SESSIONS_DIR: "/b", BILI_FOO: "c", TRILLION_CONTEXT_PROXY: "http://127.0.0.1:9" });
        assert.deepEqual(out.env, {
            BILI_FOO: "c",
            BILI_SESSIONS_DIR: "/b",
            TRILLION_CONTEXT_PROXY: "http://127.0.0.1:9",
            TRILLION_ENV_COMPAT: "1",
            TRILLION_FOO: "c",
            TRILLION_SESSIONS_DIR: "/a",
        });
        const log = out.log as string[];
        assert.ok(log.some((m) => m.includes("legacy billion-context names in use (BILI_FOO)")), JSON.stringify(log));
        assert.ok(log.some((m) => m.includes("TRILLION_SESSIONS_DIR overrides BILI_SESSIONS_DIR")), JSON.stringify(log));
    });

    test("env: a child that inherits the marker copies but does not report the parent's names again", () => {
        const out = run("env", { TRILLION_ENV_COMPAT: "1", BILI_FOO: "c" });
        assert.deepEqual(out.log, []);
        assert.equal((out.env as Record<string, string>).TRILLION_FOO, "c");
    });

    test("env: the marker of the unreleased stage-1 build (BILI_ENV_COMPAT) is not taken for ours", () => {
        const out = run("env", { BILI_ENV_COMPAT: "1", BILI_FOO: "c" });
        const log = out.log as string[];
        assert.ok(log.some((m) => m.includes("legacy billion-context names in use (BILI_FOO)")), JSON.stringify(log));
        assert.equal((out.env as Record<string, string>).TRILLION_ENV_COMPAT, "1");
    });

    test("env: set_own_env writes and removes our names under both spellings", () => {
        const out = run("env");
        assert.deepEqual(out.own_set, { BILI_X: "old", BILI_LAUNCH_TOKEN: "t", TRILLION_LAUNCH_TOKEN: "t", TRILLION_CONTEXT_PROXY: "http://p", BILLION_CONTEXT_PROXY: "http://p" });
        assert.deepEqual(out.own_unset, { BILI_X: "old", BILI_LAUNCH_TOKEN: "t", TRILLION_LAUNCH_TOKEN: "t" });
    });

    test("roots: new / old-only / neither / new-empty, decided once, nothing moved; config and state follow the dir", () => {
        const out = run("roots");
        assert.deepEqual(out["new"], { dir: "trillion-context", same_again: true, levels: [], unchanged: true });
        assert.deepEqual(out["old-only"], { dir: "billion-context", same_again: true, levels: ["INFO"], unchanged: true });
        assert.deepEqual(out["neither"], { dir: "trillion-context", same_again: true, levels: [], unchanged: true });
        assert.deepEqual(out["new-empty"], { dir: "billion-context", same_again: true, levels: ["WARNING"], unchanged: true });
        assert.equal(out.config_legacy, path.join("billion-context", "billion-context.json"));
        assert.equal(out.config_fresh, path.join("trillion-context", "trillion-context.json"));
        assert.equal(out.config_bili_env, "legacy.json");
        assert.equal(out.config_trillion_env, "new.json");
        assert.equal(out.state_dir, "billion-context");
    });

    test("upstream health rule and the once-per-origin note", () => {
        const out = run("health");
        assert.deepEqual(out.verdicts, [true, false, true, false, false, false, false]);
        assert.equal(out.note_lines, 1);
    });
});
