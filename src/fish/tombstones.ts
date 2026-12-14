/**
 * fork 11-27 (D-02 / D-03): Monotonic recall/delete tombstone reader + L1 wire masking.
 *
 * Design invariants:
 *   1. Default OFF (when tombstonesDir is unset, zero filesystem stat/reads run,
 *      preserving 100% E0-wire byte identity).
 *   2. Rejects any tombstone path located inside a `backups/` directory so a
 *      backup rollback can never overwrite or roll back recorded recalls.
 *   3. Stat-cached (`mtimeMs` + `size`) so steady-state turns pay at most one stat.
 *   4. L1 outbound masking runs AFTER `processTurn` (`m`-number assignment) and
 *      fold coverage matching:
 *      - Preserves leading `<acp ...>mNNNNN</acp>` tags verbatim so `m` numbers
 *        never shift.
 *      - NEVER touches assistant `thinking` / `redacted_thinking` / `thought`
 *        blocks or `signature` / `thoughtSignature` fields.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { CompressionBlock, CompressionState, CoreMessage } from "acp-kernel";
import { log as loggerLog } from "../logger.js";

export const TOMBSTONE_MASK_TEXT = "[已撤回或删除]";

const ACP_PREFIX_RE = /^(<acp\b[^>]*>m\d+<\/acp>(?:\r?\n)?)/;
const REF_TAG_RE = /^<acp\b[^>]*>(m0*(\d+))<\/acp>/;
const ONEBOT_MSG_ID_RE = /(?:\[msg_id=([^\]\s]+)\]|\bid="([^"]+)")/g;

export interface TombstoneSet {
    readonly filePath: string;
    readonly size: number;
    /** Normalized `m00123` refs AND numeric string `"123"`. */
    readonly refs: ReadonlySet<string>;
    readonly refNums: ReadonlySet<number>;
    /** Raw message ids (`h_...`, `msg-...`) or eventIds. */
    readonly rawIds: ReadonlySet<string>;
    /** OneBot / bridge source message ids (`sourceMsgNumericId`, `onebotMsgId`, `imMsgId`). */
    readonly sourceMsgIds: ReadonlySet<string>;
    /** Optional sha256 hex digests of recalled text payloads. */
    readonly sha256s: ReadonlySet<string>;
    /** Optional exact substrings / markers explicitly tombstoned. */
    readonly markers: readonly string[];
}

interface CacheEntry {
    mtimeMs: number;
    size: number;
    parsed: TombstoneSet;
}

const cache = new Map<string, CacheEntry>();
const warnedBackupsPath = new Set<string>();

export function clearTombstoneCacheForTest(): void {
    cache.clear();
    warnedBackupsPath.clear();
}

function expandTilde(p: string): string {
    const trimmed = p.trim();
    if (trimmed === "~") return homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
        return path.join(homedir(), trimmed.slice(2));
    }
    return trimmed;
}

export function resolveTombstonesFilePath(dirOrFile: string | undefined | null): string | null {
    if (typeof dirOrFile !== "string" || dirOrFile.trim().length === 0) return null;
    const expanded = path.resolve(expandTilde(dirOrFile));
    const filePath = expanded.toLowerCase().endsWith(".jsonl")
        ? expanded
        : path.join(expanded, "tombstones.jsonl");
    if (/[\\/]backups(?:[\\/]|$)/i.test(filePath)) {
        if (!warnedBackupsPath.has(filePath)) {
            warnedBackupsPath.add(filePath);
            loggerLog("warn", `[tombstones] refusing tombstone path inside backups/: ${filePath}`);
        }
        return null;
    }
    return filePath;
}

function normalizeRefPair(v: string): { ref: string; num: number } | null {
    const m = /^m0*(\d+)$/i.exec(v.trim());
    if (!m) return null;
    const num = Number(m[1]);
    if (!Number.isInteger(num) || num < 0) return null;
    return { ref: `m${String(num).padStart(5, "0")}`, num };
}

