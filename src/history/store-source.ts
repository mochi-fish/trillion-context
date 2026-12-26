/**
 * The proxy's source for the read-only history API v1
 * (mochi-fish/trillion-context#2): plain SELECTs on the unified store, nothing
 * else. It never loads a session into the session map, never hydrates, never
 * marks anything dirty, never writes to index.db, never takes the store's
 * session locks and never touches the search_context corpus cache. What it
 * keeps is its own small LRU of parsed block lists and timelines.
 *
 * A conversation id is served when a session row with that id exists (or the
 * plugin lane's conversation map points at one) and the id is a main session:
 * sub-agent and audience lanes (`<id>|sub:…`, `<id>|aud:…`) are not.
 *
 * Cleaning and lanes are search_context's (classifyRow / applyFollow over the
 * live rows in seq order). Retired rows (older generations) are left out.
 * When a message happened is the date-notes reading (A session_ext shards →
 * A2 backfill file → B interval from the first-sight stamps); when it was
 * first seen is the kernel's first-sight stamp, else the row's stamp.
 * Recalled / deleted messages (the tombstone file, when configured) are never
 * searchable; expand masks their text, and a block summary that touches one
 * is masked and not searchable.
 */

import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import type { CompressionState } from "acp-kernel";
import { applyFollow, classifyRow, compileSettings, type CorpusMessage, type FollowLane } from "../search-cjk/corpus.js";
import { resolveSearchV2Settings, searchV2RawUsable, type SearchV2Settings } from "../search-cjk/settings.js";
import { DSH_ARCHIVES_KEY, dshArchivedMessages } from "../dsh-archive.js";
import { DSH_CHECKPOINT_OPEN_TAG } from "../server/dsh-compaction-guard.js";
import { SNAPSHOT_TAG_PREFIX } from "../server/dsh-authored-compaction.js";
import { SEARCH_V2_META_KEY } from "../search-v2.js";
import { FISH_RUNTIME_META_KEY } from "../fish/runtime-state.js";
import { clearAudienceCacheForTest, isOwnerOnlyLedgerReaders, loadReadersLedger, type ReadersLedgerIndex } from "../fish/audience-filter.js";
import { bTierAnchors, readBackfill, readOccShards, type TimelineEntry } from "../fish/occurrence.js";
import { blockTouchesTombstone, isTombstoneHit, loadTombstones, TOMBSTONE_MASK_TEXT, type TombstoneSet } from "../fish/tombstones.js";
import type { HistoryRow, HistoryStoreReads } from "../storage/store.js";
import { HistoryStoreError, type HistoryBlock, type HistoryCorpusData, type HistoryOcc, type HistoryRangeRow, type HistorySession, type HistorySource } from "./core.js";

const ROW_PAGE = 500;
const TIMELINE_PAGE = 2000;
/** Row kinds whose bytes the timeline pass never reads. */
const ALL_KINDS = ["text", "reasoning", "tool-call", "tool-result"];
const BLOCK_CACHE_MAX = 8;
const OCC_CACHE_MAX = 4;
const BRIDGED_CACHE_MAX = 64;
const SLICE_MS = 20;
const LOOKBACK_CHUNK_REFS = 32;
const LEDGER_HASH_CAP_BYTES = 2 * 1024 * 1024;
const DEFAULT_OWNER_LABELS = ["主人", "owner", "桌面", "desk"];

interface BridgedMemo {
    checkedUpToSeq: number;
    maxRef: number;
    isBridged: boolean;
}

const bridgedCacheByReads = new WeakMap<HistoryStoreReads, Map<string, BridgedMemo>>();

function bridgedCacheOf(reads: HistoryStoreReads): Map<string, BridgedMemo> {
    let m = bridgedCacheByReads.get(reads);
    if (!m) {
        m = new Map();
        bridgedCacheByReads.set(reads, m);
    }
    return m;
}

const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r));
const mref = (n: number): string => `m${String(n).padStart(5, "0")}`;

function refNumOf(ref: unknown): number | null {
    if (typeof ref !== "string") return null;
    const m = /^m0*(\d+)$/.exec(ref);
    return m ? Number(m[1]) : null;
}

const baseIdOf = (raw: string): string => (raw.includes("#") ? raw.slice(0, raw.indexOf("#")) : raw);

/** A store failure as the API reports it: busy (retry) or unavailable. */
function storeError(err: unknown): HistoryStoreError {
    if (err instanceof HistoryStoreError) return err;
    const e = err as { code?: unknown; errcode?: unknown; errstr?: unknown; message?: unknown } | null;
    const text = [e?.code, e?.errstr, e?.message].filter((x) => typeof x === "string").join(" ");
    const busy = /SQLITE_(?:BUSY|LOCKED)|database (?:table )?is (?:locked|busy)/i.test(text) || e?.errcode === 5 || e?.errcode === 6;
    return new HistoryStoreError(busy ? "storage_busy" : "index_unavailable");
}

function guard<T>(fn: () => T): T {
    try {
        return fn();
    } catch (err) {
        throw storeError(err);
    }
}

function parseObject(json: string | null | undefined): Record<string, unknown> {
    if (!json) return {};
    try {
        const v = JSON.parse(json) as unknown;
        return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
        return {};
    }
}

function stampTable(v: unknown): Record<string, number> {
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, number>) : {};
}

/** The conversation's search settings: its own stamp (what search_context
 *  used last), else the proxy's compress.search block, else the defaults. */
function settingsOf(meta: Record<string, unknown>, baseSearch: unknown): SearchV2Settings {
    const defaults = resolveSearchV2Settings(undefined, undefined);
    const stamp = meta[SEARCH_V2_META_KEY];
    let s = defaults;
    if (stamp && typeof stamp === "object" && (stamp as { engine?: unknown }).engine === "cjk") s = { ...defaults, ...(stamp as SearchV2Settings) };
    else if (searchV2RawUsable(baseSearch)) s = resolveSearchV2Settings(baseSearch, undefined);
    // Read-only external history API never serves or indexes private reasoning blocks.
    s = { ...s, includeReasoning: false };
    try {
        compileSettings(s);
        return s;
    } catch {
        return { ...defaults, includeReasoning: false };
    }
}

