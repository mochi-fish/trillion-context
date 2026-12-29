/** trillion-context vs. upstream billion-context living side by side.
 *
 *  trillion-context is a fork of billion-context: same default port, same
 *  service names inside DSH, same proxy protocol. Two things go wrong when both
 *  are installed:
 *
 *   1. In one DSH profile, both bundles mount a compression plugin. They
 *      provide the same cordis service and register the same tool names; the
 *      later one throws. Detected here from the profile's package.json
 *      (dependencies / dsh.profile.bundles) and the host's started-bundle list,
 *      BEFORE our plugin provides anything, so the user gets one clear warning
 *      (log, /acp, settings page) instead of a bare exception.
 *   2. On the machine, an upstream proxy can answer health on the port our
 *      launcher probes. Our launcher must neither adopt it (her traffic would
 *      ride a build we did not ship) nor shut it down (it belongs to someone
 *      else). Our health answer carries a `package` field (1.0.0 on); a responder
 *      without one is ours only when its version carries the `-fish.` tag the
 *      fork's builds before 1.0.0 used (0.1.213-fish.<n>), otherwise upstream. */
import { readFileSync } from "node:fs";
import path from "node:path";

export const UPSTREAM_PACKAGE = "billion-context";

export const COINSTALL_MESSAGE =
    "同一个 profile 里还装着上游 billion-context，两个压缩插件不能同时用。" +
    "The same DSH profile also has the upstream billion-context plugin installed — two compression plugins cannot run together. " +
    "Remove one of them (dsh plugin --profile <name> remove billion-context) and restart DSH.";

interface UpstreamCoinstall {
    found: boolean;
    /** Where it was seen: "dependencies", "dsh.profile.bundles", "startedBundles". */
    via: string[];
    profileDir?: string;
}

/** The DSH profile dir a module file was loaded from: the parent of the
 *  nearest enclosing `node_modules`. undefined when not inside one. */
export function profileDirFromModule(moduleFile: string): string | undefined {
    const parts = path.resolve(moduleFile).split(path.sep);
    const i = parts.lastIndexOf("node_modules");
    if (i <= 0) return undefined;
    return parts.slice(0, i).join(path.sep) || path.sep;
}

function readJson(file: string): Record<string, unknown> | undefined {
    try {
        const doc: unknown = JSON.parse(readFileSync(file, "utf8"));
        return doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>) : undefined;
    } catch {
        return undefined;
    }
}

/** Is upstream billion-context installed next to us? Reads the profile's
 *  package.json (dependencies and dsh.profile.bundles) and, when the host
 *  provides it, its started-bundle list. Never throws. */
export function detectUpstreamCoinstall(opts: { profileDir?: string; startedBundles?: readonly string[] | undefined }): UpstreamCoinstall {
    const via: string[] = [];
    if (opts.profileDir !== undefined) {
        const doc = readJson(path.join(opts.profileDir, "package.json"));
        const deps = doc?.["dependencies"];
        if (deps && typeof deps === "object" && !Array.isArray(deps) && Object.prototype.hasOwnProperty.call(deps, UPSTREAM_PACKAGE)) via.push("dependencies");
        const bundles = ((doc?.["dsh"] as Record<string, unknown> | undefined)?.["profile"] as Record<string, unknown> | undefined)?.["bundles"];
        if (Array.isArray(bundles) && bundles.includes(UPSTREAM_PACKAGE)) via.push("dsh.profile.bundles");
    }
    if (Array.isArray(opts.startedBundles) && opts.startedBundles.includes(UPSTREAM_PACKAGE)) via.push("startedBundles");
    return { found: via.length > 0, via, ...(opts.profileDir !== undefined ? { profileDir: opts.profileDir } : {}) };
}

/** 上游这次是不是真的会跑。装着、写在 bundles 里都不等于会跑：用户可能在
 *  cordis.patch.yml 里把它停用了，版本对不上的 bundle 宿主也会跳过。这时让给它，
 *  两边就都不压缩了。所以先看宿主自己的条目表，读不到再看它报的已启动列表，
 *  都没有（旧宿主）才按 package.json 算。Never throws. */
