import { DEFAULT_ABSORB_CONFIG, DEFAULT_CCR_CONFIG, defaultPrompts, resolvePrompts, createPackResolver, builtinSource, createDirPackSource, isValidPackName, type AbsorbConfig, type Config, type CcrConfig, type Pack, type PackSurface, type Prompts } from "acp-kernel";
import * as path from "node:path";
import { findRoute, resolveModelEntryOnRoute, sanitizeSessionCompressOverride, type CompressSettings, type NamedProviderRecipe, type ProviderRoutes, type SessionCompressOverride } from "./config.js";
import { configDir, projectDir } from "./paths.js";
import { log as loggerLog } from "./logger.js";
import { expandExternalSummaryChainTolerant, type ExternalSummarySettings } from "./external-summary-settings.js";
import { resolveCompressAtFoldPoint, resolveCompressAtFoldPointClearThinking } from "./knobs.js";
import { shippedPacksSource } from "./chat-pack.js";

export type { CompressSettings } from "./config.js";

/** Resolve a raw `contextLimit` value to an absolute token count.
 *  - `number` → used as-is (absolute window).
 *  - `string` ending in `%` (e.g. `"70%"`) → that fraction of `nativeLimit`.
 *  - any other `string` → parsed as a number (absolute window).
 *  - `undefined` → `nativeLimit` (the model's full window).
 *
 *  `contextLimit` is the **window size** the kernel uses as the denominator for
 *  its usage ratio (`usage = tokens / contextLimit`) — it is NOT a truncation
 *  cap. All ratio-based thresholds (`emergencyThreshold`, truncate) scale off
 *  it, so shrinking it pulls every threshold down proportionally. To leave
 *  headroom, raise/lower `emergencyThreshold` instead. Always returns int ≥ 1. */
export function resolveContextLimitValue(raw: number | string | undefined, nativeLimit: number): number {
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return Math.max(1, Math.floor(raw));
    if (typeof raw === "string") {
        const pct = /^(\d+(?:\.\d+)?)\s*%$/.exec(raw.trim());
        if (pct) return Math.max(1, Math.floor((nativeLimit * Number(pct[1])) / 100));
        const n = Number(raw);
        if (Number.isFinite(n) && n > 0) return Math.floor(n);
    }
    return Math.max(1, Math.floor(nativeLimit));
}

/** Per-field deepest-wins merge of the three compression config levels. An
 *  `undefined` field at a deeper level does NOT clear a value set at a shallower
 *  level — only a defined value overrides. This is what "child covers parent"
 *  means: the merge is per-field, never a whole-object replace. */