function parseTombstonesFile(filePath: string, text: string): TombstoneSet {
    const refs = new Set<string>();
    const refNums = new Set<number>();
    const rawIds = new Set<string>();
    const sourceMsgIds = new Set<string>();
    const sha256s = new Set<string>();
    const markersSet = new Set<string>();
    let count = 0;

    const addRefOrId = (val: unknown): void => {
        if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
            refNums.add(val);
            refs.add(`m${String(val).padStart(5, "0")}`);
            return;
        }
        if (typeof val !== "string") return;
        const s = val.trim();
        if (!s) return;
        const rp = normalizeRefPair(s);
        if (rp) {
            refs.add(rp.ref);
            refNums.add(rp.num);
        } else {
            rawIds.add(s);
        }
    };

    for (const rawLine of text.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        let obj: Record<string, unknown>;
        try {
            obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
            continue;
        }
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) continue;
        count++;
        addRefOrId(obj.ref);
        addRefOrId(obj.msgId);
        addRefOrId(obj.id);
        addRefOrId(obj.eventId);
        addRefOrId(obj.rpcId);
        if (typeof obj.refNum === "number" && Number.isInteger(obj.refNum) && obj.refNum >= 0) {
            refNums.add(obj.refNum);
            refs.add(`m${String(obj.refNum).padStart(5, "0")}`);
        }
        if (Array.isArray(obj.refs)) {
            for (const r of obj.refs) addRefOrId(r);
        }
        for (const k of ["sourceMsgNumericId", "onebotMsgId", "imMsgId", "messageId"] as const) {
            const sv = obj[k];
            if (sv !== undefined && sv !== null && String(sv).trim() !== "") {
                sourceMsgIds.add(String(sv).trim());
            }
        }
        if (typeof obj.sha256 === "string" && /^[0-9a-f]{64}$/i.test(obj.sha256.trim())) {
            sha256s.add(obj.sha256.trim().toLowerCase());
        }
        if (typeof obj.marker === "string" && obj.marker.trim().length >= 4) {
            markersSet.add(obj.marker.trim());
        }
        if (Array.isArray(obj.markers)) {
            for (const mk of obj.markers) {
                if (typeof mk === "string" && mk.trim().length >= 4) markersSet.add(mk.trim());
            }
        }
    }

    return {
        filePath,
        size: count,
        refs,
        refNums,
        rawIds,
        sourceMsgIds,
        sha256s,
        markers: [...markersSet],
    };
}

export function loadTombstones(dirOrFile: string | undefined | null): TombstoneSet | null {
    const filePath = resolveTombstonesFilePath(dirOrFile);
    if (!filePath) return null;
    try {
        if (!existsSync(filePath)) {
            cache.delete(filePath);
            return null;
        }
        const st = statSync(filePath);
        const hit = cache.get(filePath);
        if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
            return hit.parsed.size > 0 ? hit.parsed : null;
        }
        const raw = readFileSync(filePath, "utf8");
        const parsed = parseTombstonesFile(filePath, raw);
        cache.set(filePath, { mtimeMs: st.mtimeMs, size: st.size, parsed });
        return parsed.size > 0 ? parsed : null;
    } catch {
        return null;
    }
}

export function isTombstoneHit(
    ts: TombstoneSet | null | undefined,
    opts: { ref?: string | null; refNum?: number | null; msgId?: string | null; text?: string | null },
): boolean {
    if (!ts || ts.size === 0) return false;
    if (typeof opts.refNum === "number" && ts.refNums.has(opts.refNum)) return true;
    if (typeof opts.ref === "string" && opts.ref.length > 0) {
        const rp = normalizeRefPair(opts.ref);
        if (rp && ts.refNums.has(rp.num)) return true;
        if (ts.refs.has(opts.ref) || ts.rawIds.has(opts.ref)) return true;
    }
    if (typeof opts.msgId === "string" && opts.msgId.length > 0) {
        const baseId = opts.msgId.includes("#") ? opts.msgId.slice(0, opts.msgId.indexOf("#")) : opts.msgId;
        if (ts.rawIds.has(opts.msgId) || ts.rawIds.has(baseId)) return true;
    }
    const text = opts.text;
    if (typeof text === "string" && text.length > 0) {
        const tag = REF_TAG_RE.exec(text);
        if (tag && ts.refNums.has(Number(tag[2]))) return true;
        if (ts.sourceMsgIds.size > 0) {
            ONEBOT_MSG_ID_RE.lastIndex = 0;
            let m: RegExpExecArray | null;
            while ((m = ONEBOT_MSG_ID_RE.exec(text)) !== null) {
                const id = (m[1] ?? m[2] ?? "").trim();
                if (id && ts.sourceMsgIds.has(id)) return true;
            }
        }
        if (ts.markers.length > 0) {
            for (const mk of ts.markers) {
                if (text.includes(mk)) return true;
            }
        }
        if (ts.sha256s.size > 0) {
            const body = text.replace(ACP_PREFIX_RE, "");
            const withdrawn = (s: string) => ts.sha256s.has(createHash("sha256").update(s, "utf8").digest("hex"));
            if (withdrawn(body)) return true;
            // im_send stores JSON arguments, but a withdrawal can name the
            // exact message body. Check before any display normalization.
            if (body.trimStart().startsWith("{") && body.includes('"chat"')) {
                let args;
                try { args = JSON.parse(body); } catch { return false; }
                if (typeof args.chat === "string" && [args.text_zh_cn, args.text].some(t => typeof t === "string" && withdrawn(t))) return true;
            }
        }
    }
    return false;
}

