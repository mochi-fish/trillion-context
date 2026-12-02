/** trillion-context environment-name compatibility.
 *
 *  Imported FIRST by every node entry (tsup entries), before any module that
 *  reads the environment at evaluation time. The code base reads the
 *  trillion names; the names inherited from billion-context are still honoured
 *  by copying them over here:
 *
 *    BILLION_CONTEXT_<X>  →  TRILLION_CONTEXT_<X>
 *    BILI_<X>             →  TRILLION_<X>
 *
 *  The trillion name wins when both are set. Legacy entries are COPIED, never
 *  deleted: an upstream billion-context loaded into the same host process
 *  still reads them. ACP_* names are shared with other tools and left alone.
 *
 *  Because the legacy names stay in the environment, every place that writes
 *  or deletes one of our names for a child process goes through setOwnEnv /
 *  unsetOwnEnv (or withLegacyEnvTwins for a whole env object): both spellings
 *  change together, so a child — this version or an older one — never sees a
 *  stale legacy value, and a deliberately removed name is not copied back from
 *  its legacy twin by the child's own fold.
 *
 *  When only legacy names are set, one log line lists them (once per process
 *  tree: the marker below rides into children, whose legacy twins were written
 *  by this code, not by the user). */
import { pushStartupNotice } from "./startup-notices.js";

/** Marker set once the fold ran in an ancestor process. */
export const ENV_COMPAT_MARKER = "TRILLION_ENV_COMPAT";
/** The marker's name in the stage-1 build (never released; ignored). */
const OLD_MARKER = "BILI_ENV_COMPAT";

interface EnvCompatResult {
    /** Legacy names copied onto a trillion name that was not set. */
    copied: Array<{ from: string; to: string }>;
    /** Legacy names set next to a different trillion value (trillion wins). */
    shadowed: Array<{ legacy: string; trillion: string }>;
    /** Legacy names that were set without a trillion counterpart. */
    legacyOnly: string[];
}

/** Map one trillion name to its legacy name; undefined when it is not one. */
export function legacyEnvName(name: string): string | undefined {
    if (name === ENV_COMPAT_MARKER) return undefined;
    if (name.startsWith("TRILLION_CONTEXT_") && name.length > "TRILLION_CONTEXT_".length) return "BILLION_CONTEXT_" + name.slice("TRILLION_CONTEXT_".length);
    if (name.startsWith("TRILLION_") && name.length > "TRILLION_".length) return "BILI_" + name.slice("TRILLION_".length);
    return undefined;
}

/** Map one legacy name to its trillion name; undefined when it is not one. */
export function trillionEnvName(name: string): string | undefined {
    if (name === OLD_MARKER) return undefined;
    if (name.startsWith("BILLION_CONTEXT_") && name.length > "BILLION_CONTEXT_".length) return "TRILLION_CONTEXT_" + name.slice("BILLION_CONTEXT_".length);
    if (name.startsWith("BILI_") && name.length > "BILI_".length) return "TRILLION_" + name.slice("BILI_".length);
    return undefined;
}

type Env = Record<string, string | undefined>;

/** Copy legacy names onto unset trillion names in `env` (mutates it). */
export function applyEnvCompat(env: Env = process.env): EnvCompatResult {
    const copied: EnvCompatResult["copied"] = [];
    const shadowed: EnvCompatResult["shadowed"] = [];
    for (const from of Object.keys(env).sort()) {
        const to = trillionEnvName(from);
        if (to === undefined) continue;
        const value = env[from];
        if (value === undefined) continue;
        if (env[to] === undefined) {
            env[to] = value;
            copied.push({ from, to });
        } else if (env[to] !== value) {
            shadowed.push({ legacy: from, trillion: to });
        }
    }
    const inherited = env[ENV_COMPAT_MARKER] === "1";
    env[ENV_COMPAT_MARKER] = "1";
    return { copied, shadowed: inherited ? [] : shadowed, legacyOnly: inherited ? [] : copied.map((c) => c.from) };
}

/** Set one of our names and its legacy twin together. `undefined` removes both. */
export function setOwnEnv(env: Env, name: string, value: string | undefined): void {
    const legacy = legacyEnvName(name);
    if (value === undefined) {
        delete env[name];
        if (legacy !== undefined) delete env[legacy];
        return;
    }
    env[name] = value;
    if (legacy !== undefined) env[legacy] = value;
}

/** Remove one of our names and its legacy twin. */
export function unsetOwnEnv(env: Env, name: string): void {
    setOwnEnv(env, name, undefined);
}

/** A copy of `env` whose legacy names mirror its trillion names exactly:
 *  each trillion name gets its legacy twin, and a legacy name whose trillion
 *  name is absent is dropped (the trillion one was removed on purpose). For
 *  env objects handed to a child that may run an older build. */
export function withLegacyEnvTwins<T extends Env>(env: T): T {
    const out: Env = { ...env };
    for (const k of Object.keys(out)) {
        const t = trillionEnvName(k);
        if (t !== undefined && out[t] === undefined) delete out[k];
    }
    for (const k of Object.keys(out)) {
        const legacy = legacyEnvName(k);
        if (legacy === undefined) continue;
        if (out[k] === undefined) delete out[legacy];
        else out[legacy] = out[k];
    }
    return out as T;
}

const result = applyEnvCompat(process.env);
if (result.legacyOnly.length > 0) {
    const shown = result.legacyOnly.slice(0, 12).join(", ") + (result.legacyOnly.length > 12 ? `, … (${result.legacyOnly.length} total)` : "");
    pushStartupNotice("info", `environment: legacy billion-context names in use (${shown}); they keep working — the documented names are TRILLION_* / TRILLION_CONTEXT_*`);
}
for (const s of result.shadowed) {
    pushStartupNotice("info", `environment: ${s.trillion} overrides ${s.legacy}`);
}

/** What the fold did when this module was first evaluated (diagnostics). */
export const envCompatAtStartup: EnvCompatResult = result;