export function mergeCompress(
    global?: CompressSettings,
    provider?: CompressSettings,
    model?: CompressSettings,
): CompressSettings {
    const pick = <K extends keyof CompressSettings>(k: K): CompressSettings[K] =>
        model?.[k] ?? provider?.[k] ?? global?.[k];
    // `prompts` is the one nested-object field: merge SUB-field-wise across
    // levels (global → provider → model) instead of whole-object replace, so a
    // model-level override of howToCompressRules does not discard a
    // provider-level compressPhilosophy. The kernel's resolvePrompts then
    // fills any still-missing sub-fields from defaultPrompts.
    const promptLevels = [global?.prompts, provider?.prompts, model?.prompts].filter(Boolean) as Partial<Prompts>[];
    // minCompressRangeChars is the canonical name; minCompressRange is a
    // deprecated alias. Resolve the alias per LEVEL first (same level: new
    // name wins), then deepest defined level wins — so a model-level old-name
    // value still beats a global-level new-name value. The merged output
    // always carries the canonical name only.
    const rangeOf = (s?: CompressSettings): number | undefined => s?.minCompressRangeChars ?? s?.minCompressRange;
    // `absorb` is a second nested-object field, merged sub-field-wise exactly
    // like `prompts`: a model-level minToolTokens must not discard a
    // provider-level excludeTools.
    const absorbLevels = [global?.absorb, provider?.absorb, model?.absorb].filter(Boolean) as NonNullable<CompressSettings["absorb"]>[];
    const ccrLevels = [global?.ccr, provider?.ccr, model?.ccr].filter(Boolean) as NonNullable<CompressSettings["ccr"]>[];
    const searchLevels = [global?.search, provider?.search, model?.search].filter(Boolean) as NonNullable<CompressSettings["search"]>[];
    const reasoningLevels = [global?.reasoning, provider?.reasoning, model?.reasoning].filter(Boolean) as NonNullable<CompressSettings["reasoning"]>[];
    const reasoningGuardLevels = [global?.reasoningGuard, provider?.reasoningGuard, model?.reasoningGuard].filter(Boolean) as NonNullable<CompressSettings["reasoningGuard"]>[];
    const outputSteeringLevels = [global?.outputSteering, provider?.outputSteering, model?.outputSteering].filter(Boolean) as NonNullable<CompressSettings["outputSteering"]>[];
    const priceProfileLevels = [global?.priceProfile, provider?.priceProfile, model?.priceProfile].filter(Boolean) as NonNullable<CompressSettings["priceProfile"]>[];
    // `tierNudgeTokens` is another nested-object field merged sub-field-wise
    // like `absorb`: a model-level t2 must not discard a provider-level t1.
    const tierNudgeLevels = [global?.tierNudgeTokens, provider?.tierNudgeTokens, model?.tierNudgeTokens].filter(Boolean) as NonNullable<CompressSettings["tierNudgeTokens"]>[];
    return {
        modelContextLimit: pick("modelContextLimit"),
        outputHeadroomMaxPct: pick("outputHeadroomMaxPct"),
        maxContextLimit: pick("maxContextLimit"),
        emergencyThresholdPercent: pick("emergencyThresholdPercent"),
        nudgeGrowthTokens: pick("nudgeGrowthTokens"),
        minPressureBenefitTokens: pick("minPressureBenefitTokens"),
        requireUsageSampleForPressure: pick("requireUsageSampleForPressure"),
        maxEstimateHoldRounds: pick("maxEstimateHoldRounds"),
        tierNudgeTokens: tierNudgeLevels.length > 0 ? Object.assign({}, ...tierNudgeLevels) : undefined,
        nudgeModelDecided: pick("nudgeModelDecided"),
        nudgeDecisionMaxTokens: pick("nudgeDecisionMaxTokens"),
        requireNudge: pick("requireNudge"),
        requireRecommendation: pick("requireRecommendation"),
        noGhostwrite: pick("noGhostwrite"),
        foldHostFileImages: pick("foldHostFileImages"),
        epochMajorityGuard: pick("epochMajorityGuard"),
        requireUsageSampleForTruncate: pick("requireUsageSampleForTruncate"),
        foldHostFileImagePaths: pick("foldHostFileImagePaths"),
        emptyTurnPolicy: pick("emptyTurnPolicy"),
        outboundSanitizePriorThinking: pick("outboundSanitizePriorThinking"),
        outboundCompactOldToolResults: pick("outboundCompactOldToolResults"),
        foldHostFileImageHint: pick("foldHostFileImageHint"),
        tombstonesDir: pick("tombstonesDir"),
        readersLedgerDir: pick("readersLedgerDir"),
        enforceAudience: pick("enforceAudience"),
        decompressHierarchy: pick("decompressHierarchy"),
        acpStatusChronological: pick("acpStatusChronological"),
        summaryAnchorBlockId: pick("summaryAnchorBlockId"),
        preserveRecentMessages: pick("preserveRecentMessages"),
        preserveRecentTokens: pick("preserveRecentTokens"),
        minCompressRangeChars: rangeOf(model) ?? rangeOf(provider) ?? rangeOf(global),
        maxSummaryLength: pick("maxSummaryLength"),
        minSummaryLength: pick("minSummaryLength"),
        tiers: pick("tiers"),
        protectedLatestTools: pick("protectedLatestTools"),
        protectedTools: pick("protectedTools"),
        neverPreserveRecentTools: pick("neverPreserveRecentTools"),
        preserveRecentTools: pick("preserveRecentTools"),
        prompts: promptLevels.length > 0 ? Object.assign({}, ...promptLevels) : undefined,
        acknowledgePromptsRisk: pick("acknowledgePromptsRisk"),
        absorb: absorbLevels.length > 0 ? Object.assign({}, ...absorbLevels) : undefined,
        ccr: ccrLevels.length > 0 ? Object.assign({}, ...ccrLevels) : undefined,
        search: searchLevels.length > 0 ? Object.assign({}, ...searchLevels) : undefined,
        rules: pick("rules"),

        visibilityMarkers: pick("visibilityMarkers"),
        // #4313 (PR #5236): display gate — global level only; provider/model
        // values are merged here but the consumer (resolveMessageTimestamps)
        // reads the GLOBAL setting, mirroring the single shared core.
        messageTimestamps: pick("messageTimestamps"),
        streamSummary: pick("streamSummary"),
        // `reasoning` is a third nested-object field merged sub-field-wise
        // exactly like `absorb`/`prompts`: a model-level `threshold` must not
        // discard a provider-level `drop: false`.
        reasoning: reasoningLevels.length > 0 ? Object.assign({}, ...reasoningLevels) : undefined,
        reasoningGuard: reasoningGuardLevels.length > 0 ? Object.assign({}, ...reasoningGuardLevels) : undefined,
        outputSteering: outputSteeringLevels.length > 0 ? Object.assign({}, ...outputSteeringLevels) : undefined,
        priceProfile: priceProfileLevels.length > 0 ? Object.assign({}, ...priceProfileLevels) : undefined,
        reconcile: pick("reconcile"),
        // Experimental fold-point carrier relocation (env-resolved later, in
        // applyCompressSettings; here only the file tiers cascade).
        compressAtFoldPoint: pick("compressAtFoldPoint"),
        compressAtFoldPointClearThinking: pick("compressAtFoldPointClearThinking"),
        promptPack: pick("promptPack"),
        // Whole-chain replace (same semantics as `tiers`/`rules`): an
        // `externalSummary` object at a deeper level replaces the entire
        // chain above it — there is no per-target or per-budget sub-merge.
        externalSummary: pick("externalSummary"),
    };
}

/** Resolve the merged compression settings for one request: global → provider
 *  (matched by longest-URL-prefix, identical to the context-limit lookup) →
 *  model. Returns a CompressSettings where every field is `undefined` when
 *  nothing is configured at any of the three levels. */
export function resolveCompress(
    routes: ProviderRoutes,
    upstreamUrl: string | undefined,
    model: string | undefined,
    global?: CompressSettings,
): CompressSettings {
    const route = findRoute(routes, upstreamUrl);
    return mergeCompress(global, route?.compress, resolveModelEntryOnRoute(route, model).entry?.compress);
}

