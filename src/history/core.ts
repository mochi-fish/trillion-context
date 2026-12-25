/**
 * Read-only history API v1 (mochi-fish/trillion-context#2), the pure half:
 * request validation, a private bounded index per conversation, search and
 * expand over an abstract source. It never touches the session map, the
 * store's write path or the search_context corpus cache: every index lives in
 * this module's own small LRU and is rebuilt from the source when the
 * conversation's blocks change.
 *
 * Served over HTTP by src/history/http.ts. The proxy's source reads the
 * unified store (src/history/store-source.ts); tools/history-mock.mjs serves a
 * corpus directory through the same code.
 *
 * Scoring is search_context's cjk engine (rankWindows in src/search-v2.ts):
 * the original words of folded messages are cut into the same windows and
 * scored with the same unigram+bigram BM25 and evidence gate; block summaries
 * are a second index, as in search_context. A block's score is its best
 * window or summary. Like search_context, near matches (a char of a short
 * word off) are listed only when nothing passes; one step further, windows
 * that hold a rare word of the query but under half of its evidence (a long
 * sentence full of words the conversation never had) are listed, scored ×
 * the share they cover, only when there is neither — over all requested
 * conversations, after the time filter. Past INDEX_MAX_CHARS of text a conversation is
 * not indexed: it is searched by plain substring matching and the response
 * says `indexState: "degraded"`.
 */

import { createHash } from "node:crypto";
import { indexToRef } from "acp-kernel";
import { redactSecretsInText } from "../log-mask.js";
import { compileSettings, cutWindows, IncrementalLaneWindower, scrubText, type CorpusMessage, type Window } from "../search-cjk/corpus.js";
import { GramIndex } from "../search-cjk/gram-index.js";
import { corpusKeyOf, type SearchV2Settings } from "../search-cjk/settings.js";
import { foldSameLength, isCjkCode } from "../search-cjk/tokenize.js";
import { rankWindows } from "../search-v2.js";

export const HISTORY_API_VERSION = 1;
export const TAIL_BLOCK_ID = "__tail__";

const MAX_CONVERSATIONS = 8;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
const AGG_DEFAULT_LIMIT = 30;
const AGG_MAX_LIMIT = 100;
const MAX_OFFSET = 200;
const MAX_QUERY_CHARS = 2000;
const MAX_ID_CHARS = 512;
const EXPAND_DEFAULT_CHARS = 8000;
/** maxChars above this is served as this (the response says truncated). */
const EXPAND_MAX_CHARS = 32000;
/** At most this many refs are read per expand; a longer range is cut. */
const EXPAND_MAX_REFS = 2000;
/** One result's summary is cut here (the full text is one expand away). */
const SUMMARY_MAX_CHARS = 4000;
/** A conversation with more indexed text than this is searched by substring. */
const INDEX_MAX_CHARS = 6_000_000;
const CACHE_MAX_ENTRIES = 8;
const CACHE_MAX_CHARS = 24_000_000;
/** Building yields to the event loop this often. */
const SLICE_MS = 20;
const DOC_SLICE_MS = 8;

// ---------------------------------------------------------------- source

/** When a message happened: exact, or an interval it lies in. */
export type HistoryOcc = { at: number } | { lo: number; hi: number };
type HistoryRole = "user" | "assistant";

export interface HistoryBlock {
    blockId: string;
    tier: number;
    /** First and last ref number of the block's range. */
    start: number;
    end: number;
    /** Refs the block covers. A ref covered by several blocks is searched as
     *  part of the lowest-tier one (ties: the earlier block in the list), the
     *  same attribution search_context uses. */
    refs: readonly number[];
    /** Display text of the block summary ("topic summary"). */
    summary: string;
    /** False when the summary must not be matched (withheld by the source). */
    summarySearchable: boolean;
    createdAt: number | null;
}

/** One searchable message, already classified (see search-cjk classifyRow). */
type HistoryDoc = CorpusMessage & { role: string; ownerVerified?: boolean };

interface HistoryRefInfo {
    /** Raw roles of the live rows stored at this ref (user / assistant / tool). */
    roles: readonly string[];
    seenAt: number | null;
    occurredAt: HistoryOcc | null;
    ownerVerified?: boolean;
    isGroup?: boolean;
}

export interface HistoryCorpusData {
    docs: HistoryDoc[];
    /** Every ref with at least one live stored row. */
    refs: Map<number, HistoryRefInfo>;
    /** True when the session carries bridge / multi-audience signals. */
    isBridged?: boolean;
}

export interface HistoryRangeRow {
    ref: number;
    role: string;
    seenAt: number | null;
    occurredAt: HistoryOcc | null;
    /** null = stored but not served (the companion's private reasoning). */
    text: string | null;
}

export interface HistorySession {
    conversationId: string;
    sessionId: string;
    /** search_context's settings for this conversation (cleaning, hubs, weights). */
    settings: SearchV2Settings;
    /** The store archived the conversation: its rows and blocks are gone. */
    archived: boolean;
    blocks: HistoryBlock[];
    /** Opaque; changes whenever the block list changes. */
    signature: string;
    /** Searchable messages and per-ref facts (read only on an index miss). */
    load(): Promise<HistoryCorpusData>;
    /** Incremental tail loader for newly arrived refs > afterRef when blocks did not change. */
    loadTailAfter?(afterRef: number, hiRef: number): HistoryCorpusData;
    /** Live rows with a ref in [lo, hi], ascending by ref. */
    readRange(lo: number, hi: number, opts?: { excludeGroup?: boolean }): HistoryRangeRow[];
    /** Lowest and highest ref with a live stored row; null = none. */
    refBounds(): { min: number; max: number } | null;
    /** The source's own spelling of ref n (the mock: the corpus string);
     *  undefined = the store's form (acp-kernel indexToRef, "m00120"). */
    refLabel?(n: number): string | undefined;
}

export interface HistorySource {
    /** Separates cache entries of different sources living in one process. */
    readonly scope: string;
    /** null = no main conversation by that id. Throws HistoryStoreError when
     *  the store cannot be read. */
    open(conversationId: string): HistorySession | null;
}

type HistoryStoreErrorCode = "index_unavailable" | "storage_busy";

export class HistoryStoreError extends Error {
    readonly code: HistoryStoreErrorCode;
    constructor(code: HistoryStoreErrorCode) {
        super(code);
        this.name = "HistoryStoreError";
        this.code = code;
    }
}

// ---------------------------------------------------------------- requests

interface HistoryFail {
    status: number;
    error: string;
    message: string;
}

type Parsed<T> = { ok: true; value: T } | { ok: false; fail: HistoryFail };

interface SearchRequest {
    query: string;
    conversationIds: string[];
    limit: number;
    offset: number;
    since: number | null;
    until: number | null;
    includeUndated: boolean;
    includeUnfolded: boolean;
    excludeGroup: boolean;
    roles: HistoryRole[] | null;
}

type AggregateMode = "count" | "by_day" | "by_lane" | "by_speaker" | "timeline";
const AGGREGATE_MODES: readonly AggregateMode[] = ["count", "by_day", "by_lane", "by_speaker", "timeline"];

interface AggregateRequest {
    mode: AggregateMode;
    query: string;
    conversationIds: string[];
    since: number | null;
    until: number | null;
    includeUndated: boolean;
    includeUnfolded: boolean;
    excludeGroup: boolean;
    roles: HistoryRole[] | null;
    tzOffsetMin: number;
    order: "asc" | "desc";
    limit: number;
}

interface ExpandRequest {
    conversationId: string;
    blockId: string | null;
    ref: { start: number; end: number } | null;
    maxChars: number;
    /** maxChars was above the cap and served as the cap. */
    capped: boolean;
    excludeGroup: boolean;
}

const bad = (message: string): { ok: false; fail: HistoryFail } => ({ ok: false, fail: { status: 400, error: "bad_request", message } });
const AUDIENCE_FAIL: { ok: false; fail: HistoryFail } = { ok: false, fail: { status: 403, error: "forbidden_audience", message: "Only audience \"owner\" is served." } };

function isPlainObject(v: unknown): v is Record<string, unknown> {
    return !!v && typeof v === "object" && !Array.isArray(v);
}

const isInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);

/** Ref n as the API spells it: the source's own string, else the store's
 *  m-ref form (the kernel's indexToRef — the same tokens the store keeps
 *  beside start_ref / end_ref and the model sees). */
function refLabel(sess: HistorySession | null, n: number): string {
    const own = sess?.refLabel?.(n);
    if (own !== undefined) return own;
    // a number the kernel never issues cannot come from the store; never
    // fail a response over one
    return refIssuable(n) ? indexToRef(n) : `m${n}`;
}

/** The kernel issues refs 1..its ceiling; 0 is only a lenient range start. */
function refIssuable(n: number): boolean {
    try {
        indexToRef(n);
        return true;
    } catch {
        return false;
    }
}

const MREF_RE = /^m(\d{1,12})$/;

/** An expand range end: "m00120" (documented) or a plain integer (lenient). */
function parseRefValue(v: unknown): number | null {
    let n: number;
    if (typeof v === "string") {
        const m = MREF_RE.exec(v);
        if (!m) return null;
        n = Number(m[1]);
    } else if (isInt(v)) n = v;
    else return null;
    return n === 0 || refIssuable(n) ? n : null;
}

const ISO_RE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/;

function parseInstant(v: unknown): number | null | undefined {
    if (v === undefined || v === null) return null;
    if (typeof v !== "string" || !ISO_RE.test(v.trim())) return undefined;
    const ms = Date.parse(v.trim());
    return Number.isFinite(ms) ? ms : undefined;
}

