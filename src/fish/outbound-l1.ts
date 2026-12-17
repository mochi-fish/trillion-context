/**
 * fork 11-27 (D-02 / D-03): Final L1 Outbound Wire Transforms.
 *
 * Strictly layer-locked: runs ONLY on cloned outbound wire payloads AFTER
 * `processTurn` (`m`-number assignment), `foldCoverage`, `reconcile`, and
 * `snapshotMessages` have already completed.
 *   - NEVER mutates `originalMessages`, `processedMessages`, `session.state`,
 *     `session.state.messageRefs`, or SQLite rows.
 *   - NEVER shifts `m` numbers or triggers `foldEpochConfirmPending`.
 *   - When all switches are at defaults (`"off"` / `false` / `undefined`),
 *     returns the input reference untouched (100% E0-wire byte identity).
 */

import type { CompressionState, CoreMessage } from "acp-kernel";
import type { OutboundCompactToolResultsConfig, OutboundSanitizePriorThinkingMode } from "../config.js";
import { loadTombstones, maskAnthropicWireTombstones, maskGoogleWireTombstones } from "./tombstones.js";

const ACP_TAG_HEAD_RE = /^(<acp\b[^>]*>m\d+<\/acp>(?:\r?\n)?)/;
const SUMMARY_PREFIX = "[Compressed conversation section]";
const ATTACHMENT_TILDE_PATH_RE = /~\/[^\s"'<>|，。、）)\]】]*\/attachments\/v1\/objects\/[0-9a-f]{2}\/[0-9a-f]{64}/;
const W4_HINT_MARKER = "read_image({ file_path:";

/** Built-in protected tools for `outboundCompactOldToolResults` (always protected). */
export const PROTECTED_TOOL_RESULT_PATTERNS: readonly string[] = [
    "her_*",
    "search_context",
    "decompress",
    "im_send",
    "sts",
    "compress",
    "acp_status",
    "acp_retrieve",
    "acp_read_original_image",
];

/**
 * Route-lock predicate for `outboundSanitizePriorThinking`:
 *   - Hard NO-OP (`false`) on Anthropic (`api.anthropic.com`), Google/Gemini
 *     (`googleapis.com`, `vertexai`), OpenAI (`api.openai.com`), etc.
 *   - Active (`true`) ONLY when target host is DeepSeek (`api.deepseek.com` /
 *     `*.deepseek.com`), OR on a local loopback test harness (`127.0.0.1` /
 *     `localhost`) when the resolved model explicitly targets `deepseek*`.
 */
export function isDeepSeekOutboundRoute(upstreamOrigin: string | undefined, model?: string | undefined): boolean {
    if (!upstreamOrigin) return false;
    let host = "";
    try {
        host = new URL(upstreamOrigin).hostname.toLowerCase();
    } catch {
        return false;
    }
    if (host === "api.deepseek.com" || host.endsWith(".deepseek.com")) return true;
    if ((host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") && typeof model === "string") {
        const m = model.toLowerCase();
        const seg = m.includes("/") ? m.slice(m.lastIndexOf("/") + 1) : m;
        return seg.startsWith("deepseek");
    }
    return false;
}

/**
 * True when completed prior-turn `reasoning` blocks are unbilled or stripped/dropped
 * before upstream input-window billing and therefore must be excluded from catastrophic
 * byte-doom ceilings (`#2490` preflight doom & `#4079` relay egress fuse):
 *   1. `limitMode === "input"` (historical reasoning is not billed as input tokens), OR
 *   2. `outboundSanitizePriorThinking` is `"drop_completed"` or `"strip_loops"` on a
 *      DeepSeek route (`isDeepSeekOutboundRoute`).
 */
export function shouldExcludePriorReasoningForDoom(args: {
    limitMode?: "window" | "input" | undefined;
    outboundSanitizePriorThinking?: OutboundSanitizePriorThinkingMode | undefined;
    upstreamOrigin?: string | undefined;
    model?: string | undefined;
}): boolean {
    if (args.limitMode === "input") return true;
    if (
        (args.outboundSanitizePriorThinking === "drop_completed" || args.outboundSanitizePriorThinking === "strip_loops") &&
        isDeepSeekOutboundRoute(args.upstreamOrigin, args.model)
    ) {
        return true;
    }
    return false;
}

function stripLeadingAcpTag(text: string): string {
    return text.replace(ACP_TAG_HEAD_RE, "");
}

function isRealUserAnthropicMessage(msg: Record<string, unknown>): boolean {
    if (msg.role !== "user") return false;
    const c = msg.content;
    if (typeof c === "string") {
        const body = stripLeadingAcpTag(c).trim();
        return body.length > 0 && !body.startsWith(SUMMARY_PREFIX);
    }
    if (!Array.isArray(c)) return false;
    return c.some((blk) => {
        if (!blk || typeof blk !== "object") return false;
        const b = blk as Record<string, unknown>;
        if (b.type === "tool_result") return false;
        if (b.type === "text" && typeof b.text === "string") {
            const body = stripLeadingAcpTag(b.text).trim();
            return body.length > 0 && !body.startsWith(SUMMARY_PREFIX);
        }
        return true;
    });
}

/**
 * Index of the last genuine `user` turn in `rebuiltMessages` (before ephemeral
 * proxy `tailNotes` are inserted). Assistant messages at `idx < lastRealUserIdx`
 * belong to completed prior turns; `idx > lastRealUserIdx` belongs to the
 * current in-progress tool loop and MUST remain untouched.
 */
export function findLastRealUserIndex(messages: readonly unknown[]): number {
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i];
        if (m && typeof m === "object" && isRealUserAnthropicMessage(m as Record<string, unknown>)) {
            return i;
        }
    }
    return -1;
}

