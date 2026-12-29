// #3662: the always-on half of the #3354 compaction gate. trillion-context used to
// own BOTH the load-time overlay and the service the four web-profile presets
// inject — so disabling or kill-switching it removed the service and left the
// presets pending forever, bricking session creation. The overlay now lives in
// this separate entry, which has no dependencies of its own and therefore
// activates whenever the bundle patch / launcher overlay is mounted, whatever
// trillion-context's state. It registers the transform and provides the gate
// service atomically (the #3354 ordering guarantee survives the split);
// WHETHER the transform actually disables rows is decided per process by the
// verdict trillion-context declares — see dsh-compaction-disable.ts.
import "../env-compat.js"; // trillion-context: fold TRILLION_* env names first (before any module reads the environment)
import {
    hostPlaneOverrideLostWarning,
    hostPlaneRowsMissingAutoFalse,
    registerCompactionDisable,
    type CompactionDisableHost,
} from "./dsh-compaction-disable.js";
import { logHostEvent } from "./host-log.js";
import { dshKillSwitched } from "./native-bootstrap.js";
import { COINSTALL_MESSAGE, detectUpstreamCoinstall, explainCoinstallError, noteUpstreamCoinstall, profileDirFromModule } from "../upstream-coinstall.js";
import { fileURLToPath } from "node:url";
import { pushStartupNotice } from "../startup-notices.js";

/** What the #7113 scan needs from the host loader (never a hard dependency:
 *  a required `loader` here would restore the #3662 failure mode — this entry
 *  would pend and the presets would keep waiting on a service it never
 *  publishes). */
export type LoaderFace = { loader?: { entries?: () => Iterable<unknown> } };

type GateContext = CompactionDisableHost & {
    inject?: (deps: string[], callback: (inner: LoaderFace) => void) => unknown;
};

export const name = "trillion-context-compaction-gate";
export const inject: string[] = [];

/** Boot-time alarm text for a profile whose host-plane override is gone
 *  (null = the declaration survived, or the row is stock-disabled). 用环境变量
 *  停用时，DSH 自带的压缩本来就该开着，不算丢。 */
export function hostPlaneWarningFor(inner: LoaderFace, env: NodeJS.ProcessEnv = process.env): string | null {
    if (dshKillSwitched(env)) return null;
    const entries = inner.loader?.entries?.();
    if (entries === undefined) return null;
    const lost = hostPlaneRowsMissingAutoFalse(entries);
    return lost.length === 0 ? null : hostPlaneOverrideLostWarning(lost);
}

export function apply(ctx: GateContext): void {
    // trillion-context: upstream billion-context in the same profile provides the
    // same service — detect it first so a clash reads as what it is.
    const finding = detectUpstreamCoinstall({ profileDir: profileDirFromModule(fileURLToPath(import.meta.url)) });
    if (finding.found) {
        noteUpstreamCoinstall(finding);
        pushStartupNotice("warn", COINSTALL_MESSAGE + ` (seen in: ${finding.via.join(", ")})`, true);
    }
    try {
        registerCompactionDisable(ctx);
    } catch (err) {
        throw explainCoinstallError(err, finding);
    }
    ctx.inject?.(["loader"], (inner) => {
        const warning = hostPlaneWarningFor(inner);
        if (warning !== null) logHostEvent("warn", "trillion-context-compaction-gate", warning);
    });
}