const warnedSessionOverride = new Set<string>();

/** fork: the per-session override for one request, looked up in the GLOBAL
 *  compress block's `sessions` table (provider/model levels never carry it).
 *  `identities` are tried in order — the proxy's bound session id first, then
 *  the request's plugin conversation header — and merged FIELD BY FIELD: for
 *  each field the first identity whose entry sets it wins (own-property
 *  lookup only, so "__proto__"/"constructor" never match). So a derived
 *  chain (`<sid>|aud:…`, `<sid>|sub:…`) that writes only its own window
 *  still inherits noGhostwrite & co. from the conversation's entry instead
 *  of silently dropping them. The raw file tier is NOT pre-validated
 *  (loadOptions spreads the file block verbatim), so each entry is sanitized
 *  here: bad fields are dropped with a one-time warn, and a matched entry with
 *  no valid field contributes nothing. Returns undefined when nothing applies
 *  — the caller then keeps the three-level result untouched. `key` is the
 *  first contributing entry (for logs), `keys` every contributing entry. */
export function resolveSessionCompressOverride(
    globalCompress: CompressSettings | undefined,
    identities: readonly (string | undefined)[],
): { key: string; keys: string[]; override: SessionCompressOverride } | undefined {
    const table = (globalCompress as { sessions?: unknown } | undefined)?.sessions;
    if (!table || typeof table !== "object" || Array.isArray(table)) return undefined;
    const merged: SessionCompressOverride = {};
    const keys: string[] = [];
    const seen = new Set<string>();
    for (const id of identities) {
        if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
        seen.add(id);
        if (!Object.prototype.hasOwnProperty.call(table, id)) continue;
        const { value, problems } = sanitizeSessionCompressOverride((table as Record<string, unknown>)[id]);
        if (problems.length > 0) {
            const sig = `${id}\u0000${problems.join("\u0000")}`;
            if (!warnedSessionOverride.has(sig)) {
                warnedSessionOverride.add(sig);
                loggerLog("warn", `[compress] compress.sessions["${id}"]: ${problems.join("; ")} — ${value ? "the valid fields still apply" : "the entry is ignored"}`);
            }
        }
        if (!value) continue;
        let contributed = false;
        for (const field of Object.keys(value) as (keyof SessionCompressOverride)[]) {
            if (merged[field] !== undefined || value[field] === undefined) continue;
            (merged as Record<string, unknown>)[field] = value[field];
            contributed = true;
        }
        if (contributed) keys.push(id);
    }
    return keys.length > 0 ? { key: keys[0]!, keys, override: merged } : undefined;
}

/** fork: apply a per-session override on top of an already-resolved request
 *  Config: modelContextLimit (`nativeWindow` is what a "70%" value is a
 *  fraction of) and the boolean switches noGhostwrite / foldHostFileImages /
 *  epochMajorityGuard / foldHostFileImagePaths (each wins over the three-level
 *  value, either way), and requireUsageSampleForTruncate (lands on the
 *  kernel's truncate block).
 *  Returns the input object unchanged when the override carries nothing that
 *  differs, so an unconfigured session stays identical. */
export function applySessionCompressOverride<T extends Config>(config: T, override: SessionCompressOverride | undefined, nativeWindow: number): T {
    if (override === undefined) return config;
    let out = config;
    if (override.modelContextLimit !== undefined) {
        const limit = resolveContextLimitValue(override.modelContextLimit, nativeWindow);
        if (limit !== out.modelContextLimit) out = { ...out, modelContextLimit: limit };
    }
    for (const key of ["noGhostwrite", "foldHostFileImages", "epochMajorityGuard", "foldHostFileImagePaths", "foldHostFileImageHint", "enforceAudience", "decompressHierarchy", "acpStatusChronological", "summaryAnchorBlockId"] as const) {
        const v = override[key];
        if (v !== undefined && (out as Record<string, unknown>)[key] !== v) out = { ...out, [key]: v };
    }
    // fork（多模型）：M7 / M8 的按会话开关落到这一份请求的 Config 上（只在写了时才多这个键）。
    for (const key of ["preserveRecentWindow", "anthropicThinkingBinding", "openaiReasoningAliases", "emptyTurnPolicy", "outboundSanitizePriorThinking", "outboundCompactOldToolResults", "tombstonesDir", "readersLedgerDir"] as const) {
        const v = override[key];
        if (v !== undefined && (out as Record<string, unknown>)[key] !== v) out = { ...out, [key]: v };
    }
    // fork: emergency truncation waits for a billed reading (kernel
    // truncate.requireUsageSample). Same either-way precedence as above.
    const holdTruncate = override.requireUsageSampleForTruncate;
    if (holdTruncate !== undefined && (out.truncate as TruncateWithUsageHold).requireUsageSample !== holdTruncate) {
        out = { ...out, truncate: { ...out.truncate, requireUsageSample: holdTruncate } as TruncateWithUsageHold };
    }
    return out;
}

/** fork: the kernel truncate block with the companion-lane usage hold
 *  (kernel TruncateConfig.requireUsageSample). Typed here so the host compiles
 *  against a kernel that does not declare the field yet; such a kernel simply
 *  ignores it (validateConfig does not flag unknown keys). */
