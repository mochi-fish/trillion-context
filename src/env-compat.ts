/** trillion-context environment-name compatibility.
 *
 *  Imported FIRST by every node entry (tsup entries), before any module that
 *  reads the environment at evaluation time. The code base keeps reading the
 *  names it inherited from billion-context (BILI_* / BILLION_CONTEXT_*); the
 *  documented trillion names are folded onto them here:
 *
 *    TRILLION_CONTEXT_<X>  →  BILLION_CONTEXT_<X>
 *    TRILLION_<X>          →  BILI_<X>
 *
 *  The new name wins when both are set. After folding, every TRILLION_* entry
 *  is DELETED from process.env, so a child process inherits only the BILI_*
 *  value its parent decided on — an inherited stale TRILLION_* copy could
 *  otherwise override a value the parent deliberately set for the child.
 *  ACP_* names are shared with other tools and left alone.
 *
 *  When only legacy names are set, one log line lists them (once per process
 *  tree: the marker below rides into children, whose BILI_* values were set by
 *  this code, not by the user). */
import { pushStartupNotice } from "./startup-notices.js";

/** Marker set once the fold ran in an ancestor process. */
export const ENV_COMPAT_MARKER = "BILI_ENV_COMPAT";

interface EnvCompatResult {
    /** TRILLION_* names folded onto a legacy name. */
    folded: Array<{ from: string; to: string; overrode: boolean }>;
    /** Legacy names that were set without a trillion counterpart. */
    legacyOnly: string[];
}

/** Map one trillion name to its legacy name; undefined when it is not one. */
export function legacyEnvName(name: string): string | undefined {
    if (name.startsWith("TRILLION_CONTEXT_") && name.length > "TRILLION_CONTEXT_".length) return "BILLION_CONTEXT_" + name.slice("TRILLION_CONTEXT_".length);
    if (name.startsWith("TRILLION_") && name.length > "TRILLION_".length) return "BILI_" + name.slice("TRILLION_".length);
    return undefined;
}

/** Map one legacy name to its documented trillion name; undefined when it is not one. */
export function trillionEnvName(name: string): string | undefined {
    if (name.startsWith("BILLION_CONTEXT_") && name.length > "BILLION_CONTEXT_".length) return "TRILLION_CONTEXT_" + name.slice("BILLION_CONTEXT_".length);
    if (name.startsWith("BILI_") && name.length > "BILI_".length) return "TRILLION_" + name.slice("BILI_".length);
    return undefined;
}

/** Fold TRILLION_* onto the legacy names in `env` (mutates it). */
export function applyEnvCompat(env: NodeJS.ProcessEnv = process.env): EnvCompatResult {
    const folded: EnvCompatResult["folded"] = [];
    const trillionNames = Object.keys(env).filter((k) => legacyEnvName(k) !== undefined);
    const covered = new Set<string>();
    for (const from of trillionNames) {
        const to = legacyEnvName(from)!;
        const value = env[from];
        const overrode = env[to] !== undefined && env[to] !== value;
        if (value !== undefined) env[to] = value;
        delete env[from];
        covered.add(to);
        folded.push({ from, to, overrode });
    }
    const inherited = env[ENV_COMPAT_MARKER] === "1";
    const legacyOnly = inherited
        ? []
        : Object.keys(env).filter((k) => k !== ENV_COMPAT_MARKER && trillionEnvName(k) !== undefined && !covered.has(k)).sort();
    env[ENV_COMPAT_MARKER] = "1";
    return { folded, legacyOnly };
}

const result = applyEnvCompat(process.env);
if (result.legacyOnly.length > 0) {
    const shown = result.legacyOnly.slice(0, 12).join(", ") + (result.legacyOnly.length > 12 ? `, … (${result.legacyOnly.length} total)` : "");
    pushStartupNotice("info", `environment: legacy billion-context names in use (${shown}); they keep working — the documented names are TRILLION_* / TRILLION_CONTEXT_*`);
}
for (const f of result.folded) {
    if (f.overrode) pushStartupNotice("info", `environment: ${f.from} overrides ${f.to}`);
}

/** What the fold did when this module was first evaluated (diagnostics). */
export const envCompatAtStartup: EnvCompatResult = result;