function validId(v: unknown): v is string {
    return typeof v === "string" && v.trim().length > 0 && v.length <= MAX_ID_CHARS;
}

export function parseSearchRequest(body: unknown): Parsed<SearchRequest> {
    if (!isPlainObject(body)) return bad("Body must be a JSON object.");
    if (body.audience !== "owner") return AUDIENCE_FAIL;
    const q = body.query;
    if (q !== undefined && q !== null && typeof q !== "string") return bad("query must be a string.");
    const query = typeof q === "string" ? q.trim() : "";
    if (query.length > MAX_QUERY_CHARS) return bad(`query is longer than ${MAX_QUERY_CHARS} characters.`);
    const ids = body.conversationIds;
    if (!Array.isArray(ids) || ids.length === 0) return bad("conversationIds must be a non-empty array.");
    if (ids.length > MAX_CONVERSATIONS) return bad(`conversationIds accepts at most ${MAX_CONVERSATIONS} ids.`);
    if (!ids.every(validId)) return bad("conversationIds must hold non-empty strings.");
    const conversationIds = [...new Set(ids as string[])];
    const limit = body.limit === undefined ? DEFAULT_LIMIT : body.limit;
    if (!isInt(limit) || limit < 1 || limit > MAX_LIMIT) return bad(`limit must be an integer from 1 to ${MAX_LIMIT}.`);
    const offset = body.offset === undefined ? 0 : body.offset;
    if (!isInt(offset) || offset < 0 || offset > MAX_OFFSET) return bad(`offset must be an integer from 0 to ${MAX_OFFSET}.`);
    const since = parseInstant(body.since);
    if (since === undefined) return bad("since must be an ISO 8601 date-time.");
    const until = parseInstant(body.until);
    if (until === undefined) return bad("until must be an ISO 8601 date-time.");
    if (since !== null && until !== null && since > until) return bad("since is later than until.");
    const inc = body.includeUndated;
    if (inc !== undefined && typeof inc !== "boolean") return bad("includeUndated must be a boolean.");
    const unf = body.includeUnfolded;
    if (unf !== undefined && typeof unf !== "boolean") return bad("includeUnfolded must be a boolean.");
    const exg = body.excludeGroup;
    if (exg !== undefined && typeof exg !== "boolean") return bad("excludeGroup must be a boolean.");
    let roles: HistoryRole[] | null = null;
    if (body.roles !== undefined) {
        const r = body.roles;
        if (!Array.isArray(r) || r.length === 0 || !r.every((x) => x === "user" || x === "assistant")) return bad("roles must be a non-empty array of \"user\" / \"assistant\".");
        roles = [...new Set(r as HistoryRole[])].sort();
    }
    return { ok: true, value: { query, conversationIds, limit, offset, since, until, includeUndated: inc === true, includeUnfolded: unf === true, excludeGroup: exg === true, roles } };
}

export function parseAggregateRequest(body: unknown): Parsed<AggregateRequest> {
    if (!isPlainObject(body)) return bad("Body must be a JSON object.");
    if (body.audience !== "owner") return AUDIENCE_FAIL;
    const rawMode = body.mode === undefined ? "count" : body.mode;
    if (typeof rawMode !== "string" || !(AGGREGATE_MODES as readonly string[]).includes(rawMode)) {
        return bad(`mode must be one of ${AGGREGATE_MODES.join(", ")}.`);
    }
    const mode = rawMode as AggregateMode;
    const q = body.query;
    if (q !== undefined && q !== null && typeof q !== "string") return bad("query must be a string.");
    const query = typeof q === "string" ? q.trim() : "";
    if (query.length > MAX_QUERY_CHARS) return bad(`query is longer than ${MAX_QUERY_CHARS} characters.`);
    const ids = body.conversationIds;
    if (!Array.isArray(ids) || ids.length === 0) return bad("conversationIds must be a non-empty array.");
    if (ids.length > MAX_CONVERSATIONS) return bad(`conversationIds accepts at most ${MAX_CONVERSATIONS} ids.`);
    if (!ids.every(validId)) return bad("conversationIds must hold non-empty strings.");
    const conversationIds = [...new Set(ids as string[])];
    const since = parseInstant(body.since);
    if (since === undefined) return bad("since must be an ISO 8601 date-time.");
    const until = parseInstant(body.until);
    if (until === undefined) return bad("until must be an ISO 8601 date-time.");
    if (since !== null && until !== null && since > until) return bad("since is later than until.");
    const inc = body.includeUndated;
    if (inc !== undefined && typeof inc !== "boolean") return bad("includeUndated must be a boolean.");
    const unf = body.includeUnfolded;
    if (unf !== undefined && typeof unf !== "boolean") return bad("includeUnfolded must be a boolean.");
    const exg = body.excludeGroup;
    if (exg !== undefined && typeof exg !== "boolean") return bad("excludeGroup must be a boolean.");
    let roles: HistoryRole[] | null = null;
    if (body.roles !== undefined) {
        const r = body.roles;
        if (!Array.isArray(r) || r.length === 0 || !r.every((x) => x === "user" || x === "assistant")) return bad("roles must be a non-empty array of \"user\" / \"assistant\".");
        roles = [...new Set(r as HistoryRole[])].sort();
    }
    const tz = body.tzOffsetMin === undefined ? 480 : body.tzOffsetMin;
    if (!isInt(tz) || tz < -840 || tz > 840) return bad("tzOffsetMin must be an integer from -840 to 840.");
    const ord = body.order === undefined ? "asc" : body.order;
    if (ord !== "asc" && ord !== "desc") return bad("order must be \"asc\" or \"desc\".");
    const limit = body.limit === undefined ? AGG_DEFAULT_LIMIT : body.limit;
    if (!isInt(limit) || limit < 1 || limit > AGG_MAX_LIMIT) return bad(`limit must be an integer from 1 to ${AGG_MAX_LIMIT}.`);
    return {
        ok: true,
        value: {
            mode,
            query,
            conversationIds,
            since,
            until,
            includeUndated: inc === true,
            includeUnfolded: unf !== false,
            excludeGroup: exg === true,
            roles,
            tzOffsetMin: tz,
            order: ord,
            limit,
        },
    };
}

export function parseExpandRequest(body: unknown): Parsed<ExpandRequest> {
    if (!isPlainObject(body)) return bad("Body must be a JSON object.");
    if (body.audience !== "owner") return AUDIENCE_FAIL;
    if (!validId(body.conversationId)) return bad("conversationId must be a non-empty string.");
    const hasBlock = body.blockId !== undefined && body.blockId !== null;
    const hasRef = body.ref !== undefined && body.ref !== null;
    if (hasBlock === hasRef) return bad("Give exactly one of blockId and ref.");
    let blockId: string | null = null;
    let ref: { start: number; end: number } | null = null;
    if (hasBlock) {
        if (!validId(body.blockId)) return bad("blockId must be a non-empty string.");
        blockId = body.blockId;
    } else {
        const r = body.ref;
        const start = isPlainObject(r) ? parseRefValue(r.start) : null;
        const end = isPlainObject(r) ? parseRefValue(r.end) : null;
        if (start === null || end === null || end < start) return bad("ref must be {start, end}: m-refs like \"m00120\", start <= end.");
        ref = { start, end };
    }
    let maxChars = EXPAND_DEFAULT_CHARS;
    let capped = false;
    if (body.maxChars !== undefined) {
        if (!isInt(body.maxChars) || body.maxChars < 1) return bad("maxChars must be a positive integer.");
        capped = body.maxChars > EXPAND_MAX_CHARS;
        maxChars = Math.min(body.maxChars, EXPAND_MAX_CHARS);
    }
    const exg = body.excludeGroup;
    if (exg !== undefined && typeof exg !== "boolean") return bad("excludeGroup must be a boolean.");
    return { ok: true, value: { conversationId: body.conversationId as string, blockId, ref, maxChars, capped, excludeGroup: exg === true } };
}

// ---------------------------------------------------------------- index

interface BlockFacts {
    block: HistoryBlock;
    occurredAt: { lo: number; hi: number } | null;
    seenAt: { start: number; end: number };
    roles: string[];
    expandable: boolean;
}

type Variant =
    | { mode: "bm25"; index: GramIndex; windows: Window[] }
    | { mode: "substring"; texts: Map<string, string> };

type TailVariant =
    | {
        mode: "bm25";
        index: GramIndex;
        windows: Window[];
        committedCount: number;
        lanes: Map<string, IncrementalLaneWindower>;
        syncedCount: number;
      }
    | {
        mode: "substring";
        texts: Map<string, string>;
        tailText: string;
        syncedCount: number;
      };

type DocVariant =
    | { mode: "bm25"; index: GramIndex; wins: Array<{ lower: string; weight: number }>; syncedCount: number }
    | { mode: "substring"; lowers: string[]; syncedCount: number };

interface SessionIndex {
    chars: number;
    foldedChars: number;
    unfoldedChars: number;
    maxRef: number;
    degraded: boolean;
    isBridged: boolean;
    facts: Map<string, BlockFacts>;
    undated: number;
    /** Searchable docs per block (lowest-tier attribution), ref order. */
    docsByBlock: Map<string, HistoryDoc[]>;
    /** Every searchable live doc (folded + unfolded), ref order. */
    allDocs: HistoryDoc[];
    refsMap: Map<number, HistoryRefInfo>;
    ownerByRef: Map<number, string>;
    unfoldedDocs: HistoryDoc[];
    tailFacts: BlockFacts | null;
    tailFactsOwnerOnly: BlockFacts | null;
    /** Window index per roles filter ("" = every role). */
    variants: Map<string, Promise<Variant>>;
    tailVariants: Map<string, Promise<TailVariant>>;
    /** Message-level index over allDocs for aggregateHistory (append-updated on tail delta). */
    docVariant: Promise<DocVariant> | null;
    summary: { index: GramIndex; blockIds: string[]; lowers: string[] };
}