type TruncateWithUsageHold = Config["truncate"] & { requireUsageSample?: boolean };

let warnedPromptsRisk = false;

/** Resolve the effective compression prompts from merged settings. `prompts`
 *  overrides only take effect when `acknowledgePromptsRisk` resolves to `true`
 *  in the merged settings — the flag merges independently (deepest defined
 *  level wins) and gates all prompt pieces regardless of their own level (the
 *  kernel rules are load-bearing; see Prompts docs). When
 *  ignored, a one-time warning is logged so the misconfiguration is visible.
 *  Non-string fields inside `prompts` are silently dropped by the kernel's
 *  resolvePrompts (a malformed partial never clobbers a good default). */
export function resolveCompressPrompts(s: CompressSettings): Prompts {
    if (!s.prompts) return defaultPrompts;
    if (s.acknowledgePromptsRisk !== true) {
        if (!warnedPromptsRisk) {
            warnedPromptsRisk = true;
            loggerLog("warn", "[compress] prompts override IGNORED: acknowledgePromptsRisk !== true. Set it to true to acknowledge the summary-quality risk.");
        }
        return defaultPrompts;
    }
    try {
        return resolvePrompts(s.prompts, { acknowledgeRisk: true });
    } catch {
        return defaultPrompts;
    }
}

let warnedUnknownPack = new Set<string>();

interface SurfaceResolution {
    surface: PackSurface;
    /** Effective pack name — "default" when unset/invalid/unresolvable
     *  (the surface that actually serves requests). Feeds status-report
     *  surface meta and the session audit stamp. */
    packName: string;
    /** Pack-declared version, when the resolved pack carries one. */
    packVersion?: string;
}

function packResolver(
    dirs?: { projectDir?: string; userDirs?: readonly string[] },
): ReturnType<typeof createPackResolver> {
    // #5319: host-shipped packs sit between the user dirs and the kernel
    // builtin registry — same-name user/project files still win, and the
    // kernel registry itself stays untouched (Kernel Boundary: adding a pack
    // must not require a kernel/** change).
    return createPackResolver([
        createDirPackSource("project", dirs?.projectDir ?? path.join(projectDir(), "packs")),
        ...(dirs?.userDirs ?? [path.join(configDir(), "packs")]).map((dir) => createDirPackSource("user", dir)),
        shippedPacksSource,
        builtinSource,
    ]);
}

/** Resolve the pack surface for one request: `promptPack` names a pack in the
 *  host's resolver chain [project `./.billion-context/packs` > user
 *  `<configDir>/packs` > shipped host-bundled packs (`chat`, #5319; `fish`) > kernel
 *  builtin registry]. Unknown names fall back to the identity surface
 *  ({} — kernel defaults everywhere) with a one-time-per-name warning, so a
 *  typo never degrades the compression prompts. Directory layout is host
 *  policy; resolution/sanitization is the kernel's. */
export function resolveCompressSurfaceDetailed(
    s: CompressSettings,
    dirs?: { projectDir?: string; userDirs?: readonly string[] },
): SurfaceResolution {
    const name = s.promptPack;
    if (typeof name !== "string" || name === "default" || !isValidPackName(name)) return { surface: {}, packName: "default" };
    const resolver = packResolver(dirs);
    const pack = resolver.resolve(name);
    if (!pack) {
        if (!warnedUnknownPack.has(name)) {
            warnedUnknownPack.add(name);
            loggerLog("warn", `[compress] promptPack "${name}" not found (project/user/builtin); using default surface`);
        }
        return { surface: {}, packName: "default" };
    }
    return { surface: pack.surface, packName: name, packVersion: pack.version };
}

/** Every pack resolvable by name right now (first-wins per name) — the panel
 *  picker's inventory (#5319 web half). Same chain as per-request resolution. */
export function listResolvedPacks(
    dirs?: { projectDir?: string; userDirs?: readonly string[] },
): Pack[] {
    return packResolver(dirs).listPacks();
}

export function resolveCompressSurface(
    s: CompressSettings,
    dirs?: { projectDir?: string; userDirs?: readonly string[] },
): PackSurface {
    return resolveCompressSurfaceDetailed(s, dirs).surface;
}

/** True when a CompressSettings carries at least one configured field (i.e. it
 *  actually overrides something at some level). */
export function hasCompressSettings(s: CompressSettings): boolean {
    return Object.values(s).some((v) => v !== undefined);
}