// process-local generations of the cached tombstone / backfill / readersLedger
// objects (a reload gives a new object): part of the signature, so an edit rebuilds
const generations = new WeakMap<object, number>();
let generationSeq = 0;
function generationOf(o: object | null): number {
    if (!o) return 0;
    let g = generations.get(o);
    if (g === undefined) {
        g = ++generationSeq;
        generations.set(o, g);
    }
    return g;
}

const ledgerDigestByPath = new Map<string, string>();

function expandTildePath(p: string): string {
    const trimmed = p.trim();
    if (trimmed === "~") return homedir();
    if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) return path.join(homedir(), trimmed.slice(2));
    return trimmed;
}

function computeReadersLedgerDigest(resolved: string): string {
    try {
        if (!existsSync(resolved)) return "__missing__";
        const st = statSync(resolved);
        const files: string[] = [];
        if (st.isFile()) {
            files.push(resolved);
        } else if (st.isDirectory()) {
            for (const name of readdirSync(resolved).sort()) {
                if (name === "current-audience.json" || (name.endsWith(".jsonl") && (name.startsWith("readers") || name.startsWith("ledger")))) {
                    files.push(path.join(resolved, name));
                }
            }
        }
        const h = createHash("sha256");
        for (const f of files) {
            const fst = statSync(f);
            h.update(f);
            h.update("\u0000");
            if (fst.size <= LEDGER_HASH_CAP_BYTES) {
                h.update(readFileSync(f));
            } else {
                h.update(`${fst.mtimeMs}:${fst.size}`);
            }
            h.update("\u0000");
        }
        return h.digest("hex");
    } catch {
        return "__error__";
    }
}

function loadFreshReadersLedger(dirOrFile: string | undefined | null, settings: SearchV2Settings): ReadersLedgerIndex | null {
    if (typeof dirOrFile !== "string" || dirOrFile.trim().length === 0) return null;
    const resolved = path.resolve(expandTildePath(dirOrFile));
    const digest = computeReadersLedgerDigest(resolved);
    if (ledgerDigestByPath.get(resolved) !== digest) {
        if (digest === "__missing__") ledgerDigestByPath.delete(resolved);
        else ledgerDigestByPath.set(resolved, digest);
        clearAudienceCacheForTest();
    }
    return loadReadersLedger(dirOrFile, {
        ownerIds: settings.ownerIds,
        ownerLabels: settings.ownerLabels,
        headPatterns: settings.headPatterns,
    });
}

function lruGet<V>(m: Map<string, V>, key: string): V | undefined {
    const v = m.get(key);
    if (v !== undefined) {
        m.delete(key);
        m.set(key, v);
    }
    return v;
}

function lruSet<V>(m: Map<string, V>, key: string, v: V, max: number): void {
    m.delete(key);
    m.set(key, v);
    while (m.size > max) m.delete(m.keys().next().value as string);
}

// ---------------------------------------------------------------- blocks

const blockCache = new Map<string, HistoryBlock[]>();

function readBlocks(reads: HistoryStoreReads, sessionId: string, ts: TombstoneSet | null): HistoryBlock[] {
    const rows = guard(() => reads.historyBlocks(sessionId));
    if (rows.length === 0) return [];
    const byRaw: Record<string, string> = {};
    for (const r of guard(() => reads.getRefs(sessionId))) byRaw[r.rawId] = r.ref;
    const stateLike = { messageRefs: { byRaw, byRef: {} } } as unknown as CompressionState;
    const out: HistoryBlock[] = [];
    for (const row of rows) {
        const b = parseObject(row.payloadJson) as { effectiveMessageIds?: unknown; startRef?: unknown; endRef?: unknown; topic?: unknown; summary?: unknown; tier?: unknown };
        const ids = Array.isArray(b.effectiveMessageIds) ? (b.effectiveMessageIds.filter((x) => typeof x === "string") as string[]) : [];
        // the same mapping search_context's coverage uses (byRaw, no base fallback)
        const refSet = new Set<number>();
        for (const raw of ids) {
            const n = refNumOf(byRaw[raw]);
            if (n !== null) refSet.add(n);
        }
        const refs = [...refSet].sort((x, y) => x - y);
        let start = refs.length > 0 ? refs[0]! : refNumOf(b.startRef);
        let end = refs.length > 0 ? refs[refs.length - 1]! : refNumOf(b.endRef);
        if (start === null || end === null) continue;
        if (end < start) [start, end] = [end, start];
        const topic = typeof b.topic === "string" ? b.topic : "";
        const summary = typeof b.summary === "string" ? b.summary : "";
        const touches = ts !== null && blockTouchesTombstone(ts, { blockId: row.blockId, effectiveMessageIds: ids, topic, summary }, stateLike);
        out.push({
            blockId: row.blockId,
            tier: Number.isFinite(row.tier) ? row.tier : typeof b.tier === "number" ? b.tier : 1,
            start,
            end,
            refs,
            summary: touches ? TOMBSTONE_MASK_TEXT : `${topic} ${summary}`.trim(),
            summarySearchable: !touches,
            createdAt: Number.isFinite(row.createdAt) ? row.createdAt : null,
        });
    }
    return out;
}

const archivedCache = new Map<string, readonly number[]>();

/** Row numbers of the messages a dsh archive took off the wire
 *  (src/dsh-archive.ts), without the ones that had been withdrawn before it. */
function readArchivedSeqs(reads: HistoryStoreReads, sessionId: string, meta: Record<string, unknown>): readonly number[] {
    if (meta[DSH_ARCHIVES_KEY] === undefined) return [];
    const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);
    const blocks = guard(() => reads.historyBlocks(sessionId)).map((row) => {
        const b = parseObject(row.payloadJson);
        return { blockId: row.blockId, active: row.active, effectiveMessageIds: strings(b.effectiveMessageIds), directBlockIds: strings(b.directBlockIds) };
    });
    return guard(() => reads.historyRetiredSince(sessionId, dshArchivedMessages(meta, blocks)));
}

// ---------------------------------------------------------------- occurrence

interface OccTable {
    byRef: Map<number, string>;
    stamps: Record<string, number>;
    metaStamps: Record<string, number>;
    a: Map<string, number>;
    a2: Map<string, number>;
    b: Map<number, HistoryOcc>;
}