export function blockTouchesTombstone(
    ts: TombstoneSet | null | undefined,
    block: Pick<CompressionBlock, "blockId" | "effectiveMessageIds" | "summary" | "topic">,
    state: CompressionState,
): boolean {
    if (!ts || ts.size === 0) return false;
    if (ts.rawIds.has(block.blockId)) return true;
    const byRaw = state.messageRefs?.byRaw ?? {};
    for (const rawId of block.effectiveMessageIds ?? []) {
        const ref = byRaw[rawId];
        if (isTombstoneHit(ts, { ref, msgId: rawId })) return true;
    }
    if (ts.markers.length > 0) {
        const hay = `${block.topic ?? ""}\n${block.summary ?? ""}`;
        for (const mk of ts.markers) if (hay.includes(mk)) return true;
    }
    return false;
}

function maskSingleTextWithAcpTag(text: string): string {
    const prefix = ACP_PREFIX_RE.exec(text)?.[1] ?? "";
    return `${prefix}${TOMBSTONE_MASK_TEXT}`;
}

/**
 * Mask matching unfolded messages on the Anthropic wire AFTER `m`-number
 * assignment and fold coverage. Never touches assistant `thinking` or
 * `redacted_thinking` blocks (preserving `signature` byte-for-byte).
 */
export function maskAnthropicWireTombstones<T>(
    messages: readonly T[],
    ts: TombstoneSet | null | undefined,
    state: CompressionState,
    egressCoreMessages?: readonly CoreMessage[],
): { messages: T[]; masked: number } {
    if (!ts || ts.size === 0 || messages.length === 0) return { messages: messages as T[], masked: 0 };

    // Build text-snippet / ref lookup from CoreMessages that have rawIds mapped in `byRaw`
    // so even when `renderTags === "none"` (no `<acp>` tag on wire), exact text blocks match.
    const byRaw = state.messageRefs?.byRaw ?? {};
    const tombstonedCoreTexts = new Set<string>();
    if (egressCoreMessages) {
        for (const cm of egressCoreMessages) {
            const baseId = cm.id.includes("#") ? cm.id.slice(0, cm.id.indexOf("#")) : cm.id;
            const ref = byRaw[cm.id] ?? byRaw[baseId];
            if (isTombstoneHit(ts, { ref, msgId: cm.id, text: cm.text })) {
                if (typeof cm.text === "string" && cm.text.length > 0) tombstonedCoreTexts.add(cm.text);
            }
        }
    }

    let masked = 0;
    let changed = false;
    const out = messages.map((rawMsg) => {
        if (!rawMsg || typeof rawMsg !== "object") return rawMsg;
        const m = rawMsg as Record<string, unknown>;
        const role = m.role;
        // Protect assistant thinking blocks & signatures unconditionally:
        // on assistant messages we NEVER touch thinking/redacted_thinking, and by
        // safety contract recalled user/chat messages live on non-assistant roles
        // (or unsigned assistant text only when explicitly tombstoned by m-ref).
        const isAssistant = role === "assistant";
        const hasSignedThinking = isAssistant && Array.isArray(m.content) && m.content.some(
            (b) => b && typeof b === "object" && ((b as { type?: unknown }).type === "thinking" || (b as { type?: unknown }).type === "redacted_thinking"),
        );
        if (hasSignedThinking) return rawMsg;

        if (typeof m.content === "string") {
            if (m.content.startsWith("[Compressed conversation section]")) return rawMsg;
            if (isTombstoneHit(ts, { text: m.content }) || tombstonedCoreTexts.has(m.content)) {
                const nextText = maskSingleTextWithAcpTag(m.content);
                if (nextText !== m.content) {
                    masked++;
                    changed = true;
                    return { ...m, content: nextText } as unknown as T;
                }
            }
            return rawMsg;
        }

        if (Array.isArray(m.content)) {
            let blockChanged = false;
            const nextContent = m.content.map((b) => {
                if (!b || typeof b !== "object") return b;
                const blk = b as Record<string, unknown>;
                if (blk.type === "text" && typeof blk.text === "string") {
                    if (blk.text.startsWith("[Compressed conversation section]")) return b;
                    if (isTombstoneHit(ts, { text: blk.text }) || tombstonedCoreTexts.has(blk.text)) {
                        const nextText = maskSingleTextWithAcpTag(blk.text);
                        if (nextText !== blk.text) {
                            masked++;
                            blockChanged = true;
                            return { ...blk, text: nextText };
                        }
                    }
                }
                return b;
            });
            if (blockChanged) {
                changed = true;
                return { ...m, content: nextContent } as unknown as T;
            }
        }
        return rawMsg;
    });

    return { messages: changed ? out : (messages as T[]), masked };
}