/** Apply merged compression settings onto a base kernel Config, returning a NEW
 *  Config (the input is not mutated). `limit` is always written to
 *  `modelContextLimit` (the caller resolves the final limit, including the
 *  compress.modelContextLimit override). Unset fields inherit the base value
 *  untouched. Field mapping:
 *  - `maxContextLimit` → `nudge.maxContextLimitPct` (force-nudge trigger).
 *  - `emergencyThresholdPercent` → `nudge.emergencyThresholdPct` +
 *    `truncate.threshold` (emergency + hard-truncate).
  *  - `nudgeGrowthTokens` → flattens the adaptive band to a fixed step
  *    (sets both `nudge.growthFloor` and `nudge.growthCap`).
  *  - `tierNudgeTokens` → `nudge.tierGrowthTokens` (per-tier token-mass
  *    thresholds, acp-kernel >= 0.0.108): each set sub-field pins that tier's
  *    mass trigger independently; unset sub-fields fall back to the derived
  *    defaults INSIDE the kernel (T1 = growth step, T2/T3 = ×1.5), so a
  *    partially-set object still resolves fully. Absent leaves
  *    `base.nudge.tierGrowthTokens` untouched.
 *  - `preserveRecentMessages` / `preserveRecentTokens` → top-level Config.
  *  - `minCompressRangeChars` (deprecated alias: `minCompressRange`) →
  *    `compress.minCompressRange`. The unit is characters.
  *  - `tiers` → `tiers.enabled`.
  *  - `protectedLatestTools` → top-level Config (kernel hard-excludes the
  *    latest instance + paired result of matching tools from every compress
  *    range). Whole-array replace, deepest level wins.
  *  - `protectedTools` → top-level Config (kernel hard-excludes EVERY instance
  *    + paired result of matching tools from every compress range — full-
  *    history protection; see the #639/#1109 trade-off in config.ts).
  *    Whole-array replace, deepest level wins.
  *  - `neverPreserveRecentTools` → top-level Config (kernel recent-zone
  *    exclusion list, acp-kernel >= 0.0.92). Whole-array replace, deepest
  *    level wins; UNSET passes `base.neverPreserveRecentTools` through so the
  *    kernel built-in default list (`decompress/search_context/read/bash`)
  *    keeps governing, while an explicit array (including `[]` = exclude
  *    nothing) replaces it verbatim (#1277: the #1198 read-loop escape
  *    hatch).
  *  - `preserveRecentTools` → top-level Config (kernel positive override,
  *    acp-kernel >= 0.0.93): patterns REMOVED from the effective exclusion
  *    list computed by the kernel — `[
  *    "read"]` is the one-entry #1198/#1277 remedy, no built-in list
  *    restating/freezing. Whole-array replace, deepest level wins; unset
  *    passes `base.preserveRecentTools` through.
  *  - `absorb` → `absorb` (kernel AbsorbConfig; unset fields inherit the
  *    kernel DEFAULT_ABSORB_CONFIG, so a partial user block still resolves
  *    fully). Absent `s.absorb` leaves `base.absorb` untouched — the feature
  *    stays off unless some level enables it.
  *  - `rules` → `rules = { enabled }` (kernel RuleFeatureConfig; limits stay
  *    at kernel defaults). Absent `s.rules` leaves `base.rules` untouched.
  *  - `ccr` → `ccr` (kernel CcrConfig, acp-kernel >= 0.0.84; the kernel runs
  *    the ccr-store node inside processTurn between prune and absorb).
  *    Unset fields inherit DEFAULT_CCR_CONFIG. CCR is opt-in on every lane
  *    (#1207 owner decision): absent `s.ccr` leaves `base.ccr` untouched —
  *    the feature stays off until some level sets `enabled: true` and it has
  *    been verified locally. Host arming (server.ts) further gates it behind
  *    the retrieve tool channel, so plugin mode / no-channel wires stay
  *    inert regardless.
 */
// Config as resolved for the kernel, plus preserveRecentTools — the knob
// lands in acp-kernel 0.0.93 (acp-kernel#428) but the resolved object is
// built and typed here regardless of the installed kernel's Config so both
// release windows compile identically. Older kernels ignore the extra key
// (validateConfig does not flag unknown keys).
export type ResolvedKernelConfig = Config & {
    preserveRecentTools?: string[];
    externalSummary?: ExternalSummarySettings;
    noGhostwrite?: boolean;
    epochMajorityGuard?: boolean;
    foldHostFileImagePaths?: boolean;
    emptyTurnPolicy?: import("./config.js").EmptyTurnPolicy;
    outboundSanitizePriorThinking?: import("./config.js").OutboundSanitizePriorThinkingMode;
    outboundCompactOldToolResults?: boolean | import("./config.js").OutboundCompactToolResultsConfig;
    foldHostFileImageHint?: boolean;
    tombstonesDir?: string;
    readersLedgerDir?: string;
    enforceAudience?: boolean;
    decompressHierarchy?: boolean;
    acpStatusChronological?: boolean;
    summaryAnchorBlockId?: boolean;
};

// Single source of truth for raw->resolved absorb: applyCompressSettings and the
// plugin-lane base stamp (#1359) both go through this or they drift apart.
export function resolveAbsorbSettings(s: CompressSettings["absorb"]): AbsorbConfig | undefined {
    if (s === undefined) return undefined;
    const d = DEFAULT_ABSORB_CONFIG;
    return {
        enabled: s.enabled === true,
        toolName: s.toolName ?? d.toolName,
        minToolTokens: s.minToolTokens ?? d.minToolTokens,
        contextThresholdPct: s.contextThresholdPct !== undefined ? parsePercent(s.contextThresholdPct) : d.contextThresholdPct,
        excludeTools: s.excludeTools ?? [...d.excludeTools],
        // #3402: bili's default stance is media-scoped — the revival exists to fix
        // image pile-up (#3398) and to kill the old full-text over-compression. The
        // kernel ships mediaOnly neutral (unset); this is the single place the
        // default-on policy is applied. Explicit false restores pre-revival full-text.
        mediaOnly: s.mediaOnly ?? true,
    };
}