const occCache = new Map<string, OccTable>();

function readOcc(reads: HistoryStoreReads, sessionId: string, meta: Record<string, unknown>, a2: Map<string, number>): OccTable {
    const kstate = parseObject(guard(() => reads.historyKstate(sessionId)));
    const stamps = stampTable(kstate.tsStamps);
    const byRef = new Map<number, string>();
    for (const r of guard(() => reads.getRefs(sessionId))) {
        const n = refNumOf(r.ref);
        if (n !== null && !byRef.has(n)) byRef.set(n, r.rawId);
    }
    const a = readOccShards(sessionId, { list: (id) => reads.listSessionExt(id) });
    // B: every stored row's role by ref (bytes never read), the same
    // timeline the date notes use; a live row decides over a retired one
    const asstByRef = new Map<number, boolean>();
    let after = -1;
    for (;;) {
        const page = guard(() => reads.searchRowsPage(sessionId, after, TIMELINE_PAGE, ALL_KINDS));
        if (page.length === 0) break;
        for (const r of page) {
            after = Math.max(after, r.seq);
            if (r.refNum === null) continue;
            if (!asstByRef.has(r.refNum) || !r.retired) asstByRef.set(r.refNum, r.role === "assistant");
        }
        if (page.length < TIMELINE_PAGE) break;
    }
    const entries: TimelineEntry[] = [...asstByRef.keys()].sort((x, y) => x - y).map((ref) => {
        const raw = byRef.get(ref);
        const t = raw !== undefined ? stamps[raw] : undefined;
        return { ref, asst: asstByRef.get(ref) === true, ts: typeof t === "number" && Number.isFinite(t) ? t : null };
    });
    return { byRef, stamps, metaStamps: stampTable(meta.tsStamps), a, a2, b: bTierAnchors(entries) };
}

function occurredAtOf(t: OccTable, ref: number): HistoryOcc | null {
    const raw = t.byRef.get(ref);
    if (raw !== undefined) {
        const va = t.a.get(raw);
        if (va !== undefined) return { at: va };
        const v2 = t.a2.get(raw);
        if (v2 !== undefined) return { at: v2 };
    }
    return t.b.get(ref) ?? null;
}

function seenAtOf(t: OccTable, ref: number, rowTs: number | null): number | null {
    const raw = t.byRef.get(ref);
    if (raw !== undefined) {
        const base = baseIdOf(raw);
        for (const v of [t.stamps[raw], t.stamps[base], t.metaStamps[raw], t.metaStamps[base]]) {
            if (typeof v === "number" && Number.isFinite(v) && v > 0) return v;
        }
    }
    return rowTs !== null && Number.isFinite(rowTs) && rowTs > 0 ? rowTs : null;
}

// ---------------------------------------------------------------- rows

interface ParsedRow {
    role?: unknown;
    contentType?: unknown;
    text?: unknown;
    toolName?: unknown;
}

function parseRow(row: HistoryRow): ParsedRow {
    try {
        const v = JSON.parse(row.content) as unknown;
        return v && typeof v === "object" ? (v as ParsedRow) : {};
    } catch {
        return {};
    }
}

/** What expand shows for a stored row; null = not served (reasoning or folded compaction summary). */
function displayText(row: HistoryRow, m: ParsedRow): string | null {
    const kind = typeof m.contentType === "string" ? m.contentType : row.kind;
    if (row.kind === "reasoning" || kind === "reasoning") return null;
    const text = typeof m.text === "string" ? m.text : "";
    const tool = typeof m.toolName === "string" ? m.toolName : "";
    if (kind === "tool-call") return `[tool call: ${tool}] ${text}`;
    if (kind === "tool-result") return `[tool result: ${tool}] ${text}`;
    if (stripLeadingAcpRef(text).trimStart().startsWith("[Compressed conversation section]")) return null;
    return text;
}

const LEADING_ACP_REF_RE = /^\s*(?:\x3cacp\b[^\x3e]*\x3em\d+\x3c\/acp\x3e\s*)?/;
const BRIDGE_HEADER_CHAT_RE = /^[（(\[]([^）)\]\n]{1,120}?)(?:\s*·\s*(claude:desk|desk(?:[:_-][A-Za-z0-9_-]+)?|group(?::[A-Za-z0-9_-]+)?|[a-z][a-z0-9_-]*:[A-Za-z0-9_:-]+))?[）)\]]/;
const INLINE_BRIDGE_HEADER_RE = /[（(\[]([^）)\]\n]{1,120}?)\s*·\s*(claude:desk|desk(?:[:_-][A-Za-z0-9_-]+)?|group(?::[A-Za-z0-9_-]+)?|[a-z][a-z0-9_-]*:[A-Za-z0-9_:-]+)[）)\]]/g;
const USER_MESSAGE_OPEN_RE = /<user_message(?:\s+([^>\n]*))?>/gi;
const ENV_ATTR_RE = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function stripLeadingAcpRef(text: string): string {
    return text.replace(LEADING_ACP_REF_RE, "");
}

function isGroupToken(tok: string): boolean {
    return tok.startsWith("telegram:-") || tok === "group" || tok.startsWith("group:") || tok.startsWith("qq:group:") || /:group(?::|$)/.test(tok);
}

function labelHasGroupToken(label: string): boolean {
    return isGroupToken(label) || /(?:^|[\s·:_-])group(?:$|[\s·:_-])/i.test(label) || /QQ\s*群/i.test(label);
}

function isDeskToken(tok: string): boolean {
    return !isGroupToken(tok) && (tok === "claude:desk" || tok === "desk" || tok.startsWith("desk:") || tok.startsWith("desk-") || tok.startsWith("desk_"));
}

function isRecognizedBridgeLane(lane: string): boolean {
    return (
        lane.startsWith("qq:") ||
        lane.startsWith("telegram:") ||
        isGroupToken(lane) ||
        isDeskToken(lane) ||
        lane.startsWith("claude:") ||
        lane.startsWith("guest:") ||
        lane.startsWith("mc:") ||
        lane.startsWith("vrc:") ||
        lane.startsWith("sts:")
    );
}