/**
 * Google-wire twin of `maskAnthropicWireTombstones`: masks matching unsigned
 * non-thought text parts with `[已撤回或删除]`, never touching `thought: true`
 * or any part carrying `thoughtSignature`.
 */
export function maskGoogleWireTombstones<T>(
    contents: readonly T[],
    ts: TombstoneSet | null | undefined,
    state: CompressionState,
    egressCoreMessages?: readonly CoreMessage[],
): { contents: T[]; masked: number } {
    if (!ts || ts.size === 0 || contents.length === 0) return { contents: contents as T[], masked: 0 };
    const byRaw = state.messageRefs?.byRaw ?? {};
    const tombstonedCoreTexts = new Set<string>();
    if (egressCoreMessages) {
        for (const cm of egressCoreMessages) {
            const baseId = cm.id.includes("#") ? cm.id.slice(0, cm.id.indexOf("#")) : cm.id;
            const ref = byRaw[cm.id] ?? byRaw[baseId];
            if (isTombstoneHit(ts, { ref, msgId: cm.id, text: cm.text })) {
                if (typeof cm.text === "string" && cm.text.length > 0) tombstonedCoreTexts.add(cm.text);
            }
        }
    }
    let masked = 0;
    let changed = false;
    const out = contents.map((rawContent) => {
        if (!rawContent || typeof rawContent !== "object") return rawContent;
        const c = rawContent as Record<string, unknown>;
        if (!Array.isArray(c.parts)) return rawContent;
        // If a model turn carries any signed part, keep the model turn untouched.
        if (c.role === "model" && c.parts.some((p) => p && typeof p === "object" && ((p as { thought?: unknown }).thought === true || (typeof (p as { thoughtSignature?: unknown }).thoughtSignature === "string" && ((p as { thoughtSignature: string }).thoughtSignature.length > 0))))) {
            return rawContent;
        }
        let partChanged = false;
        const nextParts = c.parts.map((p) => {
            if (!p || typeof p !== "object") return p;
            const part = p as Record<string, unknown>;
            if (part.thought === true) return p;
            if (typeof part.thoughtSignature === "string" && part.thoughtSignature.length > 0) return p;
            if (typeof part.text === "string" && !part.text.startsWith("[Compressed conversation section]")) {
                if (isTombstoneHit(ts, { text: part.text }) || tombstonedCoreTexts.has(part.text)) {
                    const nextText = maskSingleTextWithAcpTag(part.text);
                    if (nextText !== part.text) {
                        masked++;
                        partChanged = true;
                        return { ...part, text: nextText };
                    }
                }
            }
            return p;
        });
        if (partChanged) {
            changed = true;
            return { ...c, parts: nextParts } as unknown as T;
        }
        return rawContent;
    });
    return { contents: changed ? out : (contents as T[]), masked };
}