export function applyCompressSettings(base: Config, limit: number, s: CompressSettings, recipes: Record<string, NamedProviderRecipe> = {}): ResolvedKernelConfig {
    const nudge = { ...base.nudge };
    const truncate = { ...base.truncate };
    if (s.maxContextLimit !== undefined) {
        const pct = windowShare("maxContextLimit", s.maxContextLimit);
        if (pct !== undefined) nudge.maxContextLimitPct = pct;
    }
    if (s.emergencyThresholdPercent !== undefined) {
        const pct = windowShare("emergencyThresholdPercent", s.emergencyThresholdPercent);
        if (pct !== undefined) {
            nudge.emergencyThresholdPct = pct;
            truncate.threshold = pct;
        }
    }
    if (s.nudgeGrowthTokens !== undefined && s.nudgeGrowthTokens > 0) {
        nudge.growthFloor = s.nudgeGrowthTokens;
        nudge.growthCap = s.nudgeGrowthTokens;
    }
    // Experimental fold-point carrier relocation (#view-transform-A): the env
    // tier wins over every file level per knob doctrine (#2030), resolved
    // per request like every other wire-facing knob. Off = byte-identical
    // pre-change behavior (the kernel node fast-paths to the same array ref).
    // #3211: explicit 0 is meaningful (legacy any-pending pressure behavior),
    // so pass it through instead of skipping like the growth-token knobs.
    if (s.minPressureBenefitTokens !== undefined) nudge.minPressureBenefitTokens = s.minPressureBenefitTokens;
    // Phantom-pressure guard: an explicit false is meaningful (legacy
    // estimate-driven pressure injection), so pass it through instead of
    // skipping like absent knobs.
    if (s.requireUsageSampleForPressure !== undefined) nudge.requireUsageSampleForPressure = s.requireUsageSampleForPressure;
    // #5865 estimate-hold backstop bound — pass through like every numeric
    // knob (0 is meaningful: it disables the hold).
    if (s.maxEstimateHoldRounds !== undefined && typeof s.maxEstimateHoldRounds === "number") nudge.maxEstimateHoldRounds = Math.floor(s.maxEstimateHoldRounds);
    // fork (companion lane): emergency truncation cuts only on a billed
    // reading. Unset at every level leaves the key absent from the truncate
    // block — upstream truncation, byte-identical.
    if (s.requireUsageSampleForTruncate !== undefined) (truncate as TruncateWithUsageHold).requireUsageSample = s.requireUsageSampleForTruncate === true;
    if (s.tierNudgeTokens !== undefined) {
        const tg: NonNullable<Config["nudge"]["tierGrowthTokens"]> = {};
        if (typeof s.tierNudgeTokens.t1 === "number") tg.t1 = s.tierNudgeTokens.t1;
        if (typeof s.tierNudgeTokens.t2 === "number") tg.t2 = s.tierNudgeTokens.t2;
        if (typeof s.tierNudgeTokens.t3 === "number") tg.t3 = s.tierNudgeTokens.t3;
        if (tg.t1 !== undefined || tg.t2 !== undefined || tg.t3 !== undefined) nudge.tierGrowthTokens = tg;
    }
    const tiers = { ...base.tiers };
    if (s.tiers !== undefined) tiers.enabled = s.tiers;
    const absorb = resolveAbsorbSettings(s.absorb);
    // #1207 owner decision: CCR is opt-in on every lane — no default-on
    // else-branch; an unset `s.ccr` leaves `base.ccr` untouched (off).
    let ccr: CcrConfig | undefined;
    if (s.ccr !== undefined) {
        const d = DEFAULT_CCR_CONFIG;
        // Spread the kernel defaults first so new kernel-side keys (e.g.
        // retrieveInlineTokens, GHSA jc6g v2) carry through without a bili-side
        // edit every time the kernel grows one.
        ccr = {
            ...d,
            enabled: s.ccr.enabled === true,
            toolName: s.ccr.toolName ?? d.toolName,
            minToolTokens: s.ccr.minToolTokens ?? d.minToolTokens,
            excludeTools: s.ccr.excludeTools ?? [...d.excludeTools],
            maxHeadChars: s.ccr.maxHeadChars ?? d.maxHeadChars,
        };
    }
    const resolved: ResolvedKernelConfig = {
        ...base,
        modelContextLimit: limit,
        nudge,
        truncate,
        tiers,
        preserveRecentMessages: s.preserveRecentMessages ?? base.preserveRecentMessages,
        preserveRecentTokens: s.preserveRecentTokens ?? base.preserveRecentTokens,
        compress: {
            ...base.compress,
            minCompressRange: s.minCompressRangeChars ?? s.minCompressRange ?? base.compress.minCompressRange,
            // #3635: previously unmapped, so a configured cap never reached the
            // resolved kernel config (panel PUT and file edits were both inert).
            maxSummaryLength: s.maxSummaryLength ?? base.compress.maxSummaryLength,
            minSummaryLength: s.minSummaryLength ?? base.compress.minSummaryLength,
        },
        protectedLatestTools: s.protectedLatestTools ?? base.protectedLatestTools,
        protectedTools: s.protectedTools ?? base.protectedTools,
        neverPreserveRecentTools: s.neverPreserveRecentTools ?? base.neverPreserveRecentTools,
        // base is Config (0.0.92 lacks the field) — the cast keeps both kernel windows compiling.
        preserveRecentTools: s.preserveRecentTools ?? (base as ResolvedKernelConfig).preserveRecentTools,
        // Host-only field, same inheritance pattern: never present on a raw
        // kernel Config, carried through re-application unchanged. The chain
        // (provider/model references) expands against the named recipes
        // HERE, at resolve time — the executor still receives a fully
        // expanded ExternalSummarySettings and never sees references.
        externalSummary: s.externalSummary !== undefined ? expandExternalSummaryChainTolerant(s.externalSummary, recipes) : (base as ResolvedKernelConfig).externalSummary,
        ...(absorb !== undefined ? { absorb } : {}),
        ...(ccr !== undefined ? { ccr } : {}),
        // Fold-point carrier relocation pair: explicit pass-through so an unset
        // flag never leaks a stale base value into the resolved config.
        compressAtFoldPoint: resolveCompressAtFoldPoint(process.env, s.compressAtFoldPoint),
        compressAtFoldPointClearThinking: resolveCompressAtFoldPointClearThinking(
            process.env,
            s.compressAtFoldPointClearThinking,
        ),
        ...(s.rules !== undefined ? { rules: { enabled: s.rules === true } } : {}),
        // fork: no-ghostwrite rides the Config rail like externalSummary
        // (host-only field; the kernel never reads it). Unset at every level
        // leaves the key absent — the resolved object stays byte-identical.
        ...(s.noGhostwrite !== undefined ? { noGhostwrite: s.noGhostwrite === true } : {}),
        // fork: Anthropic file-sourced images foldable (kernel field, read by
        // hasUnrecoverableMediaPayload via mediaFoldOptions). Unset at every
        // level leaves the key absent — upstream pinning, byte-identical.
        ...(s.foldHostFileImages !== undefined ? { foldHostFileImages: s.foldHostFileImages === true } : {}),
        // fork: upstream #5737's surviving-majority guard, default off (host-only
        // field read by fold-reconcile via epochMajorityGuardOn). Unset at every
        // level leaves the key absent — 0.1.213's reconcile verdict, byte-identical.
        ...(s.epochMajorityGuard !== undefined ? { epochMajorityGuard: s.epochMajorityGuard === true } : {}),
        // fork: image-path footers for folded host file images (host-only field,
        // read via hostImagePathsOn together with foldHostFileImages). Unset at
        // every level leaves the key absent — byte-identical.
        ...(s.foldHostFileImagePaths !== undefined ? { foldHostFileImagePaths: s.foldHostFileImagePaths === true } : {}),
        ...(s.emptyTurnPolicy !== undefined ? { emptyTurnPolicy: s.emptyTurnPolicy } : {}),
        ...(s.outboundSanitizePriorThinking !== undefined ? { outboundSanitizePriorThinking: s.outboundSanitizePriorThinking } : {}),
        ...(s.outboundCompactOldToolResults !== undefined ? { outboundCompactOldToolResults: s.outboundCompactOldToolResults } : {}),
        ...(s.foldHostFileImageHint !== undefined ? { foldHostFileImageHint: s.foldHostFileImageHint === true } : {}),
        ...(s.tombstonesDir !== undefined ? { tombstonesDir: s.tombstonesDir } : {}),
        ...(s.readersLedgerDir !== undefined ? { readersLedgerDir: s.readersLedgerDir } : {}),
        ...(s.enforceAudience !== undefined ? { enforceAudience: s.enforceAudience === true } : {}),
        ...(s.decompressHierarchy !== undefined ? { decompressHierarchy: s.decompressHierarchy === true } : {}),
        ...(s.acpStatusChronological !== undefined ? { acpStatusChronological: s.acpStatusChronological === true } : {}),
        ...(s.summaryAnchorBlockId !== undefined ? { summaryAnchorBlockId: s.summaryAnchorBlockId === true } : {}),
    };
    return resolved;
}