const FILLER_CORE_RE = /^(?:嗯+|好+|行+|对+|是+|哦+|噢+|唔+|诶+|欸+|好吧|好的|行吧|对的|没问题|知道了|明白了|算了|接着|继续|走|写|发|回|看|停|ok|okay|yes|yep|go|next|done)$/i;

function isFillerMicroSentence(clause: string): boolean {
    let t = clause.trim();
    if (!t) return false;
    // Strip outer parens/quotes/light punctuation
    t = t.replace(/^[（(「『"'\s]+|[）)」』"'\s]+$/g, "");
    t = t.replace(/^[，,、…—\-~～·\s]+|[，,、…—\-~～·\s]+$/g, "");
    if (!t || t.length > 6) return false;
    return FILLER_CORE_RE.test(t);
}

/**
 * Strip repetitive filler micro-sentence loops (`嗯/好/行/对/go` >= 3x) inside a
 * completed prior turn's thinking string while keeping real reasoning intact.
 *   - Returns the original string unchanged when fewer than 3 filler micro-sentences
 *     appear (idempotent, preserves single normal `"好。"` endings).
 *   - Returns `null` when `>= 3` filler micro-sentences were stripped and zero
 *     real reasoning remains (triggering fallback to `drop_completed`).
 */
export function stripThinkingLoopsText(thinking: string): string | null {
    if (!thinking) return null;
    const parts = thinking.split(/([。！？!?；;\r\n]+)/);
    interface Seg {
        clause: string;
        delim: string;
        filler: boolean;
        empty: boolean;
    }
    const segs: Seg[] = [];
    let fillerCount = 0;
    for (let i = 0; i < parts.length; i += 2) {
        const clause = parts[i] ?? "";
        const delim = parts[i + 1] ?? "";
        const empty = clause.trim().length === 0;
        const filler = !empty && isFillerMicroSentence(clause);
        if (filler) fillerCount++;
        segs.push({ clause, delim, filler, empty });
    }
    if (fillerCount < 3) return thinking;
    const kept = segs.filter((s) => !s.filler && !(s.empty && s.delim === ""));
    const rebuilt = kept.map((s) => s.clause + s.delim).join("").trim();
    return rebuilt.length > 0 ? rebuilt : null;
}

function toBlockArray(content: unknown): unknown[] {
    if (Array.isArray(content)) return content;
    if (typeof content === "string") return [{ type: "text", text: content }];
    return [];
}

function mergeAdjacentAnthropicUserMessages<T>(messages: T[]): T[] {
    if (messages.length <= 1) return messages;
    const out: T[] = [];
    for (const raw of messages) {
        const prev = out[out.length - 1];
        if (
            prev &&
            typeof prev === "object" &&
            raw &&
            typeof raw === "object" &&
            (prev as { role?: unknown }).role === "user" &&
            (raw as { role?: unknown }).role === "user"
        ) {
            const pObj = prev as Record<string, unknown>;
            const rObj = raw as Record<string, unknown>;
            out[out.length - 1] = {
                ...pObj,
                content: [...toBlockArray(pObj.content), ...toBlockArray(rObj.content)],
            } as unknown as T;
        } else {
            out.push(raw);
        }
    }
    return out;
}

export function sanitizePriorThinkingAnthropic<T>(
    messages: readonly T[],
    mode: OutboundSanitizePriorThinkingMode | undefined,
    upstreamOrigin: string | undefined,
    model?: string | undefined,
): { messages: T[]; strippedBlocks: number; droppedBlocks: number } {
    if (!mode || mode === "off" || messages.length === 0) {
        return { messages: messages as T[], strippedBlocks: 0, droppedBlocks: 0 };
    }
    if (!isDeepSeekOutboundRoute(upstreamOrigin, model)) {
        return { messages: messages as T[], strippedBlocks: 0, droppedBlocks: 0 };
    }
    const lastRealUserIdx = findLastRealUserIndex(messages);
    if (lastRealUserIdx <= 0) {
        return { messages: messages as T[], strippedBlocks: 0, droppedBlocks: 0 };
    }

    let strippedBlocks = 0;
    let droppedBlocks = 0;
    let changed = false;
    const next: T[] = [];
    let droppedWholeAssistant = false;

    for (let idx = 0; idx < messages.length; idx++) {
        const raw = messages[idx]!;
        if (idx >= lastRealUserIdx || !raw || typeof raw !== "object") {
            next.push(raw);
            continue;
        }
        const m = raw as Record<string, unknown>;
        if (m.role !== "assistant" || !Array.isArray(m.content)) {
            next.push(raw);
            continue;
        }
        let msgChanged = false;
        const keptBlocks: unknown[] = [];
        for (const blk of m.content) {
            if (!blk || typeof blk !== "object") {
                keptBlocks.push(blk);
                continue;
            }
            const b = blk as Record<string, unknown>;
            if (b.type === "redacted_thinking") {
                if (mode === "drop_completed") {
                    droppedBlocks++;
                    msgChanged = true;
                    continue;
                }
                keptBlocks.push(blk);
                continue;
            }
            if (b.type === "thinking") {
                if (mode === "drop_completed") {
                    droppedBlocks++;
                    msgChanged = true;
                    continue;
                }
                // mode === "strip_loops"
                const rawThinking = typeof b.thinking === "string" ? b.thinking : "";
                const cleaned = stripThinkingLoopsText(rawThinking);
                if (cleaned === null) {
                    // Fallback to `drop_completed` when nothing real remains
                    droppedBlocks++;
                    msgChanged = true;
                    continue;
                }
                if (cleaned !== rawThinking) {
                    strippedBlocks++;
                    msgChanged = true;
                    keptBlocks.push({ ...b, thinking: cleaned });
                    continue;
                }
            }
            keptBlocks.push(blk);
        }
        if (!msgChanged) {
            next.push(raw);
            continue;
        }
        changed = true;
        if (keptBlocks.length === 0) {
            droppedWholeAssistant = true;
            continue;
        }
        next.push({ ...m, content: keptBlocks } as unknown as T);
    }

    if (!changed) return { messages: messages as T[], strippedBlocks: 0, droppedBlocks: 0 };
    const finalMsgs = droppedWholeAssistant ? mergeAdjacentAnthropicUserMessages(next) : next;
    return { messages: finalMsgs, strippedBlocks, droppedBlocks };
}

function matchesToolPattern(toolName: string, pattern: string): boolean {
    const p = pattern.trim();
    if (!p) return false;
    if (p.endsWith("*")) {
        const prefix = p.slice(0, -1);
        return toolName.startsWith(prefix) || toolName.includes(`__${prefix}`);
    }
    return toolName === p || toolName.endsWith(`__${p}`);
}

function isProtectedToolResultName(toolName: string, extraExcludes: readonly string[]): boolean {
    for (const pat of PROTECTED_TOOL_RESULT_PATTERNS) {
        if (matchesToolPattern(toolName, pat)) return true;
    }
    for (const pat of extraExcludes) {
        if (matchesToolPattern(toolName, pat)) return true;
    }
    return false;
}

function extractToolResultChars(content: unknown): { chars: number; leadTag: string; hasImage: boolean } {
    if (typeof content === "string") {
        const leadTag = ACP_TAG_HEAD_RE.exec(content)?.[1] ?? "";
        return { chars: content.length, leadTag, hasImage: false };
    }
    if (!Array.isArray(content)) return { chars: 0, leadTag: "", hasImage: false };
    let chars = 0;
    let leadTag = "";
    let hasImage = false;
    for (let i = 0; i < content.length; i++) {
        const item = content[i];
        if (!item || typeof item !== "object") continue;
        const o = item as Record<string, unknown>;
        if (o.type === "image") hasImage = true;
        if (o.type === "text" && typeof o.text === "string") {
            if (i === 0) leadTag = ACP_TAG_HEAD_RE.exec(o.text)?.[1] ?? "";
            chars += o.text.length;
        }
    }
    return { chars, leadTag, hasImage };
}

export function normalizeOutboundCompactToolResults(
    raw: boolean | OutboundCompactToolResultsConfig | undefined,
): Required<OutboundCompactToolResultsConfig> | null {
    if (raw === undefined || raw === false) return null;
    if (raw === true) {
        return { enabled: true, clearAtLeastTokens: 4000, keepRecent: 3, minResultChars: 400, excludeTools: [] };
    }
    if (raw.enabled === false) return null;
    return {
        enabled: true,
        clearAtLeastTokens: typeof raw.clearAtLeastTokens === "number" && raw.clearAtLeastTokens >= 0 ? Math.floor(raw.clearAtLeastTokens) : 4000,
        keepRecent: typeof raw.keepRecent === "number" && raw.keepRecent >= 0 ? Math.floor(raw.keepRecent) : 3,
        minResultChars: typeof raw.minResultChars === "number" && raw.minResultChars >= 0 ? Math.floor(raw.minResultChars) : 400,
        excludeTools: Array.isArray(raw.excludeTools) ? [...raw.excludeTools] : [],
    };
}

/**
 * L1 old tool-output pointerization (`outboundCompactOldToolResults`):
 * Runs AFTER `m`-number assignment, protecting `her_*`, `search_context`,
 * `decompress`, `im_send`, `sts`, `compress`, `acp_status`, plus user `excludeTools`
 * and the most recent `keepRecent` tool results. Only pointerizes once total
 * reclaimable tokens across older eligible tool results `>= clearAtLeastTokens`.
 */
export function compactOldToolResultsAnthropic<T>(
    messages: readonly T[],
    rawCfg: boolean | OutboundCompactToolResultsConfig | undefined,
): { messages: T[]; compactedCount: number; savedTokensEst: number } {
    const cfg = normalizeOutboundCompactToolResults(rawCfg);
    if (!cfg || messages.length === 0) {
        return { messages: messages as T[], compactedCount: 0, savedTokensEst: 0 };
    }

    // 1. Collect `tool_use_id -> toolName` across assistant messages
    const toolNameById = new Map<string, string>();
    for (const raw of messages) {
        if (!raw || typeof raw !== "object") continue;
        const m = raw as Record<string, unknown>;
        if (m.role !== "assistant" || !Array.isArray(m.content)) continue;
        for (const blk of m.content) {
            if (!blk || typeof blk !== "object") continue;
            const b = blk as Record<string, unknown>;
            if (b.type === "tool_use" && typeof b.id === "string" && typeof b.name === "string") {
                toolNameById.set(b.id, b.name);
            }
        }
    }

    // 2. Locate all `tool_result` blocks in conversation order
    interface Candidate {
        msgIdx: number;
        blkIdx: number;
        toolName: string;
        chars: number;
        leadTag: string;
        protectedTool: boolean;
        hasImage: boolean;
    }
    const allResults: Candidate[] = [];
    for (let msgIdx = 0; msgIdx < messages.length; msgIdx++) {
        const raw = messages[msgIdx];
        if (!raw || typeof raw !== "object") continue;
        const m = raw as Record<string, unknown>;
        if (m.role !== "user" || !Array.isArray(m.content)) continue;
        for (let blkIdx = 0; blkIdx < m.content.length; blkIdx++) {
            const blk = m.content[blkIdx];
            if (!blk || typeof blk !== "object") continue;
            const b = blk as Record<string, unknown>;
            if (b.type !== "tool_result") continue;
            const callId = typeof b.tool_use_id === "string" ? b.tool_use_id : "";
            const toolName = toolNameById.get(callId) ?? "tool";
            const { chars, leadTag, hasImage } = extractToolResultChars(b.content);
            allResults.push({
                msgIdx,
                blkIdx,
                toolName,
                chars,
                leadTag,
                protectedTool: isProtectedToolResultName(toolName, cfg.excludeTools),
                hasImage,
            });
        }
    }

    if (allResults.length <= cfg.keepRecent) {
        return { messages: messages as T[], compactedCount: 0, savedTokensEst: 0 };
    }

    const cutoff = Math.max(0, allResults.length - cfg.keepRecent);
    const eligible = allResults
        .slice(0, cutoff)
        .filter((c) => !c.protectedTool && !c.hasImage && c.chars >= cfg.minResultChars);

    if (eligible.length === 0) {
        return { messages: messages as T[], compactedCount: 0, savedTokensEst: 0 };
    }

    let reclaimableTokens = 0;
    for (const c of eligible) {
        reclaimableTokens += Math.max(0, Math.ceil(c.chars / 4) - 25);
    }
    if (reclaimableTokens < cfg.clearAtLeastTokens) {
        return { messages: messages as T[], compactedCount: 0, savedTokensEst: 0 };
    }

    const byMsg = new Map<number, Map<number, Candidate>>();
    for (const c of eligible) {
        let inner = byMsg.get(c.msgIdx);
        if (!inner) {
            inner = new Map();
            byMsg.set(c.msgIdx, inner);
        }
        inner.set(c.blkIdx, c);
    }

    const out = messages.map((raw, msgIdx) => {
        const targets = byMsg.get(msgIdx);
        if (!targets || !raw || typeof raw !== "object") return raw;
        const m = raw as Record<string, unknown>;
        if (!Array.isArray(m.content)) return raw;
        const nextContent = m.content.map((blk, blkIdx) => {
            const c = targets.get(blkIdx);
            if (!c || !blk || typeof blk !== "object") return blk;
            const b = blk as Record<string, unknown>;
            const refMatch = /m\d+/.exec(c.leadTag);
            const refPart = refMatch ? `，${refMatch[0]}` : "";
            const pointer = `${c.leadTag}[旧工具输出已收起（${c.toolName}${refPart}，约 ${c.chars.toLocaleString("en-US")} 字）—— 如需重看细节请用 search_context 查找或重新读取]`;
            return { ...b, content: pointer };
        });
        return { ...m, content: nextContent } as unknown as T;
    });

    return { messages: out, compactedCount: eligible.length, savedTokensEst: reclaimableTokens };
}

function appendW4HintToSummaryOrOffloadText(text: string): string {
    if (!text.includes("attachments/v1/objects/") || text.includes(W4_HINT_MARKER)) return text;
    const m = ATTACHMENT_TILDE_PATH_RE.exec(text);
    if (!m) return text;
    const samplePath = m[0];
    return `${text}\n[看图提示：上面列出的只读附件图仍在盘上，想重看哪张请直接调 ${W4_HINT_MARKER} "${samplePath}" })]`;
}

/**
 * Opt-in `W4` L1 retrieval hint (`foldHostFileImageHint`):
 * Appends an explicit `read_image({ file_path: "~/.../attachments/v1/objects/..." })`
 * call hint onto outbound `[Compressed conversation section]` / offloaded-image
 * blocks carrying `~/.../attachments/v1/objects/...` paths, WITHOUT mutating
 * stored block summaries or message IDs on disk.
 */
export function injectW4ImageHintAnthropic<T>(messages: readonly T[], enabled: boolean | undefined): T[] {
    if (enabled !== true || messages.length === 0) return messages as T[];
    let changed = false;
    const out = messages.map((raw) => {
        if (!raw || typeof raw !== "object") return raw;
        const m = raw as Record<string, unknown>;
        if (m.role === "assistant") return raw;
        if (typeof m.content === "string") {
            const next = appendW4HintToSummaryOrOffloadText(m.content);
            if (next !== m.content) {
                changed = true;
                return { ...m, content: next } as unknown as T;
            }
            return raw;
        }
        if (Array.isArray(m.content)) {
            let blkChanged = false;
            const nextContent = m.content.map((blk) => {
                if (!blk || typeof blk !== "object") return blk;
                const b = blk as Record<string, unknown>;
                if (b.type === "text" && typeof b.text === "string") {
                    const next = appendW4HintToSummaryOrOffloadText(b.text);
                    if (next !== b.text) {
                        blkChanged = true;
                        return { ...b, text: next };
                    }
                }
                return blk;
            });
            if (blkChanged) {
                changed = true;
                return { ...m, content: nextContent } as unknown as T;
            }
        }
        return raw;
    });
    return changed ? out : (messages as T[]);
}

export function injectW4ImageHintGoogle<T>(contents: readonly T[], enabled: boolean | undefined): T[] {
    if (enabled !== true || contents.length === 0) return contents as T[];
    let changed = false;
    const out = contents.map((raw) => {
        if (!raw || typeof raw !== "object") return raw;
        const c = raw as Record<string, unknown>;
        if (c.role === "model" || !Array.isArray(c.parts)) return raw;
        let partChanged = false;
        const nextParts = c.parts.map((part) => {
            if (!part || typeof part !== "object") return part;
            const p = part as Record<string, unknown>;
            if (p.thought === true || (typeof p.thoughtSignature === "string" && p.thoughtSignature.length > 0)) return part;
            if (typeof p.text === "string") {
                const next = appendW4HintToSummaryOrOffloadText(p.text);
                if (next !== p.text) {
                    partChanged = true;
                    return { ...p, text: next };
                }
            }
            return part;
        });
        if (partChanged) {
            changed = true;
            return { ...c, parts: nextParts } as unknown as T;
        }
        return raw;
    });
    return changed ? out : (contents as T[]);
}

/**
 * Optional L1 `[Compressed conversation section]` block-ID tagger (`bN` on fold anchors):
 * Preserves `startsWith("[Compressed conversation section]")` (`[Compressed conversation section] [b12]...`)
 * so every kernel/host `startsWith(SUMMARY_HEADER)` guard stays 100% intact!
 */
export function stampSummaryAnchorBlockIdsCore(messages: readonly CoreMessage[], enabled: boolean | undefined): CoreMessage[] {
    if (enabled !== true || messages.length === 0) return messages as CoreMessage[];
    let changed = false;
    const out = messages.map((raw) => {
        const m = raw;
        if (m.role !== "system" || m.contentType !== "text" || !m.id.startsWith("acp_summary_") || typeof m.text !== "string") return m;
        const blockId = m.id.slice("acp_summary_".length);
        if (!blockId || !m.text.startsWith(SUMMARY_PREFIX)) return m;
        const after = m.text.slice(SUMMARY_PREFIX.length);
        if (after.startsWith(` [${blockId}]`)) return m;
        changed = true;
        return { ...m, text: `${SUMMARY_PREFIX} [${blockId}]${after}` };
    });
    return changed ? out : (messages as CoreMessage[]);
}

interface OutboundL1Options {
    tombstonesDir?: string;
    outboundSanitizePriorThinking?: OutboundSanitizePriorThinkingMode;
    outboundCompactOldToolResults?: boolean | OutboundCompactToolResultsConfig;
    foldHostFileImageHint?: boolean;
    upstreamOrigin?: string;
    model?: string;
    state: CompressionState;
    egressCoreMessages?: readonly CoreMessage[];
    log?: (level: string, msg: string) => void;
    sessionId?: string;
}

export function applyAnthropicOutboundL1<T>(messages: readonly T[], opts: OutboundL1Options): T[] {
    let cur = messages as T[];
    const ts = loadTombstones(opts.tombstonesDir);
    if (ts) {
        const masked = maskAnthropicWireTombstones(cur, ts, opts.state, opts.egressCoreMessages);
        if (masked.masked > 0) {
            cur = masked.messages;
            opts.log?.("info", `[${opts.sessionId ?? "session"}] [l1-tombstones] masked ${masked.masked} recalled block(s)`);
        }
    }
    if (opts.outboundCompactOldToolResults) {
        const compacted = compactOldToolResultsAnthropic(cur, opts.outboundCompactOldToolResults);
        if (compacted.compactedCount > 0) {
            cur = compacted.messages;
            opts.log?.("info", `[${opts.sessionId ?? "session"}] [l1-tool-compact] pointerized ${compacted.compactedCount} old tool result(s) (~${compacted.savedTokensEst} tok)`);
        }
    }
    if (opts.foldHostFileImageHint === true) {
        cur = injectW4ImageHintAnthropic(cur, true);
    }
    if (opts.outboundSanitizePriorThinking && opts.outboundSanitizePriorThinking !== "off") {
        const san = sanitizePriorThinkingAnthropic(cur, opts.outboundSanitizePriorThinking, opts.upstreamOrigin, opts.model);
        if (san.strippedBlocks > 0 || san.droppedBlocks > 0) {
            cur = san.messages;
            opts.log?.("info", `[${opts.sessionId ?? "session"}] [l1-thinking] mode=${opts.outboundSanitizePriorThinking} stripped=${san.strippedBlocks} dropped=${san.droppedBlocks}`);
        }
    }
    return cur;
}

export function applyGoogleOutboundL1<T>(contents: readonly T[], opts: OutboundL1Options): T[] {
    let cur = contents as T[];
    const ts = loadTombstones(opts.tombstonesDir);
    if (ts) {
        const masked = maskGoogleWireTombstones(cur, ts, opts.state, opts.egressCoreMessages);
        if (masked.masked > 0) {
            cur = masked.contents;
            opts.log?.("info", `[${opts.sessionId ?? "session"}] [l1-tombstones] masked ${masked.masked} recalled Google part(s)`);
        }
    }
    if (opts.foldHostFileImageHint === true) {
        cur = injectW4ImageHintGoogle(cur, true);
    }
    // Note: outboundSanitizePriorThinking is HARD NO-OP on Google/Gemini by route-lock!
    return cur;
}