function effectiveOwnerLabels(compiled: ReturnType<typeof compileSettings>): Set<string> {
    return new Set([...DEFAULT_OWNER_LABELS, ...compiled.ownerLabels]);
}

function lookupLedgerReaders(ledger: ReadersLedgerIndex | null, row: HistoryRow): readonly string[] | null {
    if (!ledger) return null;
    if (row.refNum !== null) {
        const byRef = ledger.byRefNum.get(row.refNum);
        if (byRef !== undefined) return byRef;
    }
    if (row.msgId) {
        const base = baseIdOf(row.msgId);
        const byRaw = ledger.byRawId.get(row.msgId) ?? ledger.byRawId.get(base);
        if (byRaw !== undefined) return byRaw;
    }
    return null;
}

function isOwnerBridgeLaneAndLabel(
    lane: string,
    label: string,
    compiled: ReturnType<typeof compileSettings>,
    ownerLabels: ReadonlySet<string>,
): boolean {
    if (isGroupToken(lane) || labelHasGroupToken(label)) return false;
    if (isDeskToken(lane)) return true;
    if (lane.startsWith("qq:private:")) {
        const uid = lane.slice("qq:private:".length).trim();
        if (!uid) return false;
        return compiled.ownerIds.size > 0 ? compiled.ownerIds.has(uid) : ownerLabels.has(label);
    }
    if (lane === "") return label.length > 0 && ownerLabels.has(label);
    return false;
}

interface UserRowAudienceCheck {
    hasBridgeSignal: boolean;
    hasHeader: boolean;
    allHeadersOwner: boolean;
    hasGroupHeader: boolean;
    hasEnvelope: boolean;
    allEnvelopesOwner: boolean;
}

function parseTagAttrs(attrSrc: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    ENV_ATTR_RE.lastIndex = 0;
    for (const am of attrSrc.matchAll(ENV_ATTR_RE)) {
        attrs[am[1]!] = am[2] ?? am[3] ?? "";
    }
    return attrs;
}

/**
 * Inspect ALL lines, ALL routing headers (`（... · qq:...）`), and ALL `<user_message ...>`
 * envelopes inside a `user` row (never just line 0) so mixed/spoofed rows fail closed.
 */
function inspectUserRowAudience(
    text: string,
    settings: SearchV2Settings,
    compiled: ReturnType<typeof compileSettings>,
    ownerLabels: ReadonlySet<string>,
    hasReaderRecord = false,
): UserRowAudienceCheck {
    let hasBridgeSignal = false;
    let hasHeader = false;
    let allHeadersOwner = true;
    let hasGroupHeader = false;
    let hasEnvelope = false;
    let allEnvelopesOwner = true;

    const recordHeader = (lane: string, label: string): void => {
        hasHeader = true;
        hasBridgeSignal = true;
        if (isGroupToken(lane) || labelHasGroupToken(label)) {
            hasGroupHeader = true;
            allHeadersOwner = false;
            return;
        }
        // The paired alias alone is plain text. The caller also checks the readers on this exact row.
        if (lane === "telegram:owner" && hasReaderRecord) return;
        if (!isOwnerBridgeLaneAndLabel(lane, label, compiled, ownerLabels)) {
            allHeadersOwner = false;
        }
    };

    for (const rawLine of text.split(/\r?\n/)) {
        const clean = stripLeadingAcpRef(rawLine).trimStart();
        if (!clean) continue;
        let matchedHead = false;
        for (const h of compiled.heads) {
            if (h.global) h.lastIndex = 0;
            const hm = h.exec(clean);
            if (!hm || hm.index !== 0) continue;
            matchedHead = true;
            const label = typeof hm.groups?.label === "string" ? hm.groups.label.trim() : "";
            const lane = typeof hm.groups?.lane === "string" ? hm.groups.lane.trim() : "";
            recordHeader(lane, label);
            break;
        }
        if (!matchedHead) {
            const bm = BRIDGE_HEADER_CHAT_RE.exec(clean);
            if (bm) {
                const label = (bm[1] ?? "").trim();
                const lane = (bm[2] ?? "").trim();
                const isGroup = isGroupToken(lane) || labelHasGroupToken(label);
                const isBridge = (lane.length > 0 && isRecognizedBridgeLane(lane)) || isGroup || (!lane && clean.startsWith("（") && ownerLabels.has(label));
                if (isBridge) recordHeader(lane, label);
            }
        }
    }

    INLINE_BRIDGE_HEADER_RE.lastIndex = 0;
    for (const im of text.matchAll(INLINE_BRIDGE_HEADER_RE)) {
        const label = (im[1] ?? "").trim();
        const lane = (im[2] ?? "").trim();
        if (!isRecognizedBridgeLane(lane) && !isGroupToken(lane) && !labelHasGroupToken(label)) continue;
        recordHeader(lane, label);
    }

    const seenEnvIds = new Set<string>();
    const checkEnvelopeAttrs = (attrs: Record<string, string>): void => {
        hasEnvelope = true;
        hasBridgeSignal = true;
        for (const key of ["chat", "lane", "channel", "group"] as const) {
            const v = attrs[key]?.trim();
            if (v && isGroupToken(v)) {
                hasGroupHeader = true;
                allEnvelopesOwner = false;
            }
        }
        const idRaw = attrs[settings.idAttr] ?? attrs.qq ?? attrs.id ?? attrs.uid ?? attrs.user_id ?? attrs.sender_id;
        const idVal = typeof idRaw === "string" ? idRaw.trim() : "";
        const nickRaw = attrs[settings.speakerAttr] ?? attrs.nickname ?? attrs.name ?? attrs.sender;
        const nickVal = typeof nickRaw === "string" ? nickRaw.trim() : "";
        if (idVal) seenEnvIds.add(idVal);
        if (compiled.ownerIds.size > 0) {
            if (!idVal || !compiled.ownerIds.has(idVal)) {
                allEnvelopesOwner = false;
            }
        } else {
            const nickOk = nickVal.length > 0 && (ownerLabels.has(nickVal) || nickVal === settings.ownerName);
            if (!nickOk || seenEnvIds.size > 1) {
                allEnvelopesOwner = false;
            }
        }
    };

    USER_MESSAGE_OPEN_RE.lastIndex = 0;
    for (const em of text.matchAll(USER_MESSAGE_OPEN_RE)) {
        checkEnvelopeAttrs(parseTagAttrs(em[1] ?? ""));
    }
    if (compiled.envelope) {
        compiled.envelope.lastIndex = 0;
        for (const em of text.matchAll(compiled.envelope)) {
            const attrSrc = em.groups?.attrs ?? em[1] ?? "";
            if (!attrSrc && em[0].toLowerCase().startsWith("<user_message")) continue;
            checkEnvelopeAttrs(parseTagAttrs(attrSrc));
        }
    }

    return { hasBridgeSignal, hasHeader, allHeadersOwner, hasGroupHeader, hasEnvelope, allEnvelopesOwner };
}