/** mochi-fish/trillion-context#4: these two keys are a SHARE of the window — a
 *  ratio (0.75) or a percent string ("75%"). A value outside (0, 1] (e.g. 2000
 *  meant as tokens) used to run as 200000% and only surfaced as the kernel's
 *  "maxContextLimitPct must not exceed emergencyThresholdPct" warning, so the
 *  threshold silently never fired. Now the key is not applied (the default
 *  stays) and a warning names the unit mistake, once per distinct value. */
const seenBadWindowShare = new Set<string>();
export function windowShare(key: "maxContextLimit" | "emergencyThresholdPercent", v: number | string): number | undefined {
    const pct = parsePercent(v);
    if (Number.isFinite(pct) && pct > 0 && pct <= 1) return pct;
    const sig = `${key}=${JSON.stringify(v)}`;
    if (!seenBadWindowShare.has(sig)) {
        seenBadWindowShare.add(sig);
        loggerLog("warn", `[compress] compress.${key} = ${JSON.stringify(v)} is IGNORED (the default stays): it is a share of the context window — a ratio like 0.75 or a percent string like "75%", between 0 and 1 (0% and 100%). It is not a token count; to set the window size in tokens use compress.modelContextLimit.`);
    }
    return undefined;
}

function parsePercent(v: number | string): number {
    if (typeof v === "number") return v;
    if (typeof v !== "string") return Number.NaN;
    const s = v.trim();
    if (s.endsWith("%")) return Number(s.slice(0, -1)) / 100;
    return Number(s);
}

function validateCompressBlockShares(s: CompressSettings | undefined): void {
    if (!s) return;
    if (s.maxContextLimit !== undefined) windowShare("maxContextLimit", s.maxContextLimit);
    if (s.emergencyThresholdPercent !== undefined) windowShare("emergencyThresholdPercent", s.emergencyThresholdPercent);
}

