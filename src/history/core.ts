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
import { compileSettings, cutWindows, scrubText, type CorpusMessage, type Window } from "../search-cjk/corpus.js";
import { GramIndex } from "../search-cjk/gram-index.js";
import { corpusKeyOf, type SearchV2Settings } from "../search-cjk/settings.js";
import { foldSameLength, isCjkCode } from "../search-cjk/tokenize.js";
import { rankWindows } from "../search-v2.js";

export const HISTORY_API_VERSION = 1;

const MAX_CONVERSATIONS = 8;
const DEFAULT_LIMIT = 5;
const MAX_LIMIT = 20;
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
const CACHE_MAX_ENTRIES = 4;
const CACHE_MAX_CHARS = 12_000_000;
const CACHE_TTL_MS = 10 * 60 * 1000;
/** Building yields to the event loop this often. */
const SLICE_MS = 20;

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
type HistoryDoc = CorpusMessage & { role: string };

interface HistoryRefInfo {
    /** Raw roles of the live rows stored at this ref (user / assistant / tool). */
    roles: readonly string[];
    seenAt: number | null;
    occurredAt: HistoryOcc | null;
}

export interface HistoryCorpusData {
    docs: HistoryDoc[];
    /** Every ref with at least one live stored row. */
    refs: Map<number, HistoryRefInfo>;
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
    /** Live rows with a ref in [lo, hi], ascending by ref. */
    readRange(lo: number, hi: number): HistoryRangeRow[];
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
    roles: HistoryRole[] | null;
}

