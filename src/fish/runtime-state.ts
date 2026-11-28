/**
 * fork 11-27 (D-02 / D-03): Per-session effective runtime stamp + turn-tool detector.
 *
 * Mirrors `storeEffectiveSearchV2`: stamps `session.metadata.fishRuntime` ONLY
 * when at least one 11-27 fork switch is active; deletes any stale stamp and
 * leaves `session.metadata` completely untouched when all switches are off
 * (100% E0-wire byte & state identity).
 */

import type { Config, CoreMessage } from "acp-kernel";
import type { ResolvedKernelConfig } from "../compress-settings.js";
import type { EmptyTurnPolicy } from "../config.js";
import type { FishSettings } from "./date-notes-settings.js";
import type { Session } from "../session.js";
import type { WireProtocol } from "../util.js";

export const FISH_RUNTIME_META_KEY = "fishRuntime";

interface FishRuntimeStamp {
    emptyTurnPolicy?: EmptyTurnPolicy;
    tombstonesDir?: string;
    readersLedgerDir?: string;
    enforceAudience?: boolean;
    decompressHierarchy?: boolean;
    acpStatusChronological?: boolean;
    summaryAnchorBlockId?: boolean;
    foldHostFileImageHint?: boolean;
}

export function storeEffectiveFishRuntime(
    session: Session,
    reqConfig: Config,
    fish?: FishSettings,
): FishRuntimeStamp | undefined {
    const rc = reqConfig as ResolvedKernelConfig;
    const stamp: FishRuntimeStamp = {};
    if (rc.emptyTurnPolicy === "allow_after_tool") stamp.emptyTurnPolicy = "allow_after_tool";
    const tDir = rc.tombstonesDir ?? fish?.tombstonesDir;
    if (typeof tDir === "string" && tDir.trim()) stamp.tombstonesDir = tDir.trim();
    const rDir = rc.readersLedgerDir ?? fish?.readersLedgerDir;
    if (typeof rDir === "string" && rDir.trim()) stamp.readersLedgerDir = rDir.trim();
    if (rc.enforceAudience === true) stamp.enforceAudience = true;
    if (rc.decompressHierarchy === true) stamp.decompressHierarchy = true;
    if (rc.acpStatusChronological === true) stamp.acpStatusChronological = true;
    if (rc.summaryAnchorBlockId === true) stamp.summaryAnchorBlockId = true;
    if (rc.foldHostFileImageHint === true) stamp.foldHostFileImageHint = true;

    if (Object.keys(stamp).length > 0) {
        session.metadata[FISH_RUNTIME_META_KEY] = stamp;
        return stamp;
    }
    if (Object.prototype.hasOwnProperty.call(session.metadata, FISH_RUNTIME_META_KEY)) {
        delete session.metadata[FISH_RUNTIME_META_KEY];
    }
    return undefined;
}

export function effectiveFishRuntime(
    session?: Session,
    config?: Config,
    fish?: FishSettings,
): FishRuntimeStamp {
    const meta = (session?.metadata?.[FISH_RUNTIME_META_KEY] ?? {}) as FishRuntimeStamp;
    const rc = (config ?? {}) as Partial<ResolvedKernelConfig>;
    return {
        emptyTurnPolicy: rc.emptyTurnPolicy ?? meta.emptyTurnPolicy,
        tombstonesDir: rc.tombstonesDir ?? fish?.tombstonesDir ?? meta.tombstonesDir,
        readersLedgerDir: rc.readersLedgerDir ?? fish?.readersLedgerDir ?? meta.readersLedgerDir,
        enforceAudience: rc.enforceAudience ?? meta.enforceAudience,
        decompressHierarchy: rc.decompressHierarchy ?? meta.decompressHierarchy,
        acpStatusChronological: rc.acpStatusChronological ?? meta.acpStatusChronological,
        summaryAnchorBlockId: rc.summaryAnchorBlockId ?? meta.summaryAnchorBlockId,
        foldHostFileImageHint: rc.foldHostFileImageHint ?? meta.foldHostFileImageHint,
    };
}