const cache = new Map<string, SessionIndex>();
const building = new Map<string, Promise<SessionIndex>>();
let indexMaxChars = INDEX_MAX_CHARS;

/** Test seam: index cap override (null = the default). Part of the cache key. */
export function _setHistoryIndexCapForTest(chars: number | null): void {
    indexMaxChars = chars ?? INDEX_MAX_CHARS;
}

const yieldNow = (): Promise<void> => new Promise((r) => setImmediate(r));

function cacheKey(source: HistorySource, sess: HistorySession): string {
    return [source.scope, sess.sessionId, sess.signature, sess.archived ? "a" : "l", corpusKeyOf(sess.settings), indexMaxChars].join("\u0000");
}

async function sessionIndex(source: HistorySource, sess: HistorySession): Promise<SessionIndex> {
    const key = cacheKey(source, sess);
    const hit = cache.get(key);
    if (hit) {
        if (refreshSessionTail(sess, hit)) {
            cache.delete(key);
            cache.set(key, hit);
            return hit;
        }
        cache.delete(key);
    }
    const pending = building.get(key);
    if (pending) return pending;
    const p = buildSessionIndex(source, sess).then((si) => {
        cache.delete(key);
        cache.set(key, si);
        let total = 0;
        for (const v of cache.values()) total += v.chars;
        for (const [k, v] of cache) {
            if (cache.size <= 1 || (cache.size <= CACHE_MAX_ENTRIES && total <= CACHE_MAX_CHARS)) break;
            if (k === key) continue;
            cache.delete(k);
            total -= v.chars;
        }
        return si;
    });
    building.set(key, p);
    try {
        return await p;
    } finally {
        if (building.get(key) === p) building.delete(key);
    }
}

function lineText(l: { speaker: string; text: string }): string {
    return l.speaker ? `${l.speaker}：${l.text}` : l.text;
}

function buildTailFacts(unfoldedDocs: readonly HistoryDoc[], refsMap: Map<number, HistoryRefInfo>, archived: boolean): BlockFacts | null {
    if (unfoldedDocs.length === 0 || archived) return null;
    const tailRefs = [...new Set(unfoldedDocs.map((d) => d.ref))].sort((x, y) => x - y);
    let tLo = Infinity;
    let tHi = -Infinity;
    let tS0 = Infinity;
    let tS1 = -Infinity;
    const tRoles = new Set<string>();
    for (const r of tailRefs) {
        const info = refsMap.get(r);
        if (!info) continue;
        for (const role of info.roles) tRoles.add(role);
        const o = info.occurredAt;
        if (o) {
            tLo = Math.min(tLo, "at" in o ? o.at : o.lo);
            tHi = Math.max(tHi, "at" in o ? o.at : o.hi);
        }
        if (info.seenAt !== null) {
            tS0 = Math.min(tS0, info.seenAt);
            tS1 = Math.max(tS1, info.seenAt);
        }
    }
    const preview = unfoldedDocs
        .slice(0, 4)
        .map((d) => d.lines.map(lineText).join(" "))
        .join(" / ")
        .slice(0, 400);
    const tailBlock: HistoryBlock = {
        blockId: TAIL_BLOCK_ID,
        tier: 0,
        start: tailRefs[0]!,
        end: tailRefs[tailRefs.length - 1]!,
        refs: tailRefs,
        summary: `[unfolded tail] ${preview}`.trim(),
        summarySearchable: false,
        createdAt: null,
    };
    return {
        block: tailBlock,
        occurredAt: tLo <= tHi ? { lo: tLo, hi: tHi } : null,
        seenAt: tS0 <= tS1 ? { start: tS0, end: tS1 } : { start: 0, end: 0 },
        roles: [...tRoles].sort(),
        expandable: true,
    };
}

function appendTailFacts(
    prev: BlockFacts | null,
    addedDocs: readonly HistoryDoc[],
    previewDocs: readonly HistoryDoc[],
    refsMap: Map<number, HistoryRefInfo>,
    archived: boolean,
): BlockFacts | null {
    if (archived) return null;
    if (addedDocs.length === 0) return prev;
    if (!prev) return buildTailFacts(addedDocs, refsMap, archived);
    const tailRefs = [...prev.block.refs];
    let lastRef = tailRefs.length > 0 ? tailRefs[tailRefs.length - 1]! : -Infinity;
    const refSeen = tailRefs.length > 0 && addedDocs.some((d) => d.ref <= lastRef) ? new Set(tailRefs) : null;
    let refsChanged = false;
    const newUniqueRefs: number[] = [];
    for (const d of addedDocs) {
        if (refSeen) {
            if (!refSeen.has(d.ref)) {
                refSeen.add(d.ref);
                tailRefs.push(d.ref);
                newUniqueRefs.push(d.ref);
                refsChanged = true;
            }
        } else if (d.ref > lastRef) {
            lastRef = d.ref;
            tailRefs.push(d.ref);
            newUniqueRefs.push(d.ref);
            refsChanged = true;
        }
    }
    if (refSeen && refsChanged) tailRefs.sort((x, y) => x - y);
    let tLo = prev.occurredAt ? prev.occurredAt.lo : Infinity;
    let tHi = prev.occurredAt ? prev.occurredAt.hi : -Infinity;
    const hasPrevSeen = prev.seenAt.start > 0 || prev.seenAt.end > 0;
    let tS0 = hasPrevSeen ? prev.seenAt.start : Infinity;
    let tS1 = hasPrevSeen ? prev.seenAt.end : -Infinity;
    const tRoles = new Set(prev.roles);
    for (const r of newUniqueRefs) {
        const info = refsMap.get(r);
        if (!info) continue;
        for (const role of info.roles) tRoles.add(role);
        const o = info.occurredAt;
        if (o) {
            tLo = Math.min(tLo, "at" in o ? o.at : o.lo);
            tHi = Math.max(tHi, "at" in o ? o.at : o.hi);
        }
        if (info.seenAt !== null) {
            tS0 = Math.min(tS0, info.seenAt);
            tS1 = Math.max(tS1, info.seenAt);
        }
    }
    const summary = prev.block.refs.length < 4
        ? `[unfolded tail] ${previewDocs.slice(0, 4).map((d) => d.lines.map(lineText).join(" ")).join(" / ").slice(0, 400)}`.trim()
        : prev.block.summary;
    return {
        block: {
            ...prev.block,
            start: tailRefs[0]!,
            end: tailRefs[tailRefs.length - 1]!,
            refs: tailRefs,
            summary,
        },
        occurredAt: tLo <= tHi ? { lo: tLo, hi: tHi } : null,
        seenAt: tS0 <= tS1 ? { start: tS0, end: tS1 } : { start: 0, end: 0 },
        roles: [...tRoles].sort(),
        expandable: true,
    };
}

function isGroupLane(lane: string): boolean {
    return lane.startsWith("qq:group:") || lane.startsWith("group:") || /:group(?::|$)/.test(lane);
}

function isExcludedFromOwnerOnly(refsMap: ReadonlyMap<number, HistoryRefInfo>, d: HistoryDoc): boolean {
    if (isGroupLane(d.lane)) return true;
    const info = refsMap.get(d.ref);
    if (info?.isGroup === true) return true;
    if (d.ownerVerified !== undefined) return !d.ownerVerified || info?.ownerVerified === false;
    if (info?.ownerVerified !== undefined) return !info.ownerVerified;
    return false;
}

function refreshSessionTail(sess: HistorySession, si: SessionIndex): boolean {
    if (sess.archived || !sess.loadTailAfter) return true;
    const bounds = sess.refBounds();
    if (!bounds) return si.maxRef === 0;
    if (bounds.max < si.maxRef) return false;
    if (bounds.max === si.maxRef) return true;
    const delta = sess.loadTailAfter(si.maxRef, bounds.max);
    if (delta.isBridged === true && !si.isBridged) {
        // Session transitioned from standalone to bridged: rebuild full index so earlier header-less rows fail closed.
        return false;
    }
    for (const [r, info] of delta.refs) si.refsMap.set(r, info);
    const newDocs = [...delta.docs].sort((x, y) => x.ref - y.ref || x.seq - y.seq);
    const addedUnfolded: HistoryDoc[] = [];
    let addedChars = 0;
    for (const d of newDocs) {
        if (si.ownerByRef.has(d.ref)) continue;
        si.allDocs.push(d);
        si.unfoldedDocs.push(d);
        addedUnfolded.push(d);
        for (const l of d.lines) addedChars += lineText(l).length + 1;
    }
    si.unfoldedChars += addedChars;
    si.chars = si.foldedChars + si.unfoldedChars;
    const nextDegraded = si.foldedChars > indexMaxChars || si.unfoldedChars > indexMaxChars;
    if (nextDegraded !== si.degraded) {
        si.degraded = nextDegraded;
        si.variants.clear();
        si.tailVariants.clear();
        si.docVariant = null;
    }
    si.tailFacts = appendTailFacts(si.tailFacts, addedUnfolded, si.unfoldedDocs, si.refsMap, sess.archived);
    const addedOwner = addedUnfolded.filter((d) => !isExcludedFromOwnerOnly(si.refsMap, d));
    if (addedOwner.length > 0) {
        const ownerPreview = si.tailFactsOwnerOnly && si.tailFactsOwnerOnly.block.refs.length >= 4
            ? addedOwner
            : si.unfoldedDocs.filter((d) => !isExcludedFromOwnerOnly(si.refsMap, d));
        si.tailFactsOwnerOnly = appendTailFacts(si.tailFactsOwnerOnly, addedOwner, ownerPreview, si.refsMap, sess.archived);
    }
    si.maxRef = bounds.max;
    return true;
}

