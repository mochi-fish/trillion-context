import { readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { pushStartupNotice } from "./startup-notices.js";

/** XDG base-directory paths for trillion-context.
 *
 *  Follows the XDG Base Directory Specification so the proxy lands in the
 *  conventional Linux/macOS locations instead of a bespoke ~/.bili/:
 *
 *    config (user-edited, dotfile-managed):
 *      $XDG_CONFIG_HOME/trillion-context/trillion-context.json
 *      default: ~/.config/trillion-context/trillion-context.json
 *
 *    data (persisted session state, grows over time):
 *      $XDG_DATA_HOME/trillion-context/sessions/
 *      default: ~/.local/share/trillion-context/sessions/
 *
 *  Migration from billion-context (trillion-context is a fork of it): each of
 *  the four roots (config, data, state, cache) is decided ONCE per process and
 *  base directory, nothing is copied, moved or deleted:
 *    - the new `trillion-context` dir exists            → use it;
 *    - only the old `billion-context` dir exists        → keep using the old
 *      dir in place (one log line says so);
 *    - neither exists                                   → the new dir;
 *    - the new dir exists but is EMPTY while the old dir is not → the old dir,
 *      reported loudly once (something created an empty new dir; the data
 *      lives in the old one).
 *  The config file name follows its dir: `billion-context.json` inside the old
 *  dir, `trillion-context.json` inside the new one; the log file likewise
 *  (`bili.log` / `trillion.log`).
 *
 *  Env overrides (highest priority) are kept so test runners and container
 *  setups can relocate everything without touching the config file:
 *  TRILLION_HOME (all four roots at once, see homeRoot), TRILLION_CONFIG_FILE,
 *  TRILLION_SESSIONS_DIR, XDG_CONFIG_HOME / XDG_DATA_HOME / XDG_STATE_HOME /
 *  XDG_CACHE_HOME (the legacy BILI_CONFIG_FILE / BILI_SESSIONS_DIR are copied
 *  onto them at start, src/env-compat.ts). */

const DIR_NAME = "trillion-context";
const LEGACY_DIR_NAME = "billion-context";
const CONFIG_FILE_NAME = "trillion-context.json";
const LEGACY_CONFIG_FILE_NAME = "billion-context.json";
export const LOG_FILE_NAME = "trillion.log";
export const LEGACY_LOG_FILE_NAME = "bili.log";

type RootKind = "config" | "data" | "state" | "cache" | "project";

interface RootChoice {
    dir: string;
    legacy: boolean;
    reason: "new" | "legacy-only" | "legacy-new-empty" | "fresh";
}

const choices = new Map<string, RootChoice>();

function isDir(p: string): boolean {
    try {
        return statSync(p).isDirectory();
    } catch {
        return false;
    }
}

function exists(p: string): boolean {
    try {
        statSync(p);
        return true;
    } catch {
        return false;
    }
}

function isEmptyDir(p: string): boolean {
    try {
        return readdirSync(p).length === 0;
    } catch {
        return false;
    }
}

/** Pick `<base>/trillion-context` or `<base>/billion-context` for one root.
 *  Decided once per (kind, base) per process. `newName` / `oldName` default to
 *  the XDG dir names; the project-level packs dir passes the dotted names. */
export function chooseRootDir(kind: RootKind, base: string, newName = DIR_NAME, oldName = LEGACY_DIR_NAME): RootChoice {
    const key = `${kind}\0${base}\0${newName}`;
    const hit = choices.get(key);
    if (hit) return hit;
    const fresh = path.join(base, newName);
    const old = path.join(base, oldName);
    let choice: RootChoice;
    if (exists(fresh)) {
        if (isDir(fresh) && isEmptyDir(fresh) && isDir(old) && !isEmptyDir(old)) {
            choice = { dir: old, legacy: true, reason: "legacy-new-empty" };
            pushStartupNotice("warn", `${kind} dir: ${fresh} exists but is EMPTY while ${old} holds data — using ${old}. Remove the empty ${newName} dir, or move the contents of ${oldName} into it, to settle on one dir.`, true);
        } else {
            choice = { dir: fresh, legacy: false, reason: "new" };
        }
    } else if (isDir(old)) {
        choice = { dir: old, legacy: true, reason: "legacy-only" };
        pushStartupNotice("info", `${kind} dir: using the existing billion-context dir ${old} in place (no ${newName} dir yet; nothing is copied or moved)`);
    } else {
        choice = { dir: fresh, legacy: false, reason: "fresh" };
    }
    choices.set(key, choice);
    return choice;
}

/** Every root decision made in this process (status / diagnostics). */
export function rootChoices(): Array<RootChoice & { kind: string }> {
    return [...choices.entries()].map(([key, c]) => ({ kind: key.split("\0")[0], ...c }));
}

/** Test seam: forget every decision (the next call decides again). */
export function _resetRootChoicesForTest(): void {
    choices.clear();
}

/** mochi-fish/trillion-context#5: TRILLION_HOME puts the config, data, state
 *  and cache roots at `<TRILLION_HOME>/config`, `/data`, `/state`, `/cache`
 *  — no XDG lookup, no in-place reuse of an old billion-context dir. It is the
 *  one switch for a trial run that must not touch a live install's data (the
 *  legacy rule above would otherwise pick the existing billion-context dirs).
 *  TRILLION_CONFIG_FILE and TRILLION_SESSIONS_DIR still win for their file /
 *  dir. */
function homeRoot(kind: Exclude<RootKind, "project">): string | undefined {
    const v = process.env.TRILLION_HOME;
    if (!v || v.trim().length === 0) return undefined;
    return path.join(path.resolve(v.trim()), kind);
}

function xdg(envVar: string, fallback: string): string {
    const v = process.env[envVar];
    if (v && v.length > 0) return path.resolve(v);
    return path.join(homedir(), fallback);
}

/** Root dir of `kind` under an explicit base (callers that resolve XDG
 *  themselves from an injected env object). */
export function rootDirUnder(kind: Exclude<RootKind, "project">, base: string): string {
    return chooseRootDir(kind, base).dir;
}

/** Root config dir: user-editable configuration lives here. */
export function configDir(): string {
    return homeRoot("config") ?? chooseRootDir("config", xdg("XDG_CONFIG_HOME", ".config")).dir;
}

/** Config file name inside a given config dir: the name follows the dir. */
function configFileNameFor(dir: string): string {
    return path.basename(dir) === LEGACY_DIR_NAME ? LEGACY_CONFIG_FILE_NAME : CONFIG_FILE_NAME;
}

/** Main config file path. */
export function configFile(): string {
    const env = process.env.TRILLION_CONFIG_FILE;
    if (env && env.length > 0) return path.resolve(env);
    const dir = configDir();
    return path.join(dir, configFileNameFor(dir));
}

/** Root data dir: persistent session state lives here. */
export function dataDir(): string {
    return homeRoot("data") ?? chooseRootDir("data", xdg("XDG_DATA_HOME", ".local/share")).dir;
}

/** The config file as messages name it: the conventional `~/.config/<dir>/<file>`
 *  form, with the dir and file names following this process's config-root
 *  decision (a host still on the old dir is told
 *  `~/.config/billion-context/billion-context.json`); an explicit
 *  TRILLION_CONFIG_FILE (or the legacy BILI_CONFIG_FILE) is named as is. */
export function configFileHint(): string {
    const env = process.env.TRILLION_CONFIG_FILE;
    if (env && env.length > 0) return path.resolve(env);
    const dir = configDir();
    return `~/.config/${path.basename(dir)}/${configFileNameFor(dir)}`;
}

/** Name of the data root dir this process uses (`trillion-context`, or
 *  `billion-context` when the old dir is kept in place), for messages that
 *  name its conventional location. */
export function dataDirName(): string {
    return path.basename(dataDir());
}

/** Sessions dir: one JSON file per session. */
export function sessionsDir(): string {
    const env = process.env.TRILLION_SESSIONS_DIR;
    if (env && env.length > 0) return path.resolve(env);
    return path.join(dataDir(), "sessions");
}

/** Root cache dir: transient/ephemeral data (update-check throttle, etc.). */
export function cacheDir(): string {
    return homeRoot("cache") ?? chooseRootDir("cache", xdg("XDG_CACHE_HOME", ".cache")).dir;
}

/** Root state dir: log files and other per-host state. */
export function stateDir(): string {
    return homeRoot("state") ?? chooseRootDir("state", xdg("XDG_STATE_HOME", ".local/state")).dir;
}

/** Log file name inside a given state dir: the name follows the dir. */
function logFileNameFor(dir: string): string {
    return path.basename(dir) === LEGACY_DIR_NAME ? LEGACY_LOG_FILE_NAME : LOG_FILE_NAME;
}

/** Default log file path. */
export function defaultLogFile(): string {
    const dir = stateDir();
    return path.join(dir, logFileNameFor(dir));
}

/** Both rotated-log basenames a reader should try next to a given log file
 *  (`<name>.old` first, then `<name>`). */
export function logFileCandidates(logFile: string): string[] {
    return [logFile + ".old", logFile];
}

/** Project-local dir (`./.trillion-context`, or an existing
 *  `./.billion-context` when only that one is there). */
export function projectDir(cwd: string = process.cwd()): string {
    return chooseRootDir("project", cwd, "." + DIR_NAME, "." + LEGACY_DIR_NAME).dir;
}

/** Last-detected routing bypass for the claude lane (#2290): written by the
 *  SessionStart hook when the session environment indicates the managed
 *  ANTHROPIC_BASE_URL will not be honored (e.g. Claude Desktop overrides it),
 *  read by `trillion doctor` to surface the finding after the fact. */
export function claudeRoutingWarningFile(): string {
    return path.join(stateDir(), "claude-routing-warning.json");
}
/** Body-dump dir (ACP_DUMP_BODY / TRILLION_DUMP_4XX): ACP_DUMP_DIR override first,
 *  else the XDG state dir so dumps co-locate with the log file on every platform. */
export function dumpsDir(): string {
    const env = process.env.ACP_DUMP_DIR;
    if (env && env.length > 0) return env;
    return path.join(stateDir(), "dumps");
}

/** CA dir: root CA + dynamically-signed host certificates for MITM mode.
 *  Lives under the data dir (the private key is sensitive but regenerable).
 *  Created lazily by ca.ts on first MITM use. */
export function caDir(): string {
    return path.join(dataDir(), "ca");
}