function isEphemeralProxyNoteText(text: string): boolean {
    const t = text.trim();
    return (
        t.startsWith("[ACP ") ||
        t.startsWith("[Compressed conversation section]") ||
        t.startsWith("This is an efficiency nudge") ||
        t.startsWith("这是一条提醒你早点整理") ||
        t.startsWith("⚠️ ")
    );
}

/**
 * True when `messages` (`CoreMessage[]`, before ephemeral tail notes) already
 * contains `>= 1` completed `tool-result` in the current turn (i.e. after the
 * last genuine `user` message).
 */
export function coreMessagesHaveCompletedToolInTurn(messages: readonly CoreMessage[]): boolean {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.contentType === "tool-result" || m.role === "tool") return true;
        if (m.role === "user") {
            if (typeof m.text === "string" && isEphemeralProxyNoteText(m.text)) continue;
            return false;
        }
    }
    return false;
}

/**
 * Wire-level fallback for `pipePluginChatWithStrip` / `pipePluginResponsesWithStrip`
 * when invoked directly in unit tests or without a `Prepared` pre-computation.
 */
export function wireRequestHasCompletedToolInTurn(
    protocol: WireProtocol | "responses",
    requestText: string | undefined,
): boolean {
    if (!requestText) return false;
    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(requestText) as Record<string, unknown>;
    } catch {
        return false;
    }
    if (!parsed || typeof parsed !== "object") return false;

    if (protocol === "anthropic") {
        const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
        for (let i = msgs.length - 1; i >= 0; i--) {
            const m = msgs[i] as Record<string, unknown> | undefined;
            if (!m || typeof m !== "object") continue;
            if (m.role !== "user") continue;
            if (typeof m.content === "string") {
                if (isEphemeralProxyNoteText(m.content)) continue;
                return false;
            }
            if (Array.isArray(m.content)) {
                const hasToolResult = m.content.some((b) => b && typeof b === "object" && (b as { type?: unknown }).type === "tool_result");
                if (hasToolResult) return true;
                const hasRealUser = m.content.some((b) => {
                    if (!b || typeof b !== "object") return false;
                    const blk = b as Record<string, unknown>;
                    if (blk.type === "text" && typeof blk.text === "string") return !isEphemeralProxyNoteText(blk.text);
                    return blk.type !== "tool_result";
                });
                if (hasRealUser) return false;
            }
        }
        return false;
    }

    if (protocol === "google") {
        const contents = Array.isArray(parsed.contents) ? parsed.contents : [];
        for (let i = contents.length - 1; i >= 0; i--) {
            const c = contents[i] as Record<string, unknown> | undefined;
            if (!c || typeof c !== "object" || c.role !== "user" || !Array.isArray(c.parts)) continue;
            const hasFnResp = c.parts.some((p) => p && typeof p === "object" && (p as { functionResponse?: unknown }).functionResponse !== undefined);
            if (hasFnResp) return true;
            const hasRealUser = c.parts.some((p) => {
                if (!p || typeof p !== "object") return false;
                const part = p as Record<string, unknown>;
                if (typeof part.text === "string") return !isEphemeralProxyNoteText(part.text);
                return part.functionResponse === undefined;
            });
            if (hasRealUser) return false;
        }
        return false;
    }

    if (protocol === "responses") {
        const input = Array.isArray(parsed.input) ? parsed.input : [];
        for (let i = input.length - 1; i >= 0; i--) {
            const item = input[i] as Record<string, unknown> | undefined;
            if (!item || typeof item !== "object") continue;
            if (item.type === "function_call_output" || item.type === "custom_tool_call_output") return true;
            if (item.role === "user") {
                if (typeof item.content === "string" && isEphemeralProxyNoteText(item.content)) continue;
                return false;
            }
        }
        return false;
    }

    // openai chat completions
    const msgs = Array.isArray(parsed.messages) ? parsed.messages : [];
    for (let i = msgs.length - 1; i >= 0; i--) {
        const m = msgs[i] as Record<string, unknown> | undefined;
        if (!m || typeof m !== "object") continue;
        if (m.role === "tool" || m.role === "function") return true;
        if (m.role === "user") {
            if (typeof m.content === "string" && isEphemeralProxyNoteText(m.content)) continue;
            return false;
        }
    }
    return false;
}