export function upstreamIsEnabled(
    finding: UpstreamCoinstall,
    host: { loader?: { entries?: () => Iterable<unknown> } | undefined; profileContext?: { startedBundles?: readonly string[] | undefined } | undefined },
): boolean {
    if (!finding.found) return false;
    try {
        const entries = host.loader?.entries?.();
        if (entries !== undefined) {
            let rows = 0;
            for (const entry of entries as Iterable<{ options?: { name?: unknown }; disabled?: unknown } | undefined>) {
                rows += 1;
                if (entry?.options?.name === UPSTREAM_PACKAGE && !entry.disabled) return true;
            }
            // 空表说明这个宿主没把条目放在这里，不能当成「没启用」。
            if (rows > 0) return false;
        }
    } catch {
        // 读不到条目表，往下看别的。
    }
    if (Array.isArray(host.profileContext?.startedBundles)) return host.profileContext.startedBundles.includes(UPSTREAM_PACKAGE);
    return finding.via.includes("startedBundles") || finding.via.includes("dsh.profile.bundles");
}

let current: UpstreamCoinstall = { found: false, via: [] };

/** Record the latest detection (read by /acp and the settings page). */
export function noteUpstreamCoinstall(finding: UpstreamCoinstall): void {
    current = finding;
}

/** The latest detection in this process. */
export function currentUpstreamCoinstall(): UpstreamCoinstall {
    return current;
}

/** /acp banner line, or undefined when nothing was found. */
function upstreamCoinstallBanner(finding: UpstreamCoinstall = current): string | undefined {
    if (!finding.found) return undefined;
    return `WARNING — ${COINSTALL_MESSAGE} (seen in: ${finding.via.join(", ")})`;
}

/** Wrap an error thrown by provide()/register() when upstream is co-installed
 *  into the readable message; other errors pass through unchanged. */
export function explainCoinstallError(err: unknown, finding: UpstreamCoinstall = current): Error {
    const base = err instanceof Error ? err : new Error(String(err));
    if (!finding.found) return base;
    const wrapped = new Error(`${COINSTALL_MESSAGE} (${base.message})`);
    (wrapped as Error & { cause?: unknown }).cause = base;
    return wrapped;
}

/** A /__bili/health answer from an upstream billion-context proxy (not one of
 *  ours): no `package` field and a version without the `-fish.` tag of the
 *  fork's pre-1.0.0 builds, or a `package` naming upstream (every build from
 *  1.0.0 on sends `package`). Answers without a version string are not
 *  judged (pre-#3544 builds and test doubles that carry no generation). */
export function isUpstreamHealthAnswer(data: { package?: unknown; version?: unknown }): boolean {
    if (typeof data.package === "string") return data.package === UPSTREAM_PACKAGE;
    return typeof data.version === "string" && data.version.length > 0 && !data.version.includes("-fish.");
}

const upstreamProxyLogged = new Set<string>();

/** One line per origin per process: the launcher saw an upstream proxy and
 *  left it alone. */
export function describeUpstreamProxy(origin: string, version: unknown, pid: unknown): string | undefined {
    if (upstreamProxyLogged.has(origin)) return undefined;
    upstreamProxyLogged.add(origin);
    return `trillion: ${origin} answers as an upstream billion-context proxy${typeof version === "string" ? ` v${version}` : ""}${typeof pid === "number" ? ` (pid ${pid})` : ""} — not ours: it is neither adopted nor shut down; trillion-context uses its own instance`;
}

/** Prefix the /acp outcome with the co-install banner when upstream is there. */
export function withCoinstallBanner<T extends { kind: string; text: string }>(outcome: T, finding: UpstreamCoinstall = current): T {
    const banner = upstreamCoinstallBanner(finding);
    return banner === undefined ? outcome : { ...outcome, text: `${banner}\n\n${outcome.text}` };
}