async function buildSessionIndex(_source: HistorySource, sess: HistorySession): Promise<SessionIndex> {
    const data: HistoryCorpusData = sess.archived ? { docs: [], refs: new Map() } : await sess.load();
    const bounds = sess.archived ? null : sess.refBounds();
    let maxRef = bounds ? bounds.max : 0;
    for (const r of data.refs.keys()) if (r > maxRef) maxRef = r;
    const s = sess.settings;
    const compiled = compileSettings(s);
    // lowest-tier attribution (ties: the earlier block)
    const owner = new Map<number, { tier: number; blockId: string }>();
    for (const b of sess.blocks) {
        for (const r of b.refs) {
            const cur = owner.get(r);
            if (!cur || b.tier < cur.tier) owner.set(r, { tier: b.tier, blockId: b.blockId });
        }
    }
    const ownerByRef = new Map<number, string>();
    for (const [r, o] of owner) ownerByRef.set(r, o.blockId);
    const docsByBlock = new Map<string, HistoryDoc[]>();
    const unfoldedDocs: HistoryDoc[] = [];
    const allDocs = [...data.docs].sort((x, y) => x.ref - y.ref || x.seq - y.seq);
    let chars = 0;
    for (const d of allDocs) {
        const o = owner.get(d.ref);
        if (!o) {
            unfoldedDocs.push(d);
            continue;
        }
        let a = docsByBlock.get(o.blockId);
        if (!a) docsByBlock.set(o.blockId, (a = []));
        a.push(d);
        for (const l of d.lines) chars += lineText(l).length + 1;
    }
    for (const a of docsByBlock.values()) a.sort((x, y) => x.ref - y.ref || x.seq - y.seq);
    const tailFacts = buildTailFacts(unfoldedDocs, data.refs, sess.archived);
    const tailFactsOwnerOnly = buildTailFacts(unfoldedDocs.filter((d) => !isExcludedFromOwnerOnly(data.refs, d)), data.refs, sess.archived);
    const facts = new Map<string, BlockFacts>();
    let undated = 0;
    for (const b of sess.blocks) {
        let lo = Infinity;
        let hi = -Infinity;
        let s0 = Infinity;
        let s1 = -Infinity;
        const roles = new Set<string>();
        let expandable = false;
        for (const r of b.refs) {
            const info = data.refs.get(r);
            if (!info) continue;
            expandable = true;
            for (const role of info.roles) roles.add(role);
            const o = info.occurredAt;
            if (o) {
                lo = Math.min(lo, "at" in o ? o.at : o.lo);
                hi = Math.max(hi, "at" in o ? o.at : o.hi);
            }
            if (info.seenAt !== null) {
                s0 = Math.min(s0, info.seenAt);
                s1 = Math.max(s1, info.seenAt);
            }
        }
        const occurredAt = lo <= hi ? { lo, hi } : null;
        if (!occurredAt) undated++;
        const created = b.createdAt ?? 0;
        facts.set(b.blockId, {
            block: b,
            occurredAt,
            seenAt: s0 <= s1 ? { start: s0, end: s1 } : { start: created, end: created },
            roles: [...roles].sort(),
            expandable: expandable && !sess.archived,
        });
    }
    const summary = { index: new GramIndex(), blockIds: [] as string[], lowers: [] as string[] };
    for (const b of sess.blocks) {
        if (!b.summarySearchable) continue;
        const lw = foldSameLength(scrubText(b.summary, compiled));
        summary.blockIds.push(b.blockId);
        summary.lowers.push(lw);
        summary.index.add(lw);
        chars += lw.length;
    }
    let unfoldedChars = 0;
    for (const d of unfoldedDocs) for (const l of d.lines) unfoldedChars += lineText(l).length + 1;
    return {
        chars: chars + unfoldedChars,
        foldedChars: chars,
        unfoldedChars,
        maxRef,
        degraded: chars > indexMaxChars || unfoldedChars > indexMaxChars,
        isBridged: data.isBridged === true,
        facts,
        undated,
        docsByBlock,
        allDocs,
        refsMap: data.refs,
        ownerByRef,
        unfoldedDocs,
        tailFacts,
        tailFactsOwnerOnly,
        variants: new Map(),
        tailVariants: new Map(),
        docVariant: null,
        summary,
    };
}

async function buildDocVariant(si: SessionIndex): Promise<DocVariant> {
    const targetLen = si.allDocs.length;
    let sliceStart = Date.now();
    if (si.degraded) {
        const lowers: string[] = [];
        for (let i = 0; i < targetLen; i++) {
            const d = si.allDocs[i]!;
            lowers.push(foldSameLength(d.lines.map(lineText).join("\n")));
            if ((i & 31) === 31 && Date.now() - sliceStart >= DOC_SLICE_MS) {
                await yieldNow();
                sliceStart = Date.now();
            }
        }
        return { mode: "substring", lowers, syncedCount: targetLen };
    }
    const index = new GramIndex();
    const wins: Array<{ lower: string; weight: number }> = [];
    for (let i = 0; i < targetLen; i++) {
        const d = si.allDocs[i]!;
        const lower = foldSameLength(d.lines.map(lineText).join("\n"));
        const id = index.add(lower);
        if (id !== wins.length) throw new Error("history doc index: doc id drift");
        wins.push({ lower, weight: d.weight });
        if ((i & 31) === 31 && Date.now() - sliceStart >= DOC_SLICE_MS) {
            await yieldNow();
            sliceStart = Date.now();
        }
    }
    return { mode: "bm25", index, wins, syncedCount: targetLen };
}

function syncDocVariantTail(si: SessionIndex, prev: Promise<DocVariant>): Promise<DocVariant> {
    const next = prev.then(async (dv) => {
        while (dv.syncedCount < si.allDocs.length) {
            const start = dv.syncedCount;
            const targetLen = si.allDocs.length;
            let sliceStart = Date.now();
            for (let i = start; i < targetLen; i++) {
                const d = si.allDocs[i]!;
                const lower = foldSameLength(d.lines.map(lineText).join("\n"));
                if (dv.mode === "substring") {
                    if (dv.lowers.length !== i) throw new Error("history doc index: substring id drift");
                    dv.lowers.push(lower);
                } else {
                    const id = dv.index.add(lower);
                    if (id !== dv.wins.length) throw new Error("history doc index: doc id drift");
                    dv.wins.push({ lower, weight: d.weight });
                }
                if (((i - start) & 31) === 31 && Date.now() - sliceStart >= DOC_SLICE_MS) {
                    await yieldNow();
                    sliceStart = Date.now();
                }
            }
            dv.syncedCount = targetLen;
        }
        return dv;
    });
    si.docVariant = next;
    next.catch(() => {
        if (si.docVariant === next) si.docVariant = null;
    });
    return next;
}

async function docVariantFor(si: SessionIndex): Promise<DocVariant> {
    let p = si.docVariant;
    if (!p) {
        p = buildDocVariant(si);
        si.docVariant = p;
        p.catch(() => {
            if (si.docVariant === p) si.docVariant = null;
        });
    }
    const needLen = si.allDocs.length;
    const dv = await p;
    if (dv.syncedCount >= needLen) return dv;
    const cur = si.docVariant;
    if (cur && cur !== p) {
        const dv2 = await cur;
        if (dv2.syncedCount >= needLen) return dv2;
        return syncDocVariantTail(si, cur);
    }
    return syncDocVariantTail(si, p);
}

function isGroupDoc(si: SessionIndex, d: HistoryDoc): boolean {
    return isExcludedFromOwnerOnly(si.refsMap, d);
}

function syncTailVariant(
    si: SessionIndex,
    key: string,
    prev: Promise<TailVariant>,
    roles: HistoryRole[] | null,
    excludeGroup: boolean,
): Promise<TailVariant> {
    const keep = (d: HistoryDoc): boolean => (roles === null || (roles as string[]).includes(d.role)) && (!excludeGroup || !isGroupDoc(si, d));
    const next = prev.then(async (tv) => {
        while (tv.syncedCount < si.unfoldedDocs.length) {
            const start = tv.syncedCount;
            const targetLen = si.unfoldedDocs.length;
            let sliceStart = Date.now();
            if (tv.mode === "substring") {
                const chunks: string[] = [];
                for (let i = start; i < targetLen; i++) {
                    const d = si.unfoldedDocs[i]!;
                    if (keep(d)) chunks.push(foldSameLength(d.lines.map(lineText).join("\n")));
                    if (((i - start) & 31) === 31 && Date.now() - sliceStart >= DOC_SLICE_MS) {
                        await yieldNow();
                        sliceStart = Date.now();
                    }
                }
                if (chunks.length > 0) {
                    const added = chunks.join("\n");
                    tv.tailText = tv.tailText ? `${tv.tailText}\n${added}` : added;
                    tv.texts.set(TAIL_BLOCK_ID, tv.tailText);
                }
                tv.syncedCount = targetLen;
                continue;
            }
            let anyKept = false;
            for (let i = start; i < targetLen; i++) {
                if (keep(si.unfoldedDocs[i]!)) {
                    anyKept = true;
                    break;
                }
            }
            if (!anyKept) {
                tv.syncedCount = targetLen;
                continue;
            }
            while (tv.windows.length > tv.committedCount) {
                const w = tv.windows.pop()!;
                tv.index.popLast(w.lower);
            }
            for (let i = start; i < targetLen; i++) {
                const d = si.unfoldedDocs[i]!;
                if (!keep(d)) continue;
                let lw = tv.lanes.get(d.lane);
                if (!lw) {
                    lw = new IncrementalLaneWindower(TAIL_BLOCK_ID, d);
                    tv.lanes.set(d.lane, lw);
                }
                // one message can complete several windows before any is pushed
                let nextId = tv.windows.length;
                for (const w of lw.pushMessage(d, () => nextId++)) {
                    const id = tv.index.add(w.lower);
                    if (id !== w.id) throw new Error("history tail index: window id drift");
                    tv.windows.push(w);
                    tv.committedCount = tv.windows.length;
                }
                if (((i - start) & 31) === 31 && Date.now() - sliceStart >= DOC_SLICE_MS) {
                    await yieldNow();
                    sliceStart = Date.now();
                }
            }
            for (const lane of [...tv.lanes.keys()].sort()) {
                const w = tv.lanes.get(lane)!.previewTailWindow(tv.windows.length);
                if (!w) continue;
                const id = tv.index.add(w.lower);
                if (id !== w.id) throw new Error("history tail index: window id drift");
                tv.windows.push(w);
            }
            tv.syncedCount = targetLen;
        }
        return tv;
    });
    si.tailVariants.set(key, next);
    next.catch(() => {
        if (si.tailVariants.get(key) === next) si.tailVariants.delete(key);
    });
    return next;
}