function rowIndicatesBridge(
    row: HistoryRow,
    parsed: ParsedRow,
    settings: SearchV2Settings,
    compiled: ReturnType<typeof compileSettings>,
    ownerLabels: ReadonlySet<string>,
): boolean {
    const toolName = typeof parsed.toolName === "string" ? parsed.toolName.trim() : "";
    if (toolName === "im_send" || toolName === "qq_history") return true;
    const effRole = typeof parsed.role === "string" ? parsed.role : row.role;
    if (effRole !== "user") return false;
    const text = typeof parsed.text === "string" ? parsed.text : "";
    return inspectUserRowAudience(text, settings, compiled, ownerLabels).hasBridgeSignal;
}

function isOwnerVerifiedImSendText(rawArgsText: string, ownerIds: ReadonlySet<string>, ownerTurn: boolean): boolean {
    let chat = "";
    try {
        const args = JSON.parse(rawArgsText) as { chat?: unknown };
        if (typeof args?.chat === "string") chat = args.chat.trim();
    } catch {
        return false;
    }
    if (!chat || isGroupToken(chat)) return false;
    if (chat === "telegram:owner") return ownerTurn;
    if (isDeskToken(chat)) return true;
    if (chat.startsWith("qq:private:")) {
        const uid = chat.slice("qq:private:".length).trim();
        return uid.length > 0 && ownerIds.has(uid);
    }
    return false;
}

interface RowVerifyState {
    inOwnerTurn: boolean;
    turnHasUser: boolean;
    turnTainted: boolean;
    sawAssistantSinceUser: boolean;
    lastToolCallName: string;
    lastImSendOwner: boolean;
}

/** Fail-closed owner verification per stored row with monotonic turn taint. */
function stepRowVerification(
    row: HistoryRow,
    parsed: ParsedRow,
    msg: CorpusMessage | null,
    settings: SearchV2Settings,
    compiled: ReturnType<typeof compileSettings>,
    ownerLabels: ReadonlySet<string>,
    ledger: ReadersLedgerIndex | null,
    isBridged: boolean,
    state: RowVerifyState,
): boolean {
    const effRole = typeof parsed.role === "string" ? parsed.role : row.role;
    const effKind = typeof parsed.contentType === "string" ? parsed.contentType : row.kind;
    const rawToolName = typeof parsed.toolName === "string" ? parsed.toolName.trim() : "";
    const toolName = rawToolName || (effKind === "tool-result" ? state.lastToolCallName : "");
    const text = typeof parsed.text === "string" ? parsed.text : "";

    if (effKind === "tool-call") {
        state.lastToolCallName = rawToolName;
    } else if (effRole === "user" || (effRole === "assistant" && effKind === "text")) {
        state.lastToolCallName = "";
    }

    if (effRole === "assistant" || effRole === "tool") {
        state.sawAssistantSinceUser = true;
    }

    if (toolName === "qq_history" || msg?.lane === "tool:qq_history" || msg?.kind === "others") {
        return false;
    }

    const ledgerReaders = lookupLedgerReaders(ledger, row)
        ?? (effRole === "user" ? ledger?.telegramReaders?.(text) : undefined) ?? null;

    if (effKind === "tool-call" && toolName === "im_send") {
        const chatOk = isOwnerVerifiedImSendText(text, compiled.ownerIds, state.inOwnerTurn && state.turnHasUser);
        const ledgerOk = ledgerReaders === null || isOwnerOnlyLedgerReaders(ledgerReaders);
        const ov = chatOk && ledgerOk;
        state.lastImSendOwner = ov;
        return ov;
    }
    if (effKind === "tool-result" && toolName === "im_send") {
        const ledgerOk = ledgerReaders === null || isOwnerOnlyLedgerReaders(ledgerReaders);
        return state.lastImSendOwner && ledgerOk;
    }

    if (effRole === "user") {
        // A dsh checkpoint is a compilation of summaries, not something the user said.
        if (stripLeadingAcpRef(text).trimStart().startsWith("[Compressed conversation section]") || (text.includes(DSH_CHECKPOINT_OPEN_TAG) && text.includes(SNAPSHOT_TAG_PREFIX))) {
            return false;
        }
        if (!state.turnHasUser || state.sawAssistantSinceUser) {
            state.turnHasUser = true;
            state.turnTainted = false;
            state.sawAssistantSinceUser = false;
        }
        const audCheck = inspectUserRowAudience(text, settings, compiled, ownerLabels, ledgerReaders !== null);
        let ov: boolean;
        if (msg && isGroupToken(msg.lane)) {
            ov = false;
        } else if (ledgerReaders !== null) {
            const rowTainted = audCheck.hasGroupHeader || (audCheck.hasHeader && !audCheck.allHeadersOwner) || (audCheck.hasEnvelope && !audCheck.allEnvelopesOwner);
            ov = !rowTainted && isOwnerOnlyLedgerReaders(ledgerReaders);
        } else if (isBridged) {
            ov = audCheck.hasHeader && audCheck.allHeadersOwner && !audCheck.hasGroupHeader && (!audCheck.hasEnvelope || audCheck.allEnvelopesOwner);
        } else {
            const rowTainted = audCheck.hasGroupHeader || (audCheck.hasHeader && !audCheck.allHeadersOwner) || (audCheck.hasEnvelope && !audCheck.allEnvelopesOwner);
            ov = !rowTainted;
        }
        if (!ov) {
            state.turnTainted = true;
            state.inOwnerTurn = false;
            return false;
        }
        state.inOwnerTurn = !state.turnTainted;
        return true;
    }

    if (msg && isGroupToken(msg.lane)) {
        return false;
    }

    if (ledgerReaders !== null) {
        return !state.turnTainted && isOwnerOnlyLedgerReaders(ledgerReaders);
    }

    return state.inOwnerTurn;
}

