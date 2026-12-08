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

import type { CompressionState } from "acp-kernel";
import { applyFollow, classifyRow, compileSettings, type CorpusMessage, type FollowLane } from "../search-cjk/corpus.js";
import { resolveSearchV2Settings, searchV2RawUsable, type SearchV2Settings } from "../search-cjk/settings.js";
import { SEARCH_V2_META_KEY } from "../search-v2.js";
import { FISH_RUNTIME_META_KEY } from "../fish/runtime-state.js";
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
const SLICE_MS = 20;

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
    try {
        compileSettings(s);
        return s;
    } catch {
        return defaults;
    }
}

// process-local generations of the cached tombstone / backfill objects (a
// reload gives a new object): part of the signature, so an edit rebuilds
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

/** What expand shows for a stored row; null = not served (reasoning). */
function displayText(row: HistoryRow, m: ParsedRow): string | null {
    const kind = typeof m.contentType === "string" ? m.contentType : row.kind;
    if (row.kind === "reasoning" || kind === "reasoning") return null;
    const text = typeof m.text === "string" ? m.text : "";
    const tool = typeof m.toolName === "string" ? m.toolName : "";
    if (kind === "tool-call") return `[tool call: ${tool}] ${text}`;
    if (kind === "tool-result") return `[tool result: ${tool}] ${text}`;
    return text;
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
        const runtime = (meta[FISH_RUNTIME_META_KEY] ?? {}) as { tombstonesDir?: unknown };
        const ts = loadTombstones(settings.tombstonesDir ?? (typeof runtime.tombstonesDir === "string" ? runtime.tombstonesDir : undefined));
        const backfill = readBackfill();
        const blockSig = guard(() => reads.historyBlockSig(sessionId));
        const tsGen = generationOf(ts);
        const bfGen = generationOf(backfill.size > 0 ? backfill : null);
        const blockKey = [scope, sessionId, blockSig, tsGen].join("\u0000");
        let blocks = lruGet(blockCache, blockKey);
        if (!blocks) {
            blocks = readBlocks(reads, sessionId, ts);
            lruSet(blockCache, blockKey, blocks, BLOCK_CACHE_MAX);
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
        return {
            conversationId,
            sessionId,
            settings,
            archived,
            blocks,
            signature: `${blockSig}:${tsGen}:${bfGen}`,
            async load(): Promise<HistoryCorpusData> {
                const t = occ();
                const compiled = compileSettings(settings);
                const laneLabels = new Map<string, string>();
                const follow: { follow: FollowLane | null } = { follow: null };
                const docs = new Map<number, HistoryDoc>();
                const info = new Map<number, { roles: Set<string>; ts: number | null }>();
                let after = -1;
                let sliceStart = Date.now();
                for (;;) {
                    const page = guard(() => reads.historyRows(sessionId, after, ROW_PAGE));
                    if (page.length === 0) break;
                    for (const row of page) {
                        after = Math.max(after, row.seq);
                        if (row.refNum === null) continue;
                        let ri = info.get(row.refNum);
                        if (!ri) info.set(row.refNum, (ri = { roles: new Set(), ts: null }));
                        ri.roles.add(row.role);
                        if (row.ts !== null && (ri.ts === null || row.ts < ri.ts)) ri.ts = row.ts;
                        const msg: CorpusMessage | null = classifyRow({ seq: row.seq, refNum: row.refNum, role: row.role, kind: row.kind, retired: false, content: row.content }, settings, compiled, laneLabels);
                        applyFollow(follow, msg, compiled.ownerLabels);
                        if (!msg) continue;
                        if (ts !== null && tombstoned(ts, row, parseRow(row))) continue;
                        mergeDoc(docs, { ...msg, role: row.role });
                    }
                    if (page.length < ROW_PAGE) break;
                    if (Date.now() - sliceStart > SLICE_MS) {
                        await yieldNow();
                        sliceStart = Date.now();
                    }
                }
                const refs: HistoryCorpusData["refs"] = new Map();
                for (const [ref, ri] of info) refs.set(ref, { roles: [...ri.roles].sort(), seenAt: seenAtOf(t, ref, ri.ts), occurredAt: occurredAtOf(t, ref) });
                return { docs: [...docs.values()], refs };
            },
            readRange(lo: number, hi: number): HistoryRangeRow[] {
                const rows = guard(() => reads.historyRowsByRefRange(sessionId, lo, hi));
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
            },
            refBounds() {
                return guard(() => reads.historyRefBounds(sessionId));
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