async function tailVariantFor(si: SessionIndex, roles: HistoryRole[] | null, excludeGroup: boolean): Promise<TailVariant> {
    const key = `${roles ? roles.join(",") : ""}${excludeGroup ? "|ng" : ""}`;
    const expectedMode = si.degraded ? "substring" : "bm25";
    let p = si.tailVariants.get(key);
    if (!p) {
        const initial: TailVariant = si.degraded
            ? { mode: "substring", texts: new Map([[TAIL_BLOCK_ID, ""]]), tailText: "", syncedCount: 0 }
            : { mode: "bm25", index: new GramIndex(), windows: [], committedCount: 0, lanes: new Map(), syncedCount: 0 };
        p = syncTailVariant(si, key, Promise.resolve(initial), roles, excludeGroup);
    }
    const needLen = si.unfoldedDocs.length;
    const tv = await p;
    if (tv.mode !== expectedMode) {
        si.tailVariants.delete(key);
        return tailVariantFor(si, roles, excludeGroup);
    }
    if (tv.syncedCount >= needLen) return tv;
    const cur = si.tailVariants.get(key);
    if (cur && cur !== p) {
        const tv2 = await cur;
        if (tv2.mode !== expectedMode) {
            si.tailVariants.delete(key);
            return tailVariantFor(si, roles, excludeGroup);
        }
        if (tv2.syncedCount >= needLen) return tv2;
        return syncTailVariant(si, key, cur, roles, excludeGroup);
    }
    return syncTailVariant(si, key, p, roles, excludeGroup);
}

function variantFor(sess: HistorySession, si: SessionIndex, roles: HistoryRole[] | null, excludeGroup: boolean): Promise<Variant> {
    const key = `${roles ? roles.join(",") : ""}${excludeGroup ? "|ng" : ""}`;
    let v = si.variants.get(key);
    if (!v) {
        v = buildVariant(sess, si, roles, excludeGroup);
        si.variants.set(key, v);
        // a failed build must not stick
        v.catch(() => si.variants.delete(key));
    }
    return v;
}

async function buildVariant(sess: HistorySession, si: SessionIndex, roles: HistoryRole[] | null, excludeGroup: boolean): Promise<Variant> {
    const keep = (d: HistoryDoc): boolean => (roles === null || (roles as string[]).includes(d.role)) && (!excludeGroup || !isGroupDoc(si, d));
    if (si.degraded) {
        const texts = new Map<string, string>();
        for (const b of sess.blocks) {
            const docs = (si.docsByBlock.get(b.blockId) ?? []).filter(keep);
            texts.set(b.blockId, foldSameLength(docs.map((d) => d.lines.map(lineText).join("\n")).join("\n")));
        }
        return { mode: "substring", texts };
    }
    const index = new GramIndex();
    const windows: Window[] = [];
    let nextWindow = 0;
    const nextId = (): number => nextWindow++;
    let sliceStart = Date.now();
    for (const b of sess.blocks) {
        const docs = (si.docsByBlock.get(b.blockId) ?? []).filter(keep);
        const byLane = new Map<string, HistoryDoc[]>();
        for (const d of docs) {
            let a = byLane.get(d.lane);
            if (!a) byLane.set(d.lane, (a = []));
            a.push(d);
        }
        for (const lane of [...byLane.keys()].sort()) {
            for (const w of cutWindows(b.blockId, byLane.get(lane)!, nextId)) {
                const id = index.add(w.lower);
                if (id !== w.id) throw new Error("history index: window id drift");
                windows.push(w);
            }
        }
        if (Date.now() - sliceStart > SLICE_MS) {
            await yieldNow();
            sliceStart = Date.now();
        }
    }
    return { mode: "bm25", index, windows };
}

// ---------------------------------------------------------------- substring (degraded)

const STOP_CHARS = new Set(Array.from("的了是在也就都和吗呢吧啊"));

/** Plain terms for the degraded path: CJK runs as bigrams (a lone char as
 *  itself, unless it is a hub or a stop char), latin / digit words of 2+. */
function substringTerms(query: string, s: SearchV2Settings): string[] {
    const q = foldSameLength(query);
    const hubs = new Set(s.hubs.map((h) => foldSameLength(h)));
    const out = new Set<string>();
    let i = 0;
    while (i < q.length) {
        const c = q.charCodeAt(i);
        if (isCjkCode(c)) {
            let j = i;
            while (j < q.length && isCjkCode(q.charCodeAt(j))) j++;
            const run = q.slice(i, j);
            if (run.length === 1) {
                if (!hubs.has(run) && !STOP_CHARS.has(run)) out.add(run);
            } else {
                for (let k = 0; k + 1 < run.length; k++) {
                    const bg = run.slice(k, k + 2);
                    if (hubs.has(bg) || [...bg].every((ch) => STOP_CHARS.has(ch) || hubs.has(ch))) continue;
                    out.add(bg);
                }
            }
            i = j;
            continue;
        }
        if (/[a-z0-9]/.test(q[i]!)) {
            let j = i;
            while (j < q.length && /[a-z0-9]/.test(q[j]!)) j++;
            if (j - i >= 2) out.add(q.slice(i, j));
            i = j;
            continue;
        }
        i++;
    }
    return [...out];
}

function substringScore(terms: readonly string[], text: string): number {
    if (terms.length === 0 || !text) return 0;
    let hit = 0;
    for (const t of terms) if (text.includes(t)) hit++;
    return hit * 2 >= terms.length && hit > 0 ? hit / terms.length : 0;
}

function hasSearchableContent(s: string): boolean {
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (isCjkCode(c) || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) return true;
    }
    return false;
}

function tooBroadNotice(query: string): string {
    const clipped = query.length > 30 ? `${query.slice(0, 30)}…` : query;
    return `查询词「${clipped}」太宽（只有常用虚词、停用词或高频泛指词），单靠它们分不出具体段落，不是档案里没有；请换一个更具体的词（人名、地方、事件、数字）再试。`;
}

// ---------------------------------------------------------------- search

type ConversationState = "ok" | "no_blocks" | "unknown_conversation";

interface SearchResultItem {
    conversationId: string;
    sessionId: string;
    blockId: string;
    ref: { start: string; end: string };
    occurredAt: { lo: number; hi: number } | null;
    seenAt: { start: number; end: number };
    roles: string[];
    summary: string;
    score: number | null;
    expandable: boolean;
}

interface SearchResponse {
    v: number;
    indexState: "ready" | "degraded";
    indexVersion: string;
    results: SearchResultItem[];
    perConversation: Array<{ conversationId: string; state: ConversationState; blocks: number; undated: number }>;
    hasMore: boolean;
    nextOffset: number | null;
    truncated: boolean;
    tooBroad?: true;
    notice?: string;
}

interface Candidate {
    ci: number;
    sess: HistorySession;
    si: SessionIndex;
    f: BlockFacts;
    score: number | null;
    key: number;
    refOverride?: { start: number; end: number };
}

function clipSummary(text: string): string {
    const t = redactSecretsInText(text);
    if (t.length <= SUMMARY_MAX_CHARS) return t;
    let end = SUMMARY_MAX_CHARS;
    const c = t.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
    return `${t.slice(0, end)}…`;
}

function blockTouchesUnverifiedRef(si: SessionIndex, b: HistoryBlock): boolean {
    const isRefUnverified = (r: number): boolean => {
        const ri = si.refsMap.get(r);
        if (!ri) return true;
        if (ri.isGroup === true || ri.ownerVerified === false) return true;
        if (si.isBridged && ri.ownerVerified !== true) return true;
        return false;
    };
    for (const r of b.refs) {
        if (isRefUnverified(r)) return true;
    }
    if (si.isBridged || b.refs.length === 0) {
        for (let r = b.start; r <= b.end; r++) {
            if (isRefUnverified(r)) return true;
        }
    }
    return false;
}