function tombstoned(ts: TombstoneSet | null, row: HistoryRow, m: ParsedRow): boolean {
    if (!ts || row.refNum === null) return false;
    return isTombstoneHit(ts, { ref: mref(row.refNum), refNum: row.refNum, msgId: row.msgId, text: typeof m.text === "string" ? m.text : null });
}

type HistoryDoc = HistoryCorpusData["docs"][number];

function mergeDoc(map: Map<number, HistoryDoc>, msg: HistoryDoc): void {
    const prev = map.get(msg.ref);
    if (!prev) {
        map.set(msg.ref, msg);
        return;
    }
    if (msg.ownerVerified === false) prev.ownerVerified = false;
    // several cores of one message: append the distinct lines
    for (const l of msg.lines) if (!prev.lines.some((p) => p.text === l.text && p.speaker === l.speaker)) prev.lines.push(l);
}

// ---------------------------------------------------------------- source

interface StoreSourceOpts {
    /** Separates cache entries (one per store / sessions dir). */
    scope: string;
    /** The proxy's base `compress.search` block (used when a conversation
     *  carries no settings stamp of its own). */
    baseSearch?: unknown;
    /** The plugin lane's conversation → session map, read only. */
    peekConversation?: (conversationId: string) => string | undefined;
}

/** A history source over the unified store's read-only slice. Throws
 *  HistoryStoreError("index_unavailable") when there is no store to read. */