interface ExpandRequest {
    conversationId: string;
    blockId: string | null;
    ref: { start: number; end: number } | null;
    maxChars: number;
    /** maxChars was above the cap and served as the cap. */
    capped: boolean;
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
    let roles: HistoryRole[] | null = null;
    if (body.roles !== undefined) {
        const r = body.roles;
        if (!Array.isArray(r) || r.length === 0 || !r.every((x) => x === "user" || x === "assistant")) return bad("roles must be a non-empty array of \"user\" / \"assistant\".");
        roles = [...new Set(r as HistoryRole[])].sort();
    }
    return { ok: true, value: { query, conversationIds, limit, offset, since, until, includeUndated: inc === true, roles } };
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
    return { ok: true, value: { conversationId: body.conversationId as string, blockId, ref, maxChars, capped } };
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

interface SessionIndex {
    chars: number;
    builtAt: number;
    degraded: boolean;
    facts: Map<string, BlockFacts>;
    undated: number;
    /** Searchable docs per block (lowest-tier attribution), ref order. */
    docsByBlock: Map<string, HistoryDoc[]>;
    /** Window index per roles filter ("" = every role). */
    variants: Map<string, Promise<Variant>>;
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
    if (hit && Date.now() - hit.builtAt <= CACHE_TTL_MS) {
        cache.delete(key);
        cache.set(key, hit);
        return hit;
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

async function buildSessionIndex(source: HistorySource, sess: HistorySession): Promise<SessionIndex> {
    const data: HistoryCorpusData = sess.archived ? { docs: [], refs: new Map() } : await sess.load();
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
    const docsByBlock = new Map<string, HistoryDoc[]>();
    let chars = 0;
    for (const d of data.docs) {
        const o = owner.get(d.ref);
        if (!o) continue;
        let a = docsByBlock.get(o.blockId);
        if (!a) docsByBlock.set(o.blockId, (a = []));
        a.push(d);
        for (const l of d.lines) chars += lineText(l).length + 1;
    }
    for (const a of docsByBlock.values()) a.sort((x, y) => x.ref - y.ref || x.seq - y.seq);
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
    return { chars, builtAt: Date.now(), degraded: chars > indexMaxChars, facts, undated, docsByBlock, variants: new Map(), summary };
}

function variantFor(sess: HistorySession, si: SessionIndex, roles: HistoryRole[] | null): Promise<Variant> {
    const key = roles ? roles.join(",") : "";
    let v = si.variants.get(key);
    if (!v) {
        v = buildVariant(sess, si, roles);
        si.variants.set(key, v);
        // a failed build must not stick
        v.catch(() => si.variants.delete(key));
    }
    return v;
}

async function buildVariant(sess: HistorySession, si: SessionIndex, roles: HistoryRole[] | null): Promise<Variant> {
    const keep = (d: HistoryDoc): boolean => roles === null || (roles as string[]).includes(d.role);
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
}

interface Candidate {
    ci: number;
    sess: HistorySession;
    f: BlockFacts;
    score: number | null;
    key: number;
}

function clipSummary(text: string): string {
    const t = redactSecretsInText(text);
    if (t.length <= SUMMARY_MAX_CHARS) return t;
    let end = SUMMARY_MAX_CHARS;
    const c = t.charCodeAt(end - 1);
    if (c >= 0xd800 && c <= 0xdbff) end--;
    return `${t.slice(0, end)}…`;
}

const roundScore = (x: number): number => Math.round(x * 1e6) / 1e6;

/** Search the requested conversations. Throws HistoryStoreError. */
export async function searchHistory(source: HistorySource, req: SearchRequest): Promise<SearchResponse> {
    const perConversation: SearchResponse["perConversation"] = [];
    const versionParts: unknown[] = [];
    const candidates: Candidate[] = [];
    let degraded = false;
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
        versionParts.push([cid, sess.sessionId, sess.signature, sess.archived]);
        if (sess.blocks.length === 0) {
            perConversation.push({ conversationId: cid, state: "no_blocks", blocks: 0, undated: 0 });
            continue;
        }
        const si = await sessionIndex(source, sess);
        perConversation.push({ conversationId: cid, state: "ok", blocks: sess.blocks.length, undated: si.undated });
        const passTime = (f: BlockFacts): boolean => {
            if (!windowed) return true;
            const o = f.occurredAt;
            if (!o) return req.includeUndated;
            return (req.since === null || o.hi >= req.since) && (req.until === null || o.lo <= req.until);
        };
        if (!req.query) {
            for (const f of si.facts.values()) {
                if (!passTime(f)) continue;
                if (req.roles && !f.roles.some((r) => (req.roles as string[]).includes(r))) continue;
                candidates.push({ ci, sess, f, score: null, key: f.occurredAt ? f.occurredAt.hi : f.seenAt.end });
            }
            continue;
        }
        if (si.degraded) degraded = true;
        const s = sess.settings;
        const best: Array<Map<string, number>> = [new Map(), new Map(), new Map()];
        const bump = (tier: number, bid: string, score: number): void => {
            if (score > (best[tier]!.get(bid) ?? 0)) best[tier]!.set(bid, score);
        };
        const v = await variantFor(sess, si, req.roles);
        if (v.mode === "bm25") {
            const r = rankWindows(req.query, s, v.index, v.windows, true);
            [r.passed, r.near, r.partial].forEach((xs, tier) => { for (const x of xs) bump(tier, v.windows[x.doc]!.blockId, x.score); });
            if (!req.roles && si.summary.blockIds.length > 0) {
                const rs = rankWindows(req.query, s, si.summary.index, si.summary.lowers.map((lower) => ({ lower, weight: 1 })), false);
                [rs.passed, rs.near, rs.partial].forEach((xs, tier) => { for (const x of xs) bump(tier, si.summary.blockIds[x.doc]!, x.score); });
            }
        } else {
            const terms = substringTerms(req.query, s);
            for (const [bid, text] of v.texts) bump(0, bid, substringScore(terms, text));
            if (!req.roles) for (let i = 0; i < si.summary.blockIds.length; i++) bump(0, si.summary.blockIds[i]!, substringScore(terms, si.summary.lowers[i]!));
        }
        best.forEach((m, tier) => {
            for (const [bid, score] of m) {
                const f = si.facts.get(bid);
                if (!f || !passTime(f)) continue;
                tiers[tier]!.push({ ci, sess, f, score, key: score });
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
    return {
        v: HISTORY_API_VERSION,
        indexState: degraded ? "degraded" : "ready",
        indexVersion,
        results: page.map((c) => ({
            conversationId: c.sess.conversationId,
            sessionId: c.sess.sessionId,
            blockId: c.f.block.blockId,
            ref: { start: refLabel(c.sess, c.f.block.start), end: refLabel(c.sess, c.f.block.end) },
            occurredAt: c.f.occurredAt,
            seenAt: c.f.seenAt,
            roles: c.f.roles,
            summary: clipSummary(c.f.block.summary),
            score: c.score === null ? null : roundScore(c.score),
            expandable: c.f.expandable,
        })),
        perConversation,
        hasMore: nextOffset !== null,
        nextOffset,
        truncated: more && nextOffset === null,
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
    const label = (n: number): string => refLabel(sess, n);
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
        hi = lo + EXPAND_MAX_REFS - 1;
        out.truncated = true;
    }
    const rows = sess.readRange(lo, hi);
    const present = new Set<number>();
    for (const r of rows) present.add(r.ref);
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