function blockSummaryForResponse(si: SessionIndex, b: HistoryBlock, excludeGroup: boolean): string {
    if (!excludeGroup || b.blockId === TAIL_BLOCK_ID || !b.summarySearchable) return b.summary;
    if (!blockTouchesUnverifiedRef(si, b)) return b.summary;
    const refSet = b.refs.length > 0 ? new Set(b.refs) : null;
    const ownerDocs = si.allDocs.filter((d) => (refSet ? refSet.has(d.ref) : d.ref >= b.start && d.ref <= b.end) && !isGroupDoc(si, d));
    const preview = ownerDocs
        .slice(0, 4)
        .map((d) => d.lines.map(lineText).join(" "))
        .join(" / ")
        .slice(0, 400)
        .trim();
    return preview || "[group content excluded]";
}

const roundScore = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Search the requested conversations. Throws HistoryStoreError. */
export async function searchHistory(source: HistorySource, req: SearchRequest): Promise<SearchResponse> {
    const perConversation: SearchResponse["perConversation"] = [];
    const versionParts: unknown[] = [];
    const candidates: Candidate[] = [];
    let degraded = false;
    let sawTooBroad = false;
    const windowed = req.since !== null || req.until !== null;
    /** passed / near / partial candidates (query mode). */
    const tiers: Candidate[][] = [[], [], []];
    for (let ci = 0; ci < req.conversationIds.length; ci++) {
        const cid = req.conversationIds[ci]!;
        const sess = source.open(cid);
        if (!sess) {
            perConversation.push({ conversationId: cid, state: "unknown_conversation", blocks: 0, undated: 0 });
            versionParts.push([cid, null]);
            continue;
        }
        versionParts.push(req.includeUnfolded ? [cid, sess.sessionId, sess.signature, sess.archived, sess.refBounds()?.max ?? 0] : [cid, sess.sessionId, sess.signature, sess.archived]);
        if (sess.blocks.length === 0 && !req.includeUnfolded) {
            perConversation.push({ conversationId: cid, state: "no_blocks", blocks: 0, undated: 0 });
            continue;
        }
        if (sess.archived) {
            perConversation.push({ conversationId: cid, state: "no_blocks", blocks: 0, undated: 0 });
            continue;
        }
        const si = await sessionIndex(source, sess);
        const activeTailFacts = req.excludeGroup ? si.tailFactsOwnerOnly : si.tailFacts;
        const includeTail = req.includeUnfolded && activeTailFacts !== null;
        if (sess.blocks.length === 0 && !includeTail) {
            perConversation.push({ conversationId: cid, state: "no_blocks", blocks: 0, undated: 0 });
            continue;
        }
        const blockCount = sess.blocks.length + (includeTail ? 1 : 0);
        const undatedCount = si.undated + (includeTail && activeTailFacts!.occurredAt === null ? 1 : 0);
        perConversation.push({ conversationId: cid, state: "ok", blocks: blockCount, undated: undatedCount });
        const passTime = (f: BlockFacts): boolean => {
            if (!windowed) return true;
            const o = f.occurredAt;
            if (!o) return req.includeUndated;
            return (req.since === null || o.hi >= req.since) && (req.until === null || o.lo <= req.until);
        };
        const factsLookup = (bid: string): BlockFacts | undefined => (bid === TAIL_BLOCK_ID && includeTail ? activeTailFacts ?? undefined : si.facts.get(bid));
        if (!req.query) {
            const allFacts = includeTail ? [...si.facts.values(), activeTailFacts!] : [...si.facts.values()];
            for (const f of allFacts) {
                if (!passTime(f)) continue;
                if (req.roles && !f.roles.some((r) => (req.roles as string[]).includes(r))) continue;
                if (req.excludeGroup) {
                    if (f.block.blockId === TAIL_BLOCK_ID) {
                        const tDocs = si.unfoldedDocs.filter((d) => !isGroupDoc(si, d) && (!req.roles || (req.roles as string[]).includes(d.role)));
                        if (tDocs.length === 0) continue;
                    } else {
                        const bDocs = si.docsByBlock.get(f.block.blockId) ?? [];
                        if (bDocs.length > 0) {
                            if (!bDocs.some((d) => !isGroupDoc(si, d) && (!req.roles || (req.roles as string[]).includes(d.role)))) continue;
                        } else {
                            const hasOwnerRef = f.block.refs.some((r) => {
                                const ri = si.refsMap.get(r);
                                return ri !== undefined && (si.isBridged ? ri.ownerVerified === true : ri.ownerVerified !== false) && ri.isGroup !== true;
                            });
                            if (!hasOwnerRef) continue;
                        }
                    }
                }
                candidates.push({ ci, sess, si, f, score: null, key: f.occurredAt ? f.occurredAt.hi : f.seenAt.end });
            }
            continue;
        }
        if (si.degraded) degraded = true;
        const s = sess.settings;
        const best: Array<Map<string, number>> = [new Map(), new Map(), new Map()];
        const bestTailSpan: Array<{ score: number; start: number; end: number } | null> = [null, null, null];
        const bump = (tier: number, bid: string, score: number): void => {
            if (score > (best[tier]!.get(bid) ?? 0)) best[tier]!.set(bid, score);
        };
        const v = await variantFor(sess, si, req.roles, req.excludeGroup);
        if (v.mode === "bm25") {
            if (v.windows.length > 0) {
                const r = rankWindows(req.query, s, v.index, v.windows, true);
                if (r.tooBroad) sawTooBroad = true;
                [r.passed, r.near, r.partial].forEach((xs, tier) => { for (const x of xs) bump(tier, v.windows[x.doc]!.blockId, x.score); });
            }
            if (!req.roles && !req.excludeGroup && si.summary.blockIds.length > 0) {
                const rs = rankWindows(req.query, s, si.summary.index, si.summary.lowers.map((lower) => ({ lower, weight: 1 })), false);
                if (rs.tooBroad) sawTooBroad = true;
                [rs.passed, rs.near, rs.partial].forEach((xs, tier) => { for (const x of xs) bump(tier, si.summary.blockIds[x.doc]!, x.score); });
            }
        } else {
            const terms = substringTerms(req.query, s);
            if (terms.length === 0 && hasSearchableContent(req.query)) sawTooBroad = true;
            for (const [bid, text] of v.texts) bump(0, bid, substringScore(terms, text));
            if (!req.roles && !req.excludeGroup) for (let i = 0; i < si.summary.blockIds.length; i++) bump(0, si.summary.blockIds[i]!, substringScore(terms, si.summary.lowers[i]!));
        }
        if (includeTail) {
            const tv = await tailVariantFor(si, req.roles, req.excludeGroup);
            if (tv.mode === "bm25") {
                if (tv.windows.length > 0) {
                    const tr = rankWindows(req.query, s, tv.index, tv.windows, true);
                    if (tr.tooBroad) sawTooBroad = true;
                    [tr.passed, tr.near, tr.partial].forEach((xs, tier) => {
                        for (const x of xs) {
                            bump(tier, TAIL_BLOCK_ID, x.score);
                            const w = tv.windows[x.doc]!;
                            const prevSpan = bestTailSpan[tier];
                            if (!prevSpan || x.score > prevSpan.score) {
                                bestTailSpan[tier] = { score: x.score, start: w.refFirst, end: w.refLast };
                            }
                        }
                    });
                }
            } else {
                const terms = substringTerms(req.query, s);
                if (terms.length === 0 && hasSearchableContent(req.query)) sawTooBroad = true;
                const tailText = tv.texts.get(TAIL_BLOCK_ID) ?? "";
                bump(0, TAIL_BLOCK_ID, substringScore(terms, tailText));
            }
        }
        best.forEach((m, tier) => {
            for (const [bid, score] of m) {
                const f = factsLookup(bid);
                if (!f || !passTime(f)) continue;
                const span = bid === TAIL_BLOCK_ID ? bestTailSpan[tier] : null;
                tiers[tier]!.push({
                    ci,
                    sess,
                    si,
                    f,
                    score,
                    key: score,
                    ...(span ? { refOverride: { start: span.start, end: span.end } } : {}),
                });
            }
        });
    }
    // like search_context: near matches only when nothing passes; partial
    // matches (under half the evidence) only when there is neither — over
    // every requested conversation, after the time filter
    if (req.query) {
        const used = tiers.findIndex((x) => x.length > 0);
        if (used >= 0) candidates.push(...tiers[used]!);
    }
    candidates.sort((a, b) => b.key - a.key || a.ci - b.ci || b.f.block.end - a.f.block.end || (a.f.block.blockId < b.f.block.blockId ? -1 : a.f.block.blockId > b.f.block.blockId ? 1 : 0));
    const end = req.offset + req.limit;
    const page = candidates.slice(req.offset, end);
    const more = candidates.length > end;
    const nextOffset = more && end <= MAX_OFFSET ? end : null;
    const indexVersion = `v1:${createHash("sha256").update(JSON.stringify(versionParts)).digest("hex").slice(0, 16)}`;
    const isTooBroad = Boolean(req.query) && candidates.length === 0 && sawTooBroad;
    return {
        v: HISTORY_API_VERSION,
        indexState: degraded ? "degraded" : "ready",
        indexVersion,
        results: page.map((c) => ({
            conversationId: c.sess.conversationId,
            sessionId: c.sess.sessionId,
            blockId: c.f.block.blockId,
            ref: {
                start: refLabel(c.sess, c.refOverride ? c.refOverride.start : c.f.block.start),
                end: refLabel(c.sess, c.refOverride ? c.refOverride.end : c.f.block.end),
            },
            occurredAt: c.f.occurredAt,
            seenAt: c.f.seenAt,
            roles: c.f.roles,
            summary: clipSummary(blockSummaryForResponse(c.si, c.f.block, req.excludeGroup)),
            score: c.score === null ? null : roundScore(c.score),
            expandable: c.f.expandable,
        })),
        perConversation,
        hasMore: nextOffset !== null,
        nextOffset,
        truncated: more && nextOffset === null,
        ...(isTooBroad ? { tooBroad: true as const, notice: tooBroadNotice(req.query) } : {}),
    };
}