/** Validate `compress.maxContextLimit` and `compress.emergencyThresholdPercent`
 *  at proxy/engine startup (global + provider/model routes) so invalid values
 *  like raw token counts emit `[compress] ... is IGNORED` immediately instead of
 *  waiting for the first proxied request. Uses `windowShare` so process-scoped
 *  deduplication is shared with request-time `applyCompressSettings`. */
export function validateStartupCompressShares(
    globalCompress?: CompressSettings,
    routes?: ProviderRoutes,
): void {
    validateCompressBlockShares(globalCompress);
    if (!routes) return;
    for (const route of Object.values(routes)) {
        validateCompressBlockShares(route.compress);
        if (!route.models) continue;
        for (const model of Object.values(route.models)) {
            validateCompressBlockShares(model.compress);
        }
    }
}

function formatSharePct(pct: number): string {
    return `${Math.round(pct * 10000) / 100}%`;
}

/** Format one concise startup summary line of the effective global compress
 *  configuration (no secrets, no local paths). */
export function formatEffectiveCompressLog(opts: {
    kernelConfig: Config;
    modelContextLimit: number;
    compress?: CompressSettings & { injectTool?: boolean; injectNudge?: boolean };
    passthrough?: boolean;
}): string {
    const s = opts.compress ?? {};
    const base = opts.kernelConfig;
    const limit = resolveContextLimitValue(s.modelContextLimit, opts.modelContextLimit);
    const limitRaw = typeof s.modelContextLimit === "string" && s.modelContextLimit.trim().endsWith("%")
        ? `${limit}(${s.modelContextLimit.trim()})`
        : `${limit}`;
    const maxPct = (s.maxContextLimit !== undefined ? windowShare("maxContextLimit", s.maxContextLimit) : undefined)
        ?? base.nudge.maxContextLimitPct;
    const emergencyPct = (s.emergencyThresholdPercent !== undefined ? windowShare("emergencyThresholdPercent", s.emergencyThresholdPercent) : undefined)
        ?? base.nudge.emergencyThresholdPct;
    const nudgeGrowth = s.nudgeGrowthTokens !== undefined && s.nudgeGrowthTokens > 0
        ? s.nudgeGrowthTokens
        : base.nudge.growthFloor;
    const preserveMsgs = s.preserveRecentMessages ?? base.preserveRecentMessages;
    const preserveTok = s.preserveRecentTokens ?? base.preserveRecentTokens;
    const minRange = s.minCompressRangeChars ?? s.minCompressRange ?? base.compress.minCompressRange;
    const tiers = s.tiers ?? base.tiers.enabled;
    const tool = s.injectTool !== false;
    const nudge = s.injectNudge !== false;
    const search = s.search?.engine === "cjk" ? "cjk" : "substring";
    return `[compress] effective (global): modelContextLimit=${limitRaw} maxContextLimit=${formatSharePct(maxPct)} emergencyThresholdPercent=${formatSharePct(emergencyPct)} nudgeGrowthTokens=${nudgeGrowth} preserveRecent=${preserveMsgs}msg/${preserveTok}tok minRange=${minRange} tiers=${tiers} tool=${tool} nudge=${nudge} search=${search}${opts.passthrough ? " passthrough=true" : ""}`;
}

export function _resetWindowShareWarningsForTest(): void {
    seenBadWindowShare.clear();
}

/** Resolve the per-request kernel Config for one proxied request: the pure
 *  (non-async) half of the server.ts:485-502 pipeline. Given the route graph,
 *  the matched upstream URL, the request model, and the already-resolved native
 *  context window (the caller handles the async registry lookup), this merges
 *  global → provider → model compress settings and applies them onto `base`,
 *  returning the tuned Config (or `base` unchanged when nothing is configured
 *  and the limit is unchanged — CCR is opt-in, so an unset `ccr` never forces
 *  a fresh config). This is the exact function the proxy calls for every
 *  request, extracted so the three-level cascade is testable end-to-end
 *  without spinning up the HTTP server. */
export function resolveRequestConfig(
    base: Config,
    routes: ProviderRoutes,
    embeddedUrl: string | undefined,
    model: string,
    native: number | undefined,
    globalCompress?: CompressSettings,
    namedProviders?: Record<string, NamedProviderRecipe>,
): ResolvedKernelConfig {
    const compress = resolveCompress(routes, embeddedUrl, model, globalCompress);
    const limit = resolveContextLimitValue(compress.modelContextLimit, native ?? base.modelContextLimit);
    // #5470 opt-in reachability: an env-only enablement of either fold-point
    // switch is invisible to hasCompressSettings (env never joins the file
    // cascade), so without these checks such a lane would hit the short-circuit
    // below and the knob would silently die. Both-falsy keeps the original
    // short-circuit byte-for-byte (zero behavior change when nothing is set).
    const cafAt = resolveCompressAtFoldPoint(process.env, compress.compressAtFoldPoint);
    const cafCt = resolveCompressAtFoldPointClearThinking(process.env, compress.compressAtFoldPointClearThinking);
    if (!hasCompressSettings(compress) && limit === base.modelContextLimit && !cafAt && !cafCt) return base;
    return applyCompressSettings(base, limit, compress, namedProviders ?? {});
}
