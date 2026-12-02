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
import { registerCompactionDisable, type CompactionDisableHost } from "./dsh-compaction-disable.js";
import { COINSTALL_MESSAGE, detectUpstreamCoinstall, explainCoinstallError, noteUpstreamCoinstall, profileDirFromModule } from "../upstream-coinstall.js";
import { fileURLToPath } from "node:url";
import { pushStartupNotice } from "../startup-notices.js";

type PluginContext = CompactionDisableHost;

export const name = "trillion-context-compaction-gate";
export const inject: string[] = [];

export function apply(ctx: PluginContext): void {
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
}