// ---------------------------------------------------------------- expand

interface ExpandResponse {
    v: number;
    messages: Array<{ ref: string; role: string; occurredAt: HistoryOcc | null; seenAt: number | null; text: string }>;
    missing: Array<{ start: string; end: string; reason: "archived" | "not_stored" }>;
    truncated: boolean;
}

const BLOCK_NOT_FOUND: HistoryFail = { status: 404, error: "block_not_found", message: "No such block in this conversation." };

/** Expand a block or a ref range. Throws HistoryStoreError. */
export function expandHistory(source: HistorySource, req: ExpandRequest): { ok: true; value: ExpandResponse } | { ok: false; fail: HistoryFail } {
    const sess = source.open(req.conversationId);
    const label = (n: number): string => refLabel(sess, n);
    if (req.blockId === TAIL_BLOCK_ID) {
        if (!sess || sess.archived) return { ok: false, fail: BLOCK_NOT_FOUND };
        const bounds = sess.refBounds();
        if (!bounds) return { ok: false, fail: BLOCK_NOT_FOUND };
        const owned = new Set<number>();
        for (const b of sess.blocks) {
            for (const r of b.refs) owned.add(r);
        }
        const spans: Array<[number, number]> = [];
        let runStart: number | null = null;
        for (let n = bounds.min; n <= bounds.max + 1; n++) {
            const isUnowned = n <= bounds.max && !owned.has(n);
            if (isUnowned && runStart === null) runStart = n;
            if (!isUnowned && runStart !== null) {
                spans.push([runStart, n - 1]);
                runStart = null;
            }
        }
        if (spans.length === 0) return { ok: false, fail: BLOCK_NOT_FOUND };
        let budgetRefs = EXPAND_MAX_REFS;
        let refTruncated = false;
        const keptSpansRev: Array<[number, number]> = [];
        for (let i = spans.length - 1; i >= 0; i--) {
            const [sLo, sHi] = spans[i]!;
            const len = sHi - sLo + 1;
            if (budgetRefs <= 0) {
                refTruncated = true;
                break;
            }
            if (len > budgetRefs) {
                keptSpansRev.push([sHi - budgetRefs + 1, sHi]);
                budgetRefs = 0;
                refTruncated = true;
                if (i > 0) refTruncated = true;
                break;
            }
            keptSpansRev.push([sLo, sHi]);
            budgetRefs -= len;
        }
        const keptSpans = keptSpansRev.reverse();
        const rows: HistoryRangeRow[] = [];
        for (const [sLo, sHi] of keptSpans) {
            rows.push(...sess.readRange(sLo, sHi, { excludeGroup: req.excludeGroup }));
        }
        if (rows.length === 0) {
            if (!req.excludeGroup) return { ok: false, fail: BLOCK_NOT_FOUND };
            const hasAnyStored = keptSpans.some(([sLo, sHi]) => sess.readRange(sLo, sHi).length > 0);
            if (!hasAnyStored) return { ok: false, fail: BLOCK_NOT_FOUND };
        }
        const out: ExpandResponse = { v: HISTORY_API_VERSION, messages: [], missing: [], truncated: req.capped || refTruncated };
        let left = req.maxChars;
        for (const r of rows) {
            if (r.text === null) continue;
            const text = redactSecretsInText(r.text);
            if (text.length > left) {
                out.truncated = true;
                let cut = left;
                if (cut > 0 && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff) cut--;
                if (cut > 0) out.messages.push({ ref: label(r.ref), role: r.role, occurredAt: r.occurredAt, seenAt: r.seenAt, text: `${text.slice(0, cut)}…` });
                break;
            }
            left -= text.length;
            out.messages.push({ ref: label(r.ref), role: r.role, occurredAt: r.occurredAt, seenAt: r.seenAt, text });
        }
        return { ok: true, value: out };
    }
    let lo: number;
    let hi: number;
    if (req.blockId !== null) {
        const b = sess?.blocks.find((x) => x.blockId === req.blockId);
        if (!sess || !b) return { ok: false, fail: BLOCK_NOT_FOUND };
        lo = b.start;
        hi = b.end;
    } else {
        // refs start at 1: a lenient 0 start means "from the first"
        lo = Math.max(req.ref!.start, 1);
        hi = req.ref!.end;
    }
    const out: ExpandResponse = { v: HISTORY_API_VERSION, messages: [], missing: [], truncated: req.capped };
    if (lo > hi) return { ok: true, value: out };
    if (!sess || sess.archived) {
        out.missing.push({ start: label(lo), end: label(hi), reason: sess ? "archived" : "not_stored" });
        return { ok: true, value: out };
    }
    const bounds = sess.refBounds();
    if (!bounds) {
        out.missing.push({ start: label(lo), end: label(hi), reason: "not_stored" });
        return { ok: true, value: out };
    }
    // clip to what is stored
    lo = Math.max(lo, bounds.min);
    hi = Math.min(hi, bounds.max);
    if (lo > hi) return { ok: true, value: out };
    if (hi - lo + 1 > EXPAND_MAX_REFS) {
        lo = hi - EXPAND_MAX_REFS + 1;
        out.truncated = true;
    }
    const rows = sess.readRange(lo, hi, { excludeGroup: req.excludeGroup });
    const present = new Set<number>();
    for (const r of (req.excludeGroup ? sess.readRange(lo, hi) : rows)) present.add(r.ref);
    let run: number | null = null;
    for (let n = lo; n <= hi + 1; n++) {
        const gap = n <= hi && !present.has(n);
        if (gap && run === null) run = n;
        if (!gap && run !== null) {
            out.missing.push({ start: label(run), end: label(n - 1), reason: "not_stored" });
            run = null;
        }
    }
    let left = req.maxChars;
    for (const r of rows) {
        if (r.text === null) continue;
        let text = redactSecretsInText(r.text);
        if (text.length > left) {
            // the budget ends inside this message: what fits, then stop
            out.truncated = true;
            let cut = left;
            if (cut > 0 && text.charCodeAt(cut - 1) >= 0xd800 && text.charCodeAt(cut - 1) <= 0xdbff) cut--;
            if (cut > 0) out.messages.push({ ref: label(r.ref), role: r.role, occurredAt: r.occurredAt, seenAt: r.seenAt, text: `${text.slice(0, cut)}…` });
            break;
        }
        left -= text.length;
        out.messages.push({ ref: label(r.ref), role: r.role, occurredAt: r.occurredAt, seenAt: r.seenAt, text });
    }
    return { ok: true, value: out };
}

// ---------------------------------------------------------------- aggregate

interface AggregateBucket {
    key: string;
    count: number;
    firstDay: string | null;
    lastDay: string | null;
    sampleRefs: Array<{ conversationId: string; ref: string }>;
}

interface AggregateTimelineItem {
    conversationId: string;
    sessionId: string;
    ref: string;
    blockId: string | null;
    day: string | null;
    occurredAt: HistoryOcc | null;
    seenAt: number | null;
    role: string;
    speaker: string;
    lane: string;
    unfolded: boolean;
    score: number | null;
    snippet: string;
}

interface AggregateResponse {
    v: number;
    mode: AggregateMode;
    indexState: "ready" | "degraded";
    indexVersion: string;
    summary: {
        totalMessages: number;
        distinctDays: number;
        distinctSpeakers: number;
        distinctConversations: number;
        firstDay: string | null;
        lastDay: string | null;
        maxDayGap: number | null;
        unfoldedMessages: number;
    };
    buckets: AggregateBucket[];
    timeline: AggregateTimelineItem[];
    perConversation: Array<{ conversationId: string; state: ConversationState; matched: number }>;
    truncated: boolean;
    tooBroad?: true;
    notice?: string;
}

function dayOfOcc(occ: HistoryOcc | null, tzOffsetMin: number): string | null {
    if (!occ) return null;
    const ms = "at" in occ ? occ.at : Math.round((occ.lo + occ.hi) / 2);
    const d = new Date(ms + tzOffsetMin * 60_000);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
}

function sortTimestampOf(occ: HistoryOcc | null, seenAt: number | null): number {
    if (occ) return "at" in occ ? occ.at : occ.hi;
    return seenAt ?? 0;
}