export function storeHistorySource(reads: HistoryStoreReads | null, opts: StoreSourceOpts): HistorySource {
    if (!reads) throw new HistoryStoreError("index_unavailable");
    const scope = `store:${opts.scope}`;
    const openSession = (conversationId: string, sessionId: string, row: { status: string; updatedAt: number; metadataJson: string }): HistorySession => {
        const archived = row.status === "archived";
        const meta = parseObject(row.metadataJson);
        const settings = settingsOf(meta, opts.baseSearch);
        const runtime = (meta[FISH_RUNTIME_META_KEY] ?? {}) as { tombstonesDir?: unknown; readersLedgerDir?: unknown };
        const ts = loadTombstones(settings.tombstonesDir ?? (typeof runtime.tombstonesDir === "string" ? runtime.tombstonesDir : undefined));
        const readersLedger = loadFreshReadersLedger(
            settings.readersLedgerDir ?? (typeof runtime.readersLedgerDir === "string" ? runtime.readersLedgerDir : undefined),
            settings,
        );
        const backfill = readBackfill();
        const blockSig = guard(() => reads.historyBlockSig(sessionId));
        const tsGen = generationOf(ts);
        const bfGen = generationOf(backfill.size > 0 ? backfill : null);
        const rlGen = generationOf(readersLedger);
        const blockKey = [scope, sessionId, blockSig, tsGen].join("\u0000");
        let blocks = lruGet(blockCache, blockKey);
        if (!blocks) {
            blocks = readBlocks(reads, sessionId, ts);
            lruSet(blockCache, blockKey, blocks, BLOCK_CACHE_MAX);
        }
        const archivedKey = [scope, sessionId, blockSig, row.updatedAt].join("\u0000");
        let archivedSeqs = lruGet(archivedCache, archivedKey);
        if (!archivedSeqs) {
            archivedSeqs = readArchivedSeqs(reads, sessionId, meta);
            lruSet(archivedCache, archivedKey, archivedSeqs, BLOCK_CACHE_MAX);
        }
        const occKey = [scope, sessionId, row.updatedAt, bfGen].join("\u0000");
        const occ = (): OccTable => {
            let t = lruGet(occCache, occKey);
            if (!t) {
                t = readOcc(reads, sessionId, meta, backfill);
                lruSet(occCache, occKey, t, OCC_CACHE_MAX);
            }
            return t;
        };
        const bridgedCache = bridgedCacheOf(reads);
        const bridgedKey = [scope, sessionId, JSON.stringify(settings.ownerLabels)].join("\u0000");
        let bridgedMemo: boolean | undefined;
        const detectIsBridged = (): boolean => {
            if (bridgedMemo !== undefined) return bridgedMemo;
            if (readersLedger !== null || settings.ownerIds.length > 0 || settings.headPatterns.length > 0) {
                bridgedMemo = true;
                return true;
            }
            const bounds = guard(() => reads.historyRefBounds(sessionId, archivedSeqs));
            if (!bounds) {
                bridgedCache.delete(bridgedKey);
                bridgedMemo = false;
                return false;
            }
            const cached = lruGet(bridgedCache, bridgedKey);
            if (cached && bounds.max >= cached.maxRef && cached.isBridged) {
                bridgedMemo = true;
                return true;
            }
            const compiled = compileSettings(settings);
            const ownerLabels = effectiveOwnerLabels(compiled);
            let after = cached && bounds.max >= cached.maxRef ? cached.checkedUpToSeq : -1;
            for (;;) {
                const page = guard(() => reads.historyRows(sessionId, after, ROW_PAGE, archivedSeqs));
                if (page.length === 0) break;
                for (const r of page) {
                    after = Math.max(after, r.seq);
                    if (rowIndicatesBridge(r, parseRow(r), settings, compiled, ownerLabels)) {
                        lruSet(bridgedCache, bridgedKey, { checkedUpToSeq: after, maxRef: bounds.max, isBridged: true }, BRIDGED_CACHE_MAX);
                        bridgedMemo = true;
                        return true;
                    }
                }
                if (page.length < ROW_PAGE) break;
            }
            lruSet(bridgedCache, bridgedKey, { checkedUpToSeq: after, maxRef: bounds.max, isBridged: false }, BRIDGED_CACHE_MAX);
            bridgedMemo = false;
            return false;
        };
        const findTurnAnchorLo = (targetRef: number): number => {
            if (targetRef <= 1) return 1;
            let cursorHi = targetRef;
            let seenUser = false;
            let earliestUserRef = 1;
            while (cursorHi >= 1) {
                const cursorLo = Math.max(1, cursorHi - LOOKBACK_CHUNK_REFS + 1);
                const chunk = guard(() => reads.historyRowsByRefRange(sessionId, cursorLo, cursorHi, archivedSeqs));
                for (let i = chunk.length - 1; i >= 0; i--) {
                    const r = chunk[i]!;
                    if (r.refNum === null) continue;
                    const parsed = parseRow(r);
                    const effRole = typeof parsed.role === "string" ? parsed.role : r.role;
                    if (effRole === "user") {
                        seenUser = true;
                        earliestUserRef = r.refNum;
                    } else if (seenUser) {
                        return earliestUserRef;
                    }
                }
                if (cursorLo === 1) return seenUser ? earliestUserRef : 1;
                cursorHi = cursorLo - 1;
            }
            return seenUser ? earliestUserRef : 1;
        };
        return {
            conversationId,
            sessionId,
            settings,
            archived,
            blocks,
            signature: `${blockSig}:${tsGen}:${bfGen}:${rlGen}`,
            async load(): Promise<HistoryCorpusData> {
                const t = occ();
                const compiled = compileSettings(settings);
                const ownerLabels = effectiveOwnerLabels(compiled);
                const laneLabels = new Map<string, string>();
                const follow: { follow: FollowLane | null } = { follow: null };
                const bridgedDocs = new Map<number, HistoryDoc>();
                const standaloneDocs = new Map<number, HistoryDoc>();
                const info = new Map<number, { roles: Set<string>; ts: number | null; ovBridged: boolean; ovStandalone: boolean }>();
                let sawBridgeRow = readersLedger !== null || settings.ownerIds.length > 0 || settings.headPatterns.length > 0;
                const bridgedState: RowVerifyState = { inOwnerTurn: false, turnHasUser: false, turnTainted: false, sawAssistantSinceUser: false, lastToolCallName: "", lastImSendOwner: false };
                const standaloneState: RowVerifyState = { inOwnerTurn: true, turnHasUser: false, turnTainted: false, sawAssistantSinceUser: false, lastToolCallName: "", lastImSendOwner: false };
                let after = -1;
                let maxRefSeen = 0;
                let sliceStart = Date.now();
                for (;;) {
                    const page = guard(() => reads.historyRows(sessionId, after, ROW_PAGE, archivedSeqs));
                    if (page.length === 0) break;
                    for (const row of page) {
                        after = Math.max(after, row.seq);
                        if (row.refNum === null) continue;
                        if (row.refNum > maxRefSeen) maxRefSeen = row.refNum;
                        const parsed = parseRow(row);
                        if (!sawBridgeRow && rowIndicatesBridge(row, parsed, settings, compiled, ownerLabels)) sawBridgeRow = true;
                        let ri = info.get(row.refNum);
                        if (!ri) info.set(row.refNum, (ri = { roles: new Set(), ts: null, ovBridged: true, ovStandalone: true }));
                        ri.roles.add(row.role);
                        if (row.ts !== null && (ri.ts === null || row.ts < ri.ts)) ri.ts = row.ts;
                        const msg: CorpusMessage | null = classifyRow({ seq: row.seq, refNum: row.refNum, role: row.role, kind: row.kind, retired: false, content: row.content }, settings, compiled, laneLabels);
                        applyFollow(follow, msg, compiled.ownerLabels);
                        const ovB = stepRowVerification(row, parsed, msg, settings, compiled, ownerLabels, readersLedger, true, bridgedState);
                        const ovS = stepRowVerification(row, parsed, msg, settings, compiled, ownerLabels, readersLedger, false, standaloneState);
                        const effKind = typeof parsed.contentType === "string" ? parsed.contentType : row.kind;
                        if (effKind !== "reasoning" && row.kind !== "reasoning") {
                            if (!ovB) ri.ovBridged = false;
                            if (!ovS) ri.ovStandalone = false;
                        }
                        if (!msg) continue;
                        if (ts !== null && tombstoned(ts, row, parsed)) continue;
                        mergeDoc(bridgedDocs, { ...msg, lines: [...msg.lines], role: row.role, ownerVerified: ovB });
                        mergeDoc(standaloneDocs, { ...msg, lines: [...msg.lines], role: row.role, ownerVerified: ovS });
                    }
                    if (page.length < ROW_PAGE) break;
                    if (Date.now() - sliceStart > SLICE_MS) {
                        await yieldNow();
                        sliceStart = Date.now();
                    }
                }
                const isBridged = sawBridgeRow;
                bridgedMemo = isBridged;
                lruSet(bridgedCache, bridgedKey, { checkedUpToSeq: after, maxRef: maxRefSeen, isBridged }, BRIDGED_CACHE_MAX);
                const refs: HistoryCorpusData["refs"] = new Map();
                for (const [ref, ri] of info) {
                    const ownerVerified = isBridged ? ri.ovBridged : ri.ovStandalone;
                    refs.set(ref, {
                        roles: [...ri.roles].sort(),
                        seenAt: seenAtOf(t, ref, ri.ts),
                        occurredAt: occurredAtOf(t, ref),
                        ownerVerified,
                        isGroup: !ownerVerified,
                    });
                }
                const chosenDocs = isBridged ? bridgedDocs : standaloneDocs;
                const outDocs: HistoryDoc[] = [];
                for (const d of chosenDocs.values()) {
                    const refOv = refs.get(d.ref)?.ownerVerified !== false;
                    outDocs.push({ ...d, ownerVerified: d.ownerVerified === true && refOv });
                }
                return { docs: outDocs, refs, isBridged };
            },
            loadTailAfter(afterRef: number, hiRef: number): HistoryCorpusData {
                if (hiRef <= afterRef) return { docs: [], refs: new Map() };
                const isBridged = detectIsBridged();
                const freshOcc = occ();
                const compiled = compileSettings(settings);
                const ownerLabels = effectiveOwnerLabels(compiled);
                const laneLabels = new Map<string, string>();
                const follow: { follow: FollowLane | null } = { follow: null };
                const docs = new Map<number, HistoryDoc>();
                const info = new Map<number, { roles: Set<string>; ts: number | null; ownerVerified: boolean }>();
                const state: RowVerifyState = { inOwnerTurn: !isBridged, turnHasUser: false, turnTainted: false, sawAssistantSinceUser: false, lastToolCallName: "", lastImSendOwner: false };
                const warmLo = afterRef >= 1 ? findTurnAnchorLo(afterRef) : 1;
                const rows = guard(() => reads.historyRowsByRefRange(sessionId, warmLo, hiRef, archivedSeqs));
                for (const row of rows) {
                    if (row.refNum === null) continue;
                    const parsed = parseRow(row);
                    const msg: CorpusMessage | null = classifyRow({ seq: row.seq, refNum: row.refNum, role: row.role, kind: row.kind, retired: false, content: row.content }, settings, compiled, laneLabels);
                    applyFollow(follow, msg, compiled.ownerLabels);
                    const ov = stepRowVerification(row, parsed, msg, settings, compiled, ownerLabels, readersLedger, isBridged, state);
                    if (row.refNum <= afterRef) continue;
                    let ri = info.get(row.refNum);
                    if (!ri) info.set(row.refNum, (ri = { roles: new Set(), ts: null, ownerVerified: true }));
                    ri.roles.add(row.role);
                    if (row.ts !== null && (ri.ts === null || row.ts < ri.ts)) ri.ts = row.ts;
                    const effKind = typeof parsed.contentType === "string" ? parsed.contentType : row.kind;
                    if (effKind !== "reasoning" && row.kind !== "reasoning" && !ov) ri.ownerVerified = false;
                    if (!msg) continue;
                    if (ts !== null && tombstoned(ts, row, parsed)) continue;
                    mergeDoc(docs, { ...msg, role: row.role, ownerVerified: ov });
                }
                const refs: HistoryCorpusData["refs"] = new Map();
                for (const [ref, ri] of info) {
                    refs.set(ref, {
                        roles: [...ri.roles].sort(),
                        seenAt: seenAtOf(freshOcc, ref, ri.ts),
                        occurredAt: occurredAtOf(freshOcc, ref),
                        ownerVerified: ri.ownerVerified,
                        isGroup: !ri.ownerVerified,
                    });
                }
                const outDocs: HistoryDoc[] = [];
                for (const d of docs.values()) {
                    const refOv = refs.get(d.ref)?.ownerVerified !== false;
                    outDocs.push({ ...d, ownerVerified: d.ownerVerified === true && refOv });
                }
                return { docs: outDocs, refs, isBridged };
            },
            readRange(lo: number, hi: number, rangeOpts?: { excludeGroup?: boolean }): HistoryRangeRow[] {
                if (!rangeOpts?.excludeGroup) {
                    const rows = guard(() => reads.historyRowsByRefRange(sessionId, lo, hi, archivedSeqs));
                    if (rows.length === 0) return [];
                    const t = occ();
                    const out: HistoryRangeRow[] = [];
                    for (const row of rows) {
                        if (row.refNum === null) continue;
                        const m = parseRow(row);
                        const shown = displayText(row, m);
                        out.push({
                            ref: row.refNum,
                            role: row.role,
                            seenAt: seenAtOf(t, row.refNum, row.ts),
                            occurredAt: occurredAtOf(t, row.refNum),
                            text: shown === null ? null : tombstoned(ts, row, m) ? TOMBSTONE_MASK_TEXT : shown,
                        });
                    }
                    return out;
                }
                const isBridged = detectIsBridged();
                const warmLo = findTurnAnchorLo(lo);
                const rows = guard(() => reads.historyRowsByRefRange(sessionId, warmLo, hi, archivedSeqs));
                if (rows.length === 0) return [];
                const compiled = compileSettings(settings);
                const ownerLabels = effectiveOwnerLabels(compiled);
                const laneLabels = new Map<string, string>();
                const state: RowVerifyState = { inOwnerTurn: !isBridged, turnHasUser: false, turnTainted: false, sawAssistantSinceUser: false, lastToolCallName: "", lastImSendOwner: false };
                const taintedRefs = new Set<number>();
                const kept: Array<{ row: HistoryRow; m: ParsedRow }> = [];
                for (const row of rows) {
                    if (row.refNum === null) continue;
                    const m = parseRow(row);
                    const msg: CorpusMessage | null = classifyRow({ seq: row.seq, refNum: row.refNum, role: row.role, kind: row.kind, retired: false, content: row.content }, settings, compiled, laneLabels);
                    const ov = stepRowVerification(row, m, msg, settings, compiled, ownerLabels, readersLedger, isBridged, state);
                    if (row.refNum < lo || row.refNum > hi) continue;
                    const effKind = typeof m.contentType === "string" ? m.contentType : row.kind;
                    if (effKind !== "reasoning" && row.kind !== "reasoning" && !ov) taintedRefs.add(row.refNum);
                    if (ov) kept.push({ row, m });
                }
                if (kept.length === 0) return [];
                const t = occ();
                const out: HistoryRangeRow[] = [];
                for (const { row, m } of kept) {
                    if (row.refNum === null || taintedRefs.has(row.refNum)) continue;
                    const shown = displayText(row, m);
                    out.push({
                        ref: row.refNum,
                        role: row.role,
                        seenAt: seenAtOf(t, row.refNum, row.ts),
                        occurredAt: occurredAtOf(t, row.refNum),
                        text: shown === null ? null : tombstoned(ts, row, m) ? TOMBSTONE_MASK_TEXT : shown,
                    });
                }
                return out;
            },
            refBounds() {
                return guard(() => reads.historyRefBounds(sessionId, archivedSeqs));
            },
        };
    };
    return {
        scope,
        open(conversationId: string): HistorySession | null {
            if (conversationId.includes("|")) return null;
            const ids = [conversationId];
            const alias = opts.peekConversation?.(conversationId);
            if (alias !== undefined && alias !== conversationId) ids.push(alias);
            for (const id of ids) {
                if (id.includes("|")) continue;
                const row = guard(() => reads.historySession(id));
                if (row) return openSession(conversationId, id, row);
            }
            return null;
        },
    };
}