/** Cross-conversation message-level aggregation (count / by_day / by_lane / by_speaker / timeline). */
export async function aggregateHistory(source: HistorySource, req: AggregateRequest): Promise<AggregateResponse> {
    const perConversation: AggregateResponse["perConversation"] = [];
    const versionParts: unknown[] = [];
    let degraded = false;
    let sawTooBroad = false;
    const windowed = req.since !== null || req.until !== null;

    interface Hit {
        ci: number;
        sess: HistorySession;
        doc: HistoryDoc;
        info: HistoryRefInfo | undefined;
        blockId: string | null;
        unfolded: boolean;
        score: number | null;
        day: string | null;
        speaker: string;
        sortKey: number;
    }

    const tierHits: Hit[][] = [[], [], []];
    const directHits: Hit[] = [];

    for (let ci = 0; ci < req.conversationIds.length; ci++) {
        const cid = req.conversationIds[ci]!;
        const sess = source.open(cid);
        if (!sess) {
            perConversation.push({ conversationId: cid, state: "unknown_conversation", matched: 0 });
            versionParts.push([cid, null]);
            continue;
        }
        versionParts.push(req.includeUnfolded ? [cid, sess.sessionId, sess.signature, sess.archived, sess.refBounds()?.max ?? 0] : [cid, sess.sessionId, sess.signature, sess.archived]);
        if (sess.archived) {
            perConversation.push({ conversationId: cid, state: "no_blocks", matched: 0 });
            continue;
        }
        const si = await sessionIndex(source, sess);
        if (si.allDocs.length === 0) {
            perConversation.push({ conversationId: cid, state: "no_blocks", matched: 0 });
            continue;
        }
        if (si.degraded) degraded = true;

        const docCount = si.allDocs.length;
        const eligibleMask = new Uint8Array(docCount);
        let eligibleCount = 0;
        for (let docIdx = 0; docIdx < docCount; docIdx++) {
            const d = si.allDocs[docIdx]!;
            const bid = si.ownerByRef.get(d.ref) ?? null;
            if (bid === null && !req.includeUnfolded) continue;
            if (req.excludeGroup && isGroupDoc(si, d)) continue;
            if (req.roles !== null && !(req.roles as string[]).includes(d.role)) continue;
            const info = si.refsMap.get(d.ref);
            const occ = info?.occurredAt ?? null;
            if (windowed) {
                if (!occ) {
                    if (!req.includeUndated) continue;
                } else {
                    const lo = "at" in occ ? occ.at : occ.lo;
                    const hi = "at" in occ ? occ.at : occ.hi;
                    if ((req.since !== null && hi < req.since) || (req.until !== null && lo > req.until)) continue;
                }
            }
            eligibleMask[docIdx] = 1;
            eligibleCount++;
        }

        const makeHit = (d: HistoryDoc, score: number | null): Hit => {
            const info = si.refsMap.get(d.ref);
            const occ = info?.occurredAt ?? null;
            const bid = si.ownerByRef.get(d.ref) ?? null;
            const firstSpeaker = d.lines.find((l) => l.speaker.trim().length > 0)?.speaker.trim();
            const speaker = firstSpeaker ?? d.role;
            return {
                ci,
                sess,
                doc: d,
                info,
                blockId: bid,
                unfolded: bid === null,
                score,
                day: dayOfOcc(occ, req.tzOffsetMin),
                speaker,
                sortKey: sortTimestampOf(occ, info?.seenAt ?? null),
            };
        };

        if (!req.query) {
            for (let docIdx = 0; docIdx < docCount; docIdx++) {
                if (eligibleMask[docIdx] === 1) directHits.push(makeHit(si.allDocs[docIdx]!, null));
            }
            perConversation.push({ conversationId: cid, state: "ok", matched: eligibleCount });
            continue;
        }

        if (eligibleCount === 0) {
            perConversation.push({ conversationId: cid, state: "ok", matched: 0 });
            continue;
        }

        const dv = await docVariantFor(si);
        if (dv.mode === "substring") {
            const terms = substringTerms(req.query, sess.settings);
            if (terms.length === 0 && hasSearchableContent(req.query)) sawTooBroad = true;
            let convMatched = 0;
            for (let docIdx = 0; docIdx < docCount; docIdx++) {
                if (eligibleMask[docIdx] !== 1) continue;
                const sc = substringScore(terms, dv.lowers[docIdx] ?? "");
                if (sc > 0) {
                    tierHits[0]!.push(makeHit(si.allDocs[docIdx]!, sc));
                    convMatched++;
                }
            }
            perConversation.push({ conversationId: cid, state: "ok", matched: convMatched });
        } else {
            const r = rankWindows(req.query, sess.settings, dv.index, dv.wins, false);
            if (r.tooBroad) sawTooBroad = true;
            let passedEligible = 0;
            let nearEligible = 0;
            for (const x of r.passed) {
                if (x.doc >= docCount || eligibleMask[x.doc] !== 1) continue;
                tierHits[0]!.push(makeHit(si.allDocs[x.doc]!, roundScore(x.score)));
                passedEligible++;
            }
            for (const x of r.near) {
                if (x.doc >= docCount || eligibleMask[x.doc] !== 1) continue;
                tierHits[1]!.push(makeHit(si.allDocs[x.doc]!, roundScore(x.score)));
                nearEligible++;
            }
            let partialEligible = 0;
            for (const x of r.partial) {
                if (x.doc >= docCount || eligibleMask[x.doc] !== 1) continue;
                tierHits[2]!.push(makeHit(si.allDocs[x.doc]!, roundScore(x.score)));
                partialEligible++;
            }
            const convCount = passedEligible > 0 ? passedEligible : nearEligible > 0 ? nearEligible : partialEligible;
            perConversation.push({ conversationId: cid, state: "ok", matched: convCount });
        }
    }

    let matchedHits: Hit[] = directHits;
    if (req.query) {
        const used = tierHits.findIndex((xs) => xs.length > 0);
        matchedHits = used >= 0 ? tierHits[used]! : [];
        // sync perConversation.matched with the globally chosen tier
        const countsByCid = new Map<string, number>();
        for (const h of matchedHits) countsByCid.set(h.sess.conversationId, (countsByCid.get(h.sess.conversationId) ?? 0) + 1);
        for (const pc of perConversation) if (pc.state === "ok") pc.matched = countsByCid.get(pc.conversationId) ?? 0;
    }

    const dir = req.order === "desc" ? -1 : 1;
    matchedHits.sort((a, b) => dir * (a.sortKey - b.sortKey) || a.ci - b.ci || dir * (a.doc.ref - b.doc.ref));

    const daysSet = new Set<string>();
    const speakersSet = new Set<string>();
    const convSet = new Set<string>();
    let unfoldedMessages = 0;
    for (const h of matchedHits) {
        if (h.day !== null) daysSet.add(h.day);
        speakersSet.add(h.speaker);
        convSet.add(h.sess.conversationId);
        if (h.unfolded) unfoldedMessages++;
    }
    const sortedDays = [...daysSet].sort();
    let maxDayGap: number | null = null;
    for (let i = 1; i < sortedDays.length; i++) {
        const a = Date.parse(`${sortedDays[i - 1]!}T00:00:00.000Z`);
        const b = Date.parse(`${sortedDays[i]!}T00:00:00.000Z`);
        const gap = Math.round((b - a) / 86_400_000);
        if (maxDayGap === null || gap > maxDayGap) maxDayGap = gap;
    }

    const summary: AggregateResponse["summary"] = {
        totalMessages: matchedHits.length,
        distinctDays: sortedDays.length,
        distinctSpeakers: speakersSet.size,
        distinctConversations: convSet.size,
        firstDay: sortedDays[0] ?? null,
        lastDay: sortedDays[sortedDays.length - 1] ?? null,
        maxDayGap,
        unfoldedMessages,
    };

    const indexVersion = `v1:${createHash("sha256").update(JSON.stringify(versionParts)).digest("hex").slice(0, 16)}`;
    let buckets: AggregateBucket[] = [];
    let timeline: AggregateTimelineItem[] = [];
    let truncated = false;

    if (req.mode === "timeline") {
        truncated = matchedHits.length > req.limit;
        timeline = matchedHits.slice(0, req.limit).map((h) => {
            const rawText = redactSecretsInText(h.doc.lines.map(lineText).join(" / "));
            const snippet = rawText.length > 200 ? `${rawText.slice(0, 200)}…` : rawText;
            return {
                conversationId: h.sess.conversationId,
                sessionId: h.sess.sessionId,
                ref: refLabel(h.sess, h.doc.ref),
                blockId: h.blockId,
                day: h.day,
                occurredAt: h.info?.occurredAt ?? null,
                seenAt: h.info?.seenAt ?? null,
                role: h.doc.role,
                speaker: h.speaker,
                lane: h.doc.laneLabel || h.doc.lane,
                unfolded: h.unfolded,
                score: h.score,
                snippet,
            };
        });
    } else if (req.mode === "by_day" || req.mode === "by_lane" || req.mode === "by_speaker") {
        const bMap = new Map<string, AggregateBucket>();
        for (const h of matchedHits) {
            const key = req.mode === "by_day"
                ? (h.day ?? "undated")
                : req.mode === "by_lane"
                    ? (h.doc.laneLabel || h.doc.lane || "main")
                    : h.speaker;
            let b = bMap.get(key);
            if (!b) {
                b = { key, count: 0, firstDay: h.day, lastDay: h.day, sampleRefs: [] };
                bMap.set(key, b);
            }
            b.count++;
            if (h.day !== null) {
                if (b.firstDay === null || h.day < b.firstDay) b.firstDay = h.day;
                if (b.lastDay === null || h.day > b.lastDay) b.lastDay = h.day;
            }
            if (b.sampleRefs.length < 3) {
                b.sampleRefs.push({ conversationId: h.sess.conversationId, ref: refLabel(h.sess, h.doc.ref) });
            }
        }
        const allBuckets = [...bMap.values()];
        if (req.mode === "by_day") {
            allBuckets.sort((a, b) => (req.order === "desc" ? b.key.localeCompare(a.key) : a.key.localeCompare(b.key)));
        } else {
            allBuckets.sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
        }
        truncated = allBuckets.length > req.limit;
        buckets = allBuckets.slice(0, req.limit);
    }

    const isTooBroad = Boolean(req.query) && matchedHits.length === 0 && sawTooBroad;
    return {
        v: HISTORY_API_VERSION,
        mode: req.mode,
        indexState: degraded ? "degraded" : "ready",
        indexVersion,
        summary,
        buckets,
        timeline,
        perConversation,
        truncated,
        ...(isTooBroad ? { tooBroad: true as const, notice: tooBroadNotice(req.query) } : {}),
    };
}
