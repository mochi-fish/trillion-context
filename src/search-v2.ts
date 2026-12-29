/**
 * fork search v2 (11-20) — the `cjk` search_context engine and the `around`
 * continuation (research1119/plan-1119/search.md §4, S1–S4 + S6).
 *
 * Two corpora, one query: (1) the original words of folded messages (the
 * search corpus, src/search-cjk/corpus.ts) and (2) the block summaries the
 * model wrote. Both are scored with CJK unigram+bigram BM25; a window must
 * pass an evidence gate to be listed at all, so "nothing found" stays a real
 * answer. The result is deterministic Chinese text: excerpts share a fixed
 * char budget (per-model, `budget` / `budgetByModel`), each excerpt is a
 * small slice around the matched words with who said it.
 *
 * Gating: engine = cjk is read from the per-request stamp
 * (session.metadata.searchV2, written by handle.ts only while the merged
 * config says engine = "cjk"); `around` follows the BASE config's
 * compress.search.around (same rule as the manifest, #1712), independent of
 * the engine. Anything this module cannot serve (no unified store, a foreign
 * session id, an internal error) returns null and the caller runs the old
 * substring path unchanged.
 */

import type { SearchRow } from "./storage/store.js";
import type { CompressionState, CoreMessage } from "acp-kernel";
import { imSendEvidence, reviewedDraft } from "./fish/im-sources.js";
import type { Session } from "./session.js";
import { getStore } from "./persist.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";
import { applyFollow, classifyRow, compileSettings, coveredRefsIn, cutWindows, ensureCorpus, scrubText, type Corpus, type CorpusMessage, type FollowLane, type RowSource, type Window } from "./search-cjk/corpus.js";
import { wordForms } from "./search-cjk/en-forms.js";
import { allocateExcerptBudget, bestSpan, findHits, indexOfSurface, markAt, markFirst, naturalSpan, safeSlice, type SpanHit } from "./search-cjk/excerpt.js";
import { GramIndex, type QueryGroup } from "./search-cjk/gram-index.js";
import { resolveSearchV2Settings, SEARCH_V2_MAX_HITS, type SearchV2Raw, type SearchV2Settings } from "./search-cjk/settings.js";
import { bigramSet, foldSameLength, isCjkCode, jaccard, queryUnits, type GramKey } from "./search-cjk/tokenize.js";
import { fishDateNotesTz, fishDateNotesWanted, markFirstOutside, openSearchDateNoter, readyFishDateNotes, summaryAnchor, type SearchDateNoter } from "./fish/date-notes.js";
import { formatDayMinute, formatOccWhenHeader, openOccLookup, type OccExtReader } from "./fish/occurrence.js";
import { fishOccExt } from "./fish/store-readers.js";
import { effectiveFishRuntime } from "./fish/runtime-state.js";
import { isRowAllowedForAudience, loadReadersLedger, resolveCurrentTurnAudience, resolveRowReaders, type ReadersLedgerIndex, type TurnAudience } from "./fish/audience-filter.js";
import { blockTouchesTombstone, isTombstoneHit, loadTombstones, type TombstoneSet } from "./fish/tombstones.js";

export const SEARCH_V2_META_KEY = "searchV2";

/** Stamp the per-request engine decision (latest wins). Writes only while
 *  engine = cjk; otherwise removes a stale stamp, and leaves metadata
 *  untouched when there is none (default config ⇒ no new key, E0-wire). */
export function storeEffectiveSearchV2(session: Session, settings: SearchV2Settings | undefined): void {
    if (settings) session.metadata[SEARCH_V2_META_KEY] = settings;
    else if (Object.prototype.hasOwnProperty.call(session.metadata, SEARCH_V2_META_KEY)) delete session.metadata[SEARCH_V2_META_KEY];
}

export function effectiveSearchV2(session: Session | undefined): SearchV2Settings | undefined {
    const v = session?.metadata[SEARCH_V2_META_KEY] as SearchV2Settings | undefined;
    return v && typeof v === "object" && v.engine === "cjk" ? v : undefined;
}

/** Plugin-lane context: the BASE config's search block (around gate). */
export interface SearchLane {
    around: boolean;
    raw?: SearchV2Raw;
}

const STOP_CHARS = new Set(Array.from("的了是在也就都和吗呢吧啊"));
/** Sentence-final particles cut from the end of a 3+ char run (成都吗 →
 *  成都). Not 吧: 酒吧 / 贴吧 end in it. */
const SENTENCE_FINAL = new Set(Array.from("吗呢啊呀嘛啦"));
/** Particles that join two words inside a short query (坏了的梨, 狗的药):
 *  a one-char word on either side also stands on its own. Not 都 / 在:
 *  成都市 / 存在感 are one word. */
const JOINERS = new Set(Array.from("的了和"));
/** A CJK run this long reads as a sentence: question / pointer words weigh
 *  nothing there. In a 2–4 char word they are part of the word (小时候, 哪吒). */
const SENTENCE_RUN = 5;
/** Question and pointer words of a whole-sentence query: they ask for the
 *  answer and never occur in it (「…叫什么」「…是哪天」「上次…那家」).
 *  Zero-weight inside a sentence-length run; a token made only of them (and
 *  hubs / stop chars) is dropped. Never cut out of a word. */
const QUESTION_WORDS = [
    "为什么", "叫什么", "是什么", "什么时候", "怎么样", "有没有", "是不是", "多少钱", "哪一天",
    "什么", "哪个", "哪些", "哪里", "哪儿", "哪天", "哪家", "哪首", "几点", "几个", "多少", "多大", "多久", "怎么", "是谁", "来着", "还记得", "记得",
    "上次", "之前", "那个", "那家", "那次", "这个", "时候", "一下", "过来",
    "啥", "谁", "哪",
].sort((a, b) => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0));
/** Question words that are never part of a word: cut out of the query
 *  wherever they stand (他几点睡 → 他 / 睡), like a space. The rest of
 *  QUESTION_WORDS (时候, 上次, 那个, 哪 …) do form words (小时候, 哪吒)
 *  and only weigh nothing inside a sentence. */
const CUT_QUESTION_WORDS = QUESTION_WORDS.filter((w) => !["记得", "上次", "之前", "那个", "那家", "那次", "这个", "时候", "一下", "过来", "多大", "啥", "谁", "哪"].includes(w));
/** A query of this many keywords (space-separated) is a keyword list: a
 *  window that holds half of them whole passes even when they are the
 *  lighter half (「wordbuddy token 中转 充值」). */
const KEYWORD_LIST_MIN = 3;
/** Function and question words of an English sentence: they weigh nothing
 *  there, like QUESTION_WORDS. */
const EN_STOP_WORDS = new Set((
    "a an the and or but if then of to in on at by for with from about as into is are was were be been being am "
    + "do does did doing have has had having i you he she it we they me him her us them my your his its our their mine yours "
    + "this that these those there here what which who whom whose when where why how can could will would shall should may might must "
    + "not no so than too very just also up out over again any some such only own same ll re ve "
    + "don didn doesn isn wasn weren aren hasn haven hadn won wouldn couldn shouldn"
).split(" "));
/** This many English words that open like a question, or end in ?, are read as
 *  one. A shorter query (the who) and a title (the last of us) are taken word
 *  for word. */
const EN_SENTENCE_WORDS = 4;
const ASKING_EN_RE = /\?|^\W*(?:what|when|where|who|whom|whose|which|why|how|did|do|does|is|are|was|were|has|have|had|can|could|will|would|should|tell|remember)\b/;
/** The query asks something: an answer seldom repeats most of the question,
 *  so windows under the evidence gate may be shown, marked as such. A long
 *  keyword without any of these must still match whole. 哪吒 / 谁是卧底 /
 *  前几天 ask nothing. */
const ASKING_RE = /[?？]|什么|怎么|哪(?!吒)|谁(?!是卧底)|吗(?!啡)|呢(?=$|[\s,，。!！~～])|(?<![前这那好过十])几[点个次时岁天年月号]|多少|多久|多大|为何|如何|是否|有没有|是不是/;
/** 「现在住哪」 asks which saying counts, not for a line that says 现在. In
 *  「最近的地铁站」「最新款」 the word is part of what is looked for. */
const NOW_RE = /(?:现在|目前|如今|眼下|这阵子|最新(?![款版]))的?|最近(?:一次)?(?![的几])/g;
const EN_NOW_WORDS = new Set(["now", "currently", "current", "latest", "nowadays"]);
/** Windows that hold this share of what the fullest one holds say the same
 *  thing: of those the latest one comes first. */
const LATEST_BAND = 0.75;
/** A question's part match holds at least this share of its evidence mass. */
const PART_SHARE = 0.15;
const PROMISE_RE = /答应|说好|约好|保证|欠|一定会|发誓/;
const PROMISE_WORDS = ["答应", "说好", "约好", "保证", "一定会", "发誓", "欠"];
const STRONG_IDF = 2.0;
/** …or a unit in at most this share of the windows (never fewer than two):
 *  a small corpus (a new session, a helper's) has no unit with idf ≥ 2. */
const STRONG_DF_SHARE = 0.135;
const GATE_THETA = 0.5;
/** A Chinese question is cut into pairs, half of which straddle two words;
 *  a little over half of them still says little. */
const GATE_THETA_ASKED = 0.6;
const PHRASE_BONUS = 1.3;
const MAX_PER_BLOCK = 2;
const DUP_JACCARD = 0.6;
const SUMMARY_MAX_BLOCKS = 3;
const SUMMARY_SNIPPET = 120;
const SUMMARY_MAX_CHARS = 400;
// A call and its result can be 48 refs apart during a long turn.
// Keep the visible neighbour count and character budget unchanged.
const AROUND_SPAN = 64;
const AROUND_EACH = 10;
const AROUND_MAX_CHARS = 1500;
const EXCERPT_MAX = 400;
/** Maximum length of a short matched line or a following reply. */
const REPLY_MAX = 240;

interface Group extends QueryGroup {
    idf: number;
    df: number;
    /** Query positions covered (query char offsets; aliases get their own). */
    pos: number[];
    /** Covers at least one evidence position (not only hubs / stop chars /
     *  question words). Only such a unit makes a window "strong". */
    content: boolean;
}

interface Prepared {
    groups: Group[];
    /** Every token was a hub / stop char / question word (太宽). */
    tooBroad: boolean;
    /** Nothing searchable at all (only symbols / emoji). */
    noUnits: boolean;
    /** Words that occur nowhere. */
    missing: string[];
    /** The folded query with aliases and dropped tokens blanked out (same
     *  length as the typed query; positions index into it). */
    q: string;
    /** 1 = zero-weight position (hub, stop char, question word in a sentence). */
    zero: Uint8Array;
    phrase: string;
    /** Evidence mass per position: the LOWEST idf among the kept units
     *  covering it; a position only absent units cover weighs what its own
     *  character tells (a latin word / number that occurs nowhere weighs
     *  one maximally rare position in all). Zero-weight positions: none. */
    posWeight: Map<number, number>;
    totalMass: number;
    /** Short words (2–4 char runs): a window must cover every content char
     *  of one it touches, or it is only a near match (王小明 vs 王小红). */
    runs: Array<{ required: number[] }>;
    /** Keyword-list queries (KEYWORD_LIST_MIN+ typed tokens that weigh
     *  something): each token's weighted positions; empty otherwise. */
    segs: number[][];
    /** The share of totalMass a window must cover. */
    gate: number;
    /** A question (ASKING_RE, or an English sentence). */
    asks: boolean;
    /** …about how things are now. */
    latest: boolean;
}

function hasContent(s: string): boolean {
    for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (isCjkCode(c) || (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) return true;
    }
    return false;
}

function replaceAllLiteral(hay: string, needle: string, by: string): string {
    if (!needle) return hay;
    return hay.split(needle).join(by);
}

const isAsciiAlnum = (c: number): boolean => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);

/** Offsets of `term` in `hay`; a term that starts / ends with a latin letter
 *  or digit matches only at a word edge there (mc is not inside mcdonald). */
function findTerm(hay: string, term: string): number[] {
    const out: number[] = [];
    if (!term) return out;
    const edgeL = isAsciiAlnum(term.charCodeAt(0));
    const edgeR = isAsciiAlnum(term.charCodeAt(term.length - 1));
    for (let at = hay.indexOf(term); at !== -1; at = hay.indexOf(term, at + 1)) {
        if (edgeL && at > 0 && isAsciiAlnum(hay.charCodeAt(at - 1))) continue;
        if (edgeR && at + term.length < hay.length && isAsciiAlnum(hay.charCodeAt(at + term.length))) continue;
        out.push(at);
    }
    return out;
}

function cjkRuns(q: string): Array<{ lo: number; hi: number }> {
    const out: Array<{ lo: number; hi: number }> = [];
    let i = 0;
    while (i < q.length) {
        if (!isCjkCode(q.charCodeAt(i))) { i++; continue; }
        let j = i;
        while (j < q.length && isCjkCode(q.charCodeAt(j))) j++;
        out.push({ lo: i, hi: j });
        i = j;
    }
    return out;
}

const byLengthDesc = (a: string, b: string): number => b.length - a.length || (a < b ? -1 : a > b ? 1 : 0);

/** Strong evidence: a rare unit by idf, or by share of the non-empty windows. */
function isStrong(index: GramIndex, df: number): boolean {
    return df > 0 && (index.idf(df) >= STRONG_IDF || df <= Math.max(2, Math.floor(STRONG_DF_SHARE * index.nonEmptySize)));
}

/** A latin word / number unit (its mass is spread over its letters). */
const isWordUnit = (g: Group): boolean => g.alts.every((a) => a.length === 1 && typeof a[0] === "string") && g.pos.length > 0 && g.pos.every((x) => x >= 0);

function emptyPrepared(q: string, tooBroad: boolean, noUnits: boolean): Prepared {
    return { groups: [], tooBroad, noUnits, missing: [], q, zero: new Uint8Array(q.length), phrase: "", posWeight: new Map(), totalMass: 0, runs: [], segs: [], gate: GATE_THETA, asks: false, latest: false };
}

/**
 * Cut the query into groups against `index` (df / idf from that index).
 * Hubs (the owner's name / 你 / 我 …), stop chars and question words are never cut out of
 * the text of the query: a token made only of them is dropped, inside a word
 * they stay part of it (熊兔, 成都, 你好, 小时候 keep their bigrams) and only
 * weigh nothing as evidence.
 */
function prepareQuery(query: string, s: SearchV2Settings, index: GramIndex): Prepared {
    const folded = foldSameLength(query);
    let q = folded;
    const blank = (lo: number, hi: number): void => {
        if (hi > lo) q = q.slice(0, lo) + " ".repeat(hi - lo) + q.slice(hi);
    };
    const groups: Group[] = [];
    // 1. aliases (whole terms, longest first; latin ones only at word edges)
    const aliasTerms: Array<{ term: string; group: string[] }> = [];
    for (const g of s.aliases) for (const t of g) aliasTerms.push({ term: foldSameLength(t), group: g.map((x) => foldSameLength(x)) });
    aliasTerms.sort((a, b) => byLengthDesc(a.term, b.term));
    const usedAlias = new Set<string>();
    const aliasAt = new Map<number, number>();
    for (const { term, group } of aliasTerms) {
        const at = findTerm(q, term);
        if (at.length === 0) continue;
        for (const i of at) blank(i, i + term.length);
        const key = group.join("\u0000");
        if (usedAlias.has(key)) continue;
        usedAlias.add(key);
        const alts: GramKey[][] = group.map((t) => queryUnits(t).map((u) => u.key)).filter((a) => a.length > 0);
        if (alts.length === 0) continue;
        const neg = -1 - groups.length;
        aliasAt.set(neg, at[0]!);
        groups.push({ alts, surfaces: [...group], phrases: [...group], label: term, idf: 0, df: 0, pos: [neg], content: true });
    }
    // 2. a whole token made only of hubs / question words / stop chars says nothing
    const hubs = [...s.hubs].map((h) => foldSameLength(h)).filter(Boolean).sort(byLengthDesc);
    const weak = [...hubs, ...QUESTION_WORDS].sort(byLengthDesc);
    const saysSomething = (text: string): boolean => {
        let rest = text;
        for (const w of weak) rest = replaceAllLiteral(rest, w, " ");
        let left = "";
        for (const ch of rest) left += STOP_CHARS.has(ch) ? " " : ch;
        return hasContent(left);
    };
    for (const m of [...q.matchAll(/\S+/g)]) if (!saysSomething(m[0])) blank(m.index!, m.index! + m[0].length);
    for (const w of CUT_QUESTION_WORDS) for (const at of findTerm(q, w)) blank(at, at + w.length);
    const words = [...q.matchAll(/[a-z]+/g)];
    const hollow = words.filter((m) => EN_STOP_WORDS.has(m[0]) || m[0].length === 1);
    const asksEn = words.length >= EN_SENTENCE_WORDS && hollow.length > 0 && hollow.length < words.length && ASKING_EN_RE.test(folded);
    const asks = asksEn || ASKING_RE.test(folded);
    if (asksEn) for (const m of hollow) blank(m.index!, m.index! + m[0].length);
    // 2b. when 「最近」 is all there is to look for (最近怎么样), it stays
    let latest = false;
    if (asks) {
        const whole = q;
        for (const m of [...q.matchAll(NOW_RE), ...words.filter((x) => EN_NOW_WORDS.has(x[0]))]) {
            latest = true;
            blank(m.index!, m.index! + m[0].length);
        }
        if (latest && groups.length === 0 && !saysSomething(q)) q = whole;
    }
    if (!hasContent(q) && groups.length === 0) return emptyPrepared(q, hasContent(folded), !hasContent(folded));
    // 3. a sentence-final particle at the end of a 3+ char run (成都吗 → 成都)
    for (const r of cjkRuns(q)) {
        let hi = r.hi;
        while (hi - r.lo >= 3 && SENTENCE_FINAL.has(q[hi - 1]!)) {
            blank(hi - 1, hi);
            hi--;
        }
    }
    // 4. zero-weight positions: hubs and stop chars everywhere, question
    //    words inside sentence-length runs
    const zero = new Uint8Array(q.length);
    const runs = cjkRuns(q);
    const runOf = new Int32Array(q.length).fill(-1);
    runs.forEach((r, i) => { for (let x = r.lo; x < r.hi; x++) runOf[x] = i; });
    const inSentence = (x: number): boolean => x >= 0 && runOf[x]! >= 0 && runs[runOf[x]!]!.hi - runs[runOf[x]!]!.lo >= SENTENCE_RUN;
    for (const h of hubs) for (const at of findTerm(q, h)) zero.fill(1, at, at + h.length);
    for (let x = 0; x < q.length; x++) if (STOP_CHARS.has(q[x]!)) zero[x] = 1;
    for (const r of runs) {
        if (r.hi - r.lo < SENTENCE_RUN) continue;
        const run = q.slice(r.lo, r.hi);
        for (const w of QUESTION_WORDS) for (const at of findTerm(run, w)) zero.fill(1, r.lo + at, r.lo + at + w.length);
    }
    // 5. units; one covering only zero-weight chars is dropped in a sentence
    //    (兔上 / 什么) and kept for ranking only inside a short word (兔兔 of 兔兔虫)
    const addUnit = (key: GramKey, surfaces: string[], label: string, pos: number[], content: boolean): void => {
        const same = groups.find((g) => g.alts.length === 1 && g.alts[0]!.length === 1 && g.alts[0]![0] === key);
        if (same) {
            for (const x of pos) if (!same.pos.includes(x)) same.pos.push(x);
            for (const sf of surfaces) if (!same.surfaces.includes(sf)) same.surfaces.push(sf);
            same.content ||= content;
            return;
        }
        groups.push({ alts: [[key]], surfaces: [...surfaces], label, idf: 0, df: 0, pos: [...pos], content });
    };
    // a question finds an English word in any of its forms; keywords are taken
    // as typed
    const formsOf = (u: ReturnType<typeof queryUnits>[number]): string[] | null => {
        const forms = asks && typeof u.key === "string" && u.key.startsWith("w:") ? wordForms(u.key.slice(2)) : [];
        return forms.length > 1 ? forms : null;
    };
    for (const u0 of queryUnits(q)) {
        const known = formsOf(u0)?.some((f) => index.df(`w:${f}`) > 0);
        for (const u of known ? [u0] : splitGluedLatin(u0, index)) {
            const content = u.pos.some((x) => zero[x] === 0);
            if (!content && (typeof u.key !== "number" || inSentence(u.pos[0]!))) continue;
            let lo = Infinity;
            let hi = -1;
            for (const x of u.pos) { if (x < lo) lo = x; if (x > hi) hi = x; }
            const label = u.pos.length > 0 ? q.slice(lo, hi + 1) : (u.surfaces[0] ?? "");
            const forms = formsOf(u);
            const twin = forms && groups.find((g) => isWordUnit(g) && g.alts.some((a) => a[0] === u.key));
            if (twin) for (const x of u.pos) twin.pos.push(x);
            else if (forms) groups.push({ alts: forms.map((f) => [`w:${f}`]), surfaces: forms, label, idf: 0, df: 0, pos: [...u.pos], content });
            else addUnit(u.key, u.surfaces, label, u.pos, content);
        }
    }
    // 6. df / idf
    const kept: Group[] = [];
    const absent: Group[] = [];
    for (const g of groups) {
        g.df = index.groupDf(g);
        if (g.df === 0) {
            absent.push(g);
            continue;
        }
        g.idf = index.idf(g.df);
        kept.push(g);
    }
    // 7. a char's own unigram where its bigrams only cross a word edge: in a
    //    sentence, a content char no present unit covers (那家【店】叫什么);
    //    in a short query a particle splits (坏了的梨, 狗的药), a one-char word
    const coveredKept = new Set<number>();
    for (const g of kept) for (const x of g.pos) coveredKept.add(x);
    const addUnigram = (x: number): void => {
        const code = q.charCodeAt(x);
        const df = index.df(code);
        if (df === 0) return;
        const same = kept.find((g) => g.alts.length === 1 && g.alts[0]!.length === 1 && g.alts[0]![0] === code);
        if (same) {
            if (!same.pos.includes(x)) same.pos.push(x);
            same.content = true;
        } else kept.push({ alts: [[code]], surfaces: [q[x]!], label: q[x]!, idf: index.idf(df), df, pos: [x], content: true });
        coveredKept.add(x);
    };
    for (const r of runs) {
        if (r.hi - r.lo >= SENTENCE_RUN) {
            for (let x = r.lo; x < r.hi; x++) if (!zero[x] && !coveredKept.has(x)) addUnigram(x);
            continue;
        }
        const words: Array<[number, number]> = [];
        for (let x = r.lo; x < r.hi;) {
            if (JOINERS.has(q[x]!)) { x++; continue; }
            let y = x;
            while (y < r.hi && !JOINERS.has(q[y]!)) y++;
            words.push([x, y]);
            x = y;
        }
        if (words.length < 2) continue;
        for (const [a, b] of words) if (b - a === 1 && !zero[a]) addUnigram(a);
    }
    // 8. evidence mass per position. A hub / stop char inside a short word
    //    weighs what the word's unit weighs when that unit matched (成都 is
    //    two positions like 去过, or 「去过 成都」 would let 去过 alone pass);
    //    in a sentence and on its own it weighs nothing.
    const inShortRun = (x: number): boolean => x >= 0 && runOf[x]! >= 0 && runs[runOf[x]!]!.hi - runs[runOf[x]!]!.lo < SENTENCE_RUN;
    const posWeight = new Map<number, number>();
    for (const g of kept) {
        // a latin word / number / alias weighs what a two-char Chinese word
        // weighs (two positions of its idf); one that occurs nowhere weighs
        // a single maximally rare position (below), so it cannot sink the rest
        const per = isWordUnit(g) ? (2 * g.idf) / g.pos.length : g.pos.length === 1 && g.pos[0]! < 0 ? 2 * g.idf : g.idf;
        for (const x of g.pos) {
            if (x >= 0 && zero[x] && !(g.content && inShortRun(x))) continue;
            posWeight.set(x, Math.min(posWeight.get(x) ?? Infinity, per));
        }
    }
    const absentPos = new Set<number>();
    for (const g of absent) {
        // isWordUnit scans the whole position list. Charge an absent word once.
        // In a question it weighs in full: what holds only the common half of
        // 「did she like the yacht」 is no answer.
        const unitWeight = isWordUnit(g) ? ((asks ? 2 : 1) * index.idf(0)) / g.pos.length : index.idf(0);
        for (const x of g.pos) {
            if ((x >= 0 && zero[x]) || posWeight.has(x)) continue;
            absentPos.add(x);
            const code = x >= 0 ? q.charCodeAt(x) : -1;
            const w = x >= 0 && isCjkCode(code) ? index.idf(index.df(code)) : unitWeight;
            posWeight.set(x, w);
        }
    }
    let totalMass = 0;
    for (const w of posWeight.values()) totalMass += w;
    // 9. short words: the content chars a window must cover to be the word itself
    const shortRuns: Prepared["runs"] = [];
    for (const r of runs) {
        const len = r.hi - r.lo;
        if (len < 2 || len >= SENTENCE_RUN) continue;
        const required: number[] = [];
        for (let x = r.lo; x < r.hi; x++) if (!zero[x]) required.push(x);
        if (required.length >= 2) shortRuns.push({ required });
    }
    // 10. what is really absent: a short word none of whose content chars a
    //     present unit covers, or (sentences, latin) a run of absent
    //     positions that weighs like a real word
    const missing: string[] = [];
    const reported = new Set<number>();
    for (const r of runs) {
        const len = r.hi - r.lo;
        if (len < 2 || len >= SENTENCE_RUN) continue;
        let content = false;
        let any = false;
        for (let x = r.lo; x < r.hi; x++) {
            if (zero[x]) continue;
            content = true;
            if (coveredKept.has(x)) { any = true; break; }
        }
        if (content && !any) {
            missing.push(q.slice(r.lo, r.hi));
            for (let x = r.lo; x < r.hi; x++) reported.add(x);
        }
    }
    const absentSorted = [...absentPos].filter((x) => x >= 0 && !reported.has(x)).sort((a, b) => a - b);
    for (let i = 0; i < absentSorted.length;) {
        let j = i;
        while (j + 1 < absentSorted.length && absentSorted[j + 1] === absentSorted[j]! + 1) j++;
        const lo = absentSorted[i]!;
        const hi = absentSorted[j]!;
        let mass = 0;
        for (let x = lo; x <= hi; x++) mass += posWeight.get(x) ?? 0;
        // a whole cut-out segment, or 3+ chars inside a longer one
        const wholeSeg = (lo === 0 || /\s/.test(q[lo - 1]!)) && (hi + 1 >= q.length || /\s/.test(q[hi + 1]!));
        if (mass >= STRONG_IDF && hi > lo && (wholeSeg || hi - lo >= 2)) missing.push(q.slice(lo, hi + 1));
        i = j + 1;
    }
    for (const g of absent) if (g.pos.length === 1 && g.pos[0]! < 0) missing.push(g.label);
    // 10b. keyword lists: the weighted positions of each typed token
    const segs: number[][] = [];
    for (const m of [...folded.matchAll(/\S+/g)]) {
        const lo = m.index!;
        const hi = lo + m[0].length;
        const xs: number[] = [];
        for (let x = lo; x < hi; x++) if (posWeight.has(x)) xs.push(x);
        for (const [neg, at] of aliasAt) if (at >= lo && at < hi && posWeight.has(neg)) xs.push(neg);
        if (xs.length > 0) segs.push(xs);
    }
    // 11. the verbatim phrase bonus: a 3–4 char word as typed, or the longest
    //     stretch of content chars in a sentence (3+)
    let phrase = "";
    for (const r of runs) {
        const len = r.hi - r.lo;
        if (len < SENTENCE_RUN) {
            if (len >= 3 && len > phrase.length) phrase = q.slice(r.lo, r.hi);
            continue;
        }
        for (let x = r.lo; x < r.hi;) {
            if (zero[x]) { x++; continue; }
            let y = x;
            while (y < r.hi && !zero[y]) y++;
            if (y - x >= 3 && y - x > phrase.length) phrase = q.slice(x, y);
            x = y;
        }
    }
    return { groups: kept, tooBroad: false, noUnits: false, missing, q, zero, phrase, posWeight, totalMass, runs: shortRuns, segs: !asksEn && segs.length >= KEYWORD_LIST_MIN ? segs : [], gate: asks && !asksEn ? GATE_THETA_ASKED : GATE_THETA, asks, latest };
}

/** A latin word the index has never seen, typed without the space between
 *  two words it does know (`ab cd` → `abcd` when a whole-sentence query
 *  drops spaces): split it into the fewest known words (each 2+ letters).
 *  Anything else, or no clean split, stays as typed. */
function splitGluedLatin(u: ReturnType<typeof queryUnits>[number], index: GramIndex): Array<ReturnType<typeof queryUnits>[number]> {
    if (typeof u.key !== "string" || !u.key.startsWith("w:")) return [u];
    const word = u.key.slice(2);
    if (word.length < 4 || word.length > 40 || u.pos.length !== word.length || index.df(u.key) > 0) return [u];
    const n = word.length;
    const best: number[] = Array(n + 1).fill(Infinity);
    const from: number[] = Array(n + 1).fill(-1);
    best[0] = 0;
    for (let e = 2; e <= n; e++) {
        for (let b = 0; b + 2 <= e; b++) {
            if (best[b] === Infinity || best[b]! + 1 >= best[e]!) continue;
            if (index.df(`w:${word.slice(b, e)}`) > 0) { best[e] = best[b]! + 1; from[e] = b; }
        }
    }
    if (best[n] === Infinity || best[n]! < 2) return [u];
    const parts: Array<ReturnType<typeof queryUnits>[number]> = [];
    for (let e = n; e > 0; e = from[e]!) {
        const b = from[e]!;
        const w = word.slice(b, e);
        parts.unshift({ key: `w:${w}`, surfaces: [w], single: false, pos: u.pos.slice(b, e) });
    }
    return parts;
}

/** Swap 你↔我 / 你们↔我们 (promise flip, S6). */
export function flipPerson(q: string): string {
    return q.replace(/你们|我们|你|我/g, (m) => (m === "你们" ? "我们" : m === "我们" ? "你们" : m === "你" ? "我" : "你"));
}

interface Scored {
    doc: number;
    score: number;
    tf: number[];
    /** Share of the query's evidence mass it covers. */
    share: number;
    /** Part matches: it holds a rare word, not just one char of one
     *  (「前男友」 is not what a window with 朋友 is about). */
    word?: boolean;
    /** Near matches: the content chars of a short word this window misses. */
    miss?: number[];
}

/** `partial`, when given, also collects windows that hold a strong unit but
 *  fail the evidence-mass gate (score scaled by the share of evidence mass
 *  they cover). */
function scoreWindows(p: Prepared, index: GramIndex, docs: { lower: string; weight: number }[], partial?: Scored[]): { passed: Scored[]; near: Scored[]; edge: number } {
    if (p.groups.length === 0) return { passed: [], near: [], edge: 0 };
    const cand = index.match(p.groups);
    const passed: Scored[] = [];
    const near: Scored[] = [];
    let edge = 0;
    for (const [doc, tf] of cand) {
        const w = docs[doc]!;
        // alias groups: the bigram AND is a bound — verify a whole term
        p.groups.forEach((g, gi) => {
            if (tf[gi]! > 0 && g.phrases && !g.phrases.some((ph) => w.lower.includes(ph))) tf[gi] = 0;
        });
        let strong = false;
        let score = 0;
        const covered = new Set<number>();
        p.groups.forEach((g, gi) => {
            const t = tf[gi]!;
            if (t <= 0) return;
            for (const x of g.pos) covered.add(x);
            if (g.content && isStrong(index, g.df)) strong = true;
            score += g.idf * index.tfWeight(t, doc);
        });
        let matched = 0;
        for (const x of covered) matched += p.posWeight.get(x) ?? 0;
        // only zero-weight chars (a hub's bigram) matched: not even an edge
        if (matched <= 0) continue;
        // English words that are each common can be rare together
        const joint = p.asks && p.groups.reduce((sum, g, gi) => (tf[gi]! > 0 && isWordUnit(g) ? sum + g.idf : sum), 0) >= STRONG_IDF;
        strong ||= joint;
        const share = p.totalMass > 0 ? Math.min(1, matched / p.totalMass) : 0;
        let pass = matched >= p.gate * p.totalMass;
        if (!pass && p.segs.length > 0) {
            let whole = 0;
            for (const sg of p.segs) if (sg.every((x) => covered.has(x))) whole++;
            pass = whole * 2 >= p.segs.length;
        }
        if (!(strong && pass)) {
            edge++;
            if (partial && strong && share > 0) {
                const word = joint || p.groups.some((g, gi) => tf[gi]! > 0 && isStrong(index, g.df) && g.pos.filter((x) => x < 0 || p.zero[x] === 0).length > 1);
                partial.push({ doc, score: score * w.weight * share, tf, share, word });
            }
            continue;
        }
        const miss: number[] = [];
        // a short word it touches: every content char must be in the window
        // (in another order is fine: 看电影 ↔ 电影看完); one that is not
        // there at all makes this a near match (王小明 ↔ 王小红)
        for (const r of p.runs) {
            let touched = false;
            const lack: number[] = [];
            for (const x of r.required) {
                if (covered.has(x)) touched = true;
                else if (!w.lower.includes(p.q[x]!)) lack.push(x);
            }
            if (touched && lack.length > 0) miss.push(...lack);
        }
        if (p.phrase && w.lower.includes(p.phrase)) score *= PHRASE_BONUS;
        if (miss.length > 0) near.push({ doc, score: score * w.weight, tf, share, miss });
        else passed.push({ doc, score: score * w.weight, tf, share });
    }
    const order = (a: Scored, b: Scored): number => b.score - a.score || a.doc - b.doc;
    passed.sort(order);
    near.sort(order);
    return { passed, near, edge };
}

/** A window as the ranking sees it. */
interface RankDoc {
    lower: string;
    weight: number;
    spans?: Window["spans"];
}

/** The last line of a window that says what is asked as fully as any other
 *  line of it. A window runs on after that line, so its own end says little
 *  about when this was said. */
function lastSaying(p: Prepared, doc: RankDoc): Window["spans"][number] | undefined {
    let best: Window["spans"][number] | undefined;
    let most = 0;
    for (const line of doc.spans ?? []) {
        const text = doc.lower.slice(line.start, line.end);
        const says = p.groups.reduce((sum, g) => (g.content && g.surfaces.some((sf) => indexOfSurface(text, sf) !== -1) ? sum + g.idf : sum), 0);
        if (says === 0 || says < most * LATEST_BAND) continue;
        best = line;
        most = Math.max(most, says);
    }
    return best;
}

/**
 * What a search lists, best first. Windows that pass the gate; else near
 * matches; else, for a question, windows that only hold part of it. Asked how
 * things are now, those that say it as fully as any other are listed latest
 * first (what was talked about before what was read), also the ones just under
 * the gate.
 */
function listed(p: Prepared, r: { passed: Scored[]; near: Scored[]; partial: Scored[] }, docs: RankDoc[]): { pool: Scored[]; tier: "passed" | "near" | "partial" } {
    const part = p.asks ? r.partial.filter((x) => x.word && x.share >= PART_SHARE) : [];
    const tier = r.passed.length > 0 ? "passed" : r.near.length > 0 ? "near" : "partial";
    const all = tier === "near" ? r.near : [...r.passed, ...part];
    if (!p.latest) return { pool: all, tier };
    const enough = all.reduce((m, x) => Math.max(m, x.share), 0) * LATEST_BAND;
    const close = all.filter((x) => x.share >= enough).map((x) => ({ x, weight: docs[x.doc]!.weight, at: lastSaying(p, docs[x.doc]!)?.ref ?? x.doc }));
    close.sort((a, b) => b.weight - a.weight || b.at - a.at || b.x.score - a.x.score);
    return { pool: [...close.map((c) => c.x), ...all.filter((x) => x.share < enough)], tier };
}

/** A window keeps the higher of its two scores (promise flip). */
function mergeBest(a: Scored[], b: Scored[]): Scored[] {
    const best = new Map<number, Scored>();
    for (const x of a) best.set(x.doc, x);
    for (const x of b) {
        const prev = best.get(x.doc);
        if (!prev || x.score > prev.score) best.set(x.doc, { ...x, tf: prev ? prev.tf : x.tf, miss: prev ? prev.miss : x.miss });
    }
    return [...best.values()].sort((m, n) => n.score - m.score || m.doc - n.doc);
}

/** The query chars at `positions`, contiguous ones joined: 「明」「红」. */
function charsAt(p: Prepared, positions: readonly number[]): string[] {
    const xs = [...new Set(positions)].filter((x) => x >= 0 && x < p.q.length).sort((a, b) => a - b);
    const out: string[] = [];
    for (let i = 0; i < xs.length;) {
        let j = i;
        while (j + 1 < xs.length && xs[j + 1] === xs[j]! + 1) j++;
        out.push(p.q.slice(xs[i]!, xs[j]! + 1));
        i = j + 1;
    }
    return out;
}

function parentMap(state: CompressionState): Map<string, string> {
    const m = new Map<string, string>();
    for (const b of state.blocks) for (const c of b.directBlockIds ?? []) if (!m.has(c)) m.set(c, b.blockId);
    return m;
}

function topParent(parents: Map<string, string>, id: string): string | null {
    let cur = parents.get(id);
    if (!cur) return null;
    const seen = new Set<string>([id]);
    for (;;) {
        const up = parents.get(cur);
        if (!up || seen.has(up)) return cur;
        seen.add(cur);
        cur = up;
    }
}

const mref = (n: number): string => `m${String(n).padStart(5, "0")}`;

/** What to wrap in 【】: the longest stretch of the query (2+ chars, at
 *  least one content char) that occurs verbatim in `text` — so 兔兔虫 /
 *  熊兔 are marked whole — else the rarest matched unit's surface. */
function markNeedle(p: Prepared, tf: number[], text: string): string {
    const lower = foldSameLength(text);
    // bigram idf of the query's units: equal-length stretches → the rarer one
    const idfOf = new Map<string, number>();
    for (const g of p.groups) for (const sf of g.surfaces) idfOf.set(sf, Math.max(idfOf.get(sf) ?? 0, g.content ? g.idf : 0));
    const rarity = (sub: string): number => {
        let r = 0;
        for (let i = 0; i + 1 < sub.length; i++) r += idfOf.get(sub.slice(i, i + 2)) ?? 0;
        return r;
    };
    let best = "";
    let bestR = -1;
    for (const r of cjkRuns(p.q)) {
        const run = p.q.slice(r.lo, r.hi);
        for (let len = Math.min(run.length, 12); len >= 2 && len >= best.length; len--) {
            let foundHere = false;
            for (let i = 0; i + len <= run.length; i++) {
                let content = false;
                for (let x = r.lo + i; x < r.lo + i + len; x++) if (!p.zero[x]) { content = true; break; }
                if (!content) continue;
                const sub = run.slice(i, i + len);
                if (!lower.includes(sub)) continue;
                foundHere = true;
                const rr = rarity(sub);
                if (len > best.length || rr > bestR) { best = sub; bestR = rr; }
            }
            if (foundHere) break;
        }
    }
    if (best) return best;
    const order = p.groups.map((g, i) => ({ g, i })).filter((x) => tf[x.i]! > 0 && x.g.content).sort((a, b) => b.g.idf - a.g.idf || a.i - b.i);
    for (const { g } of order) for (const sf of g.surfaces) if (indexOfSurface(lower, sf) !== -1) return sf;
    return "";
}

/** Speaker of the window line that contains `pos`. */
function lineAt(w: Window, pos: number): Window["spans"][number] | undefined {
    for (const sp of w.spans) if (pos >= sp.start && pos < sp.end + 1) return sp;
    return undefined;
}

interface Cut {
    lines: Array<{ ref: number; speaker: string }>;
    text: string;
    refLo: number;
    refHi: number;
    aroundRef: number;
    mark: string;
    /** Ref and speaker of the excerpt's last line. */
    lastRef: number;
    lastSpeaker: string;
    /** fork（日期）：不算注记的长度（预算照旧按原话算，开关开不开选出来的段一样）。 */
    rawLen: number;
    /** fork（日期）：这一段里加了几处注记。 */
    noteHits: number;
}

function cutExcerpt(w: Window, hits: SpanHit[], len: number, natural: { start: number; end: number }, p: Prepared, tf: number[], dates: SearchDateNoter | null, literal: string): Cut {
    let start: number;
    let end: number;
    if (natural.end - natural.start <= len) {
        start = natural.start;
        end = natural.end;
    } else {
        const b = bestSpan(hits, w.text.length, len);
        start = b.start;
        end = b.end;
    }
    // mid-line start: re-attach who said it (inside the "名字：" prefix → snap to the line start)
    let prefix = "";
    const line = lineAt(w, start);
    if (line && start > line.start) {
        const spk = line.speaker ? `${line.speaker}：` : "";
        if (spk && start < line.start + spk.length) start = line.start;
        else prefix = spk ? `${spk}……` : "……";
    }
    const bs = safeBounds(w.text, start, end);
    const body = w.text.slice(bs[0], bs[1]);
    const tail = end < w.text.length && w.text.charCodeAt(end) !== 0x0a ? "……" : "";
    const excerpt = prefix + body + tail;
    const lower = literal ? foldSameLength(excerpt) : "";
    // For the around suggestion, prefer a complete quote over a fragment
    // repeated by a different speaker earlier in the same excerpt.
    const mark = literal && lower.includes(literal) ? literal : markNeedle(p, tf, excerpt);
    const plain = markFirst(excerpt, mark);
    // A lead-in can belong to a different speaker. Locate the highlight in the
    // original line spans, before date annotations or a following reply are added.
    const pos = mark ? markAt(lower, mark) : -1;
    const focus = pos < 0 ? undefined : lineAt(w, bs[0] + Math.max(0, pos - prefix.length));
    // fork（日期，D5）：开着时同一段原话加注记（每行用自己的锚点），【】不标进注记里；关着时一个字节不变
    let noteHits = 0;
    let out = plain;
    if (dates) {
        const noted = dates.slice(w, bs[0], bs[1], dates.maxPerSnippet);
        noteHits = noted.hits;
        if (noteHits > 0) out = markFirstOutside(prefix + noted.text + tail, mark);
    }
    let refLo = Infinity;
    let refHi = -Infinity;
    for (const sp of w.spans) {
        if (sp.end <= start || sp.start >= end) continue;
        refLo = Math.min(refLo, sp.ref);
        refHi = Math.max(refHi, sp.ref);
    }
    if (!Number.isFinite(refLo)) { refLo = w.refFirst; refHi = w.refLast; }
    const last = lineAt(w, Math.max(start, end - 1));
    // Each scrubbed source line spans one row in the excerpt. Include the
    // empty side of a cut exactly on a newline, so later lines stay aligned.
    const lines = w.spans.filter(sp => sp.end >= bs[0] && sp.start <= bs[1]);
    return { text: out, lines, refLo, refHi, aroundRef: focus?.ref ?? refLo, mark, lastRef: last?.ref ?? refHi, lastSpeaker: last?.speaker ?? "", rawLen: plain.length, noteHits };
}

/** safeSlice 实际切的范围（不切开代理对）。 */
function safeBounds(text: string, start: number, end: number): [number, number] {
    let s0 = Math.max(0, start);
    let e0 = Math.min(text.length, end);
    if (s0 > 0 && s0 < text.length) {
        const c = text.charCodeAt(s0);
        if (c >= 0xdc00 && c <= 0xdfff) s0 += 1;
    }
    if (e0 > 0 && e0 < text.length) {
        const c = text.charCodeAt(e0 - 1);
        if (c >= 0xd800 && c <= 0xdbff) e0 -= 1;
    }
    return [s0, Math.max(s0, e0)];
}

/** The first line after `afterRef` in the same lane and block (this window,
 *  else the next one). */
function followingLine(w: Window, afterRef: number, docs: readonly Window[]): { text: string; ref: number; speaker: string; w: Window } | null {
    let src = w;
    let sp = w.spans.find((x) => x.ref > afterRef);
    if (!sp) {
        const nx = docs[w.id + 1];
        if (nx && nx.blockId === w.blockId && nx.lane === w.lane) {
            src = nx;
            sp = nx.spans.find((x) => x.ref > afterRef);
        }
    }
    if (!sp) return null;
    return { text: src.text.slice(sp.start, sp.end), ref: sp.ref, speaker: sp.speaker, w: src };
}

/** A line cut to at most `max` chars, at a sentence end when there is one. */
function clipLine(text: string, max: number): string {
    if (text.length <= max) return text;
    for (let e = max; e >= Math.floor(max / 2); e--) {
        const c = text.charCodeAt(e - 1);
        if (c === 0x3002 || c === 0xff01 || c === 0xff1f || c === 0xff1b || c === 0x2026 || c === 0x21 || c === 0x3f) return safeSlice(text, 0, e);
    }
    return max > 4 ? `${safeSlice(text, 0, max - 2)}……` : "";
}

function laneTitle(w: Window): string {
    if (w.kind === "others") return `${w.laneLabel}（别人的话）`;
    return w.laneLabel;
}

const TAIL_BLOCK_ID = "近期未折";

function collectSearchRefs(
    session: Session,
    rows: RowSource,
    minRef: number,
    maxRef: number,
    pending: Corpus["pending"] | undefined,
) {
    const rawTextByRef = new Map<number, string>();
    const tailByRef = new Map<number, CorpusMessage>();
    const byRaw = session.state.messageRefs?.byRaw ?? {};
    const pm = session.transient?.pluginMessages?.original ?? session.pluginSnapshot ?? [];
    for (const m of pm) {
        const baseId = m.id.includes("#") ? m.id.slice(0, m.id.indexOf("#")) : m.id;
        const ref = byRaw[m.id] ?? byRaw[baseId];
        const rm = ref ? /^m0*(\d+)$/i.exec(ref) : null;
        if (rm && typeof m.text === "string") rawTextByRef.set(Number(rm[1]), m.text);
    }
    if (Number.isFinite(minRef) && Number.isFinite(maxRef) && maxRef >= minRef) {
        const got = rows.byRefRange(session.id, minRef, maxRef);
        if (got) {
            for (const r of got) {
                if (r.refNum === null) continue;
                // A row can retire without a new sequence number. Check the current
                // ledger even when the corpus or the host snapshot still has it.
                const msg = !r.retired && pending?.get(r.refNum);
                if (msg) tailByRef.set(r.refNum, { ...msg, lines: [...msg.lines] });
                if (rawTextByRef.has(r.refNum)) continue;
                try {
                    const p = JSON.parse(r.content) as { text?: unknown };
                    if (typeof p?.text === "string") rawTextByRef.set(r.refNum, p.text);
                } catch {
                    /* ignore */
                }
            }
        }
    }
    return { rawTextByRef, tailByRef };
}

function buildEffectiveCorpusView(
    baseCorpus: Corpus,
    session: Session,
    settings: SearchV2Settings,
    rows: RowSource,
    ts: TombstoneSet | null,
    turnAud: TurnAudience | null,
    ledger: ReadersLedgerIndex | null,
): { corpus: Corpus; filteredAny: boolean } {
    const state = session.state;
    const byRef = state.messageRefs?.byRef ?? {};
    const byRaw = state.messageRefs?.byRaw ?? {};
    const audOpts = { ownerIds: settings.ownerIds, ownerLabels: settings.ownerLabels, headPatterns: settings.headPatterns };

    const needWindowFilter = ts !== null || turnAud !== null;
    const needTail = settings.includeUnfoldedTail === true;
    if (!needWindowFilter && !needTail) return { corpus: baseCorpus, filteredAny: false };

    let minRef = Infinity;
    let maxRef = -Infinity;
    for (const w of baseCorpus.windows) {
        minRef = Math.min(minRef, w.refFirst);
        maxRef = Math.max(maxRef, w.refLast);
    }
    for (const refNum of baseCorpus.pending.keys()) {
        minRef = Math.min(minRef, refNum);
        maxRef = Math.max(maxRef, refNum);
    }
    const { rawTextByRef, tailByRef } = collectSearchRefs(session, rows, minRef, maxRef, needTail ? baseCorpus.pending : undefined);

    const refAllowed = (refNum: number, lane: string, spanText?: string): boolean => {
        const refStr = mref(refNum);
        const rawId = byRef[refStr] ?? null;
        const rawTxt = rawTextByRef.get(refNum) ?? spanText ?? null;
        if (isTombstoneHit(ts, { ref: refStr, refNum, msgId: rawId, text: rawTxt })) return false;
        if (turnAud) {
            const rdrs = resolveRowReaders({ refNum, rawId, lane, rawText: rawTxt }, ledger, audOpts);
            if (!isRowAllowedForAudience(rdrs, turnAud)) return false;
        }
        return true;
    };

    let filteredAny = false;
    const keptWindows: Window[] = [];

    for (const w of baseCorpus.windows) {
        if (!needWindowFilter) {
            keptWindows.push({ ...w, id: keptWindows.length });
            continue;
        }
        const badSpans = w.spans.filter((sp) => !refAllowed(sp.ref, w.lane, w.text.slice(sp.start, sp.end)));
        if (badSpans.length === 0) {
            keptWindows.push({ ...w, id: keptWindows.length });
            continue;
        }
        filteredAny = true;
        const goodLines = w.spans
            .filter((sp) => refAllowed(sp.ref, w.lane, w.text.slice(sp.start, sp.end)))
            .map((sp) => ({
                ref: sp.ref,
                speaker: sp.speaker,
                text: sp.speaker && w.text.slice(sp.start, sp.end).startsWith(`${sp.speaker}：`)
                    ? w.text.slice(sp.start + sp.speaker.length + 1, sp.end)
                    : w.text.slice(sp.start, sp.end),
                ...(sp.noDates ? { noDates: true as const } : {}),
            }));
        if (goodLines.length === 0) continue;
        const pseudoMsg: CorpusMessage = {
            ref: goodLines[0]!.ref,
            seq: goodLines[0]!.ref,
            lane: w.lane,
            laneLabel: w.laneLabel,
            kind: w.kind,
            weight: w.weight,
            lines: goodLines,
            live: true,
        };
        for (const rebuiltWin of cutWindows(w.blockId, [pseudoMsg], () => keptWindows.length)) {
            keptWindows.push(rebuiltWin);
        }
    }

    // Include unfolded tail messages when enabled (FAIL-CLOSED on non-owner turns when readers are unmatched!)
    if (needTail) {
        // Only unflushed messages may come from the host. A stored row,
        // including a retired one, takes precedence just as it does for around.
        const pm = session.transient?.pluginMessages?.original ?? session.pluginSnapshot ?? [];
        if (pm.length > 0) {
            const compiled = compileSettings(settings);
            const labels = new Map(baseCorpus.laneLabelByKey);
            let synSeq = baseCorpus.lastSeq + 1;
            for (const m of pm) {
                const baseId = m.id.includes("#") ? m.id.slice(0, m.id.indexOf("#")) : m.id;
                const refStr = byRaw[m.id] ?? byRaw[baseId];
                const rm = refStr ? /^m0*(\d+)$/i.exec(refStr) : null;
                if (!rm) continue;
                const refNum = Number(rm[1]);
                if (baseCorpus.seenRefs.has(refNum) || tailByRef.has(refNum)) continue;
                if (typeof m.text === "string" && !rawTextByRef.has(refNum)) rawTextByRef.set(refNum, m.text);
                const msg = classifyRow(
                    {
                        seq: synSeq++,
                        refNum,
                        role: m.role,
                        kind: m.contentType,
                        retired: false,
                        content: JSON.stringify({ role: m.role, contentType: m.contentType, text: m.text ?? "", toolName: m.toolName }),
                    },
                    settings,
                    compiled,
                    labels,
                );
                if (msg) tailByRef.set(refNum, msg);
            }
        }

        const tailByLane = new Map<string, CorpusMessage[]>();
        for (const refNum of [...tailByRef.keys()].sort((a, b) => a - b)) {
            const msg = tailByRef.get(refNum)!;
            if (!refAllowed(refNum, msg.lane, msg.lines.map((l) => l.text).join("\n"))) {
                filteredAny = true;
                continue;
            }
            let arr = tailByLane.get(msg.lane);
            if (!arr) {
                arr = [];
                tailByLane.set(msg.lane, arr);
            }
            arr.push(msg);
        }
        for (const lane of [...tailByLane.keys()].sort()) {
            const msgs = tailByLane.get(lane)!;
            for (const tw of cutWindows(TAIL_BLOCK_ID, msgs, () => keptWindows.length)) {
                keptWindows.push(tw);
            }
        }
    }

    const winIndex = new GramIndex();
    for (const w of keptWindows) winIndex.add(w.lower);

    // Filter summary index for tombstones & non-owner audience
    let summary = baseCorpus.summary;
    if (needWindowFilter) {
        const sIndex = new GramIndex();
        const sBlockIds: string[] = [];
        const sTexts: string[] = [];
        const sLowers: string[] = [];
        for (let i = 0; i < baseCorpus.summary.blockIds.length; i++) {
            const bid = baseCorpus.summary.blockIds[i]!;
            const blk = state.blocks.find((b) => b.blockId === bid);
            if (blk && blockTouchesTombstone(ts, blk, state)) {
                filteredAny = true;
                continue;
            }
            if (turnAud && !turnAud.isOwnerTurn && blk) {
                const allAllowed = (blk.effectiveMessageIds ?? []).length > 0 && (blk.effectiveMessageIds ?? []).every((rawId) => {
                    const baseId = rawId.includes("#") ? rawId.slice(0, rawId.indexOf("#")) : rawId;
                    const refStr = byRaw[rawId] ?? byRaw[baseId];
                    const rm = refStr ? /^m0*(\d+)$/i.exec(refStr) : null;
                    return rm ? refAllowed(Number(rm[1]), "", undefined) : false;
                });
                if (!allAllowed) {
                    filteredAny = true;
                    continue;
                }
            }
            const t = baseCorpus.summary.texts[i]!;
            const lw = baseCorpus.summary.lowers[i]!;
            sBlockIds.push(bid);
            sTexts.push(t);
            sLowers.push(lw);
            sIndex.add(lw);
        }
        summary = { sig: baseCorpus.summary.sig, index: sIndex, blockIds: sBlockIds, texts: sTexts, lowers: sLowers };
    }

    return {
        corpus: {
            ...baseCorpus,
            index: winIndex,
            windows: keptWindows,
            summary,
        },
        filteredAny,
    };
}

// The plugin can search its live tail before the debounced store write.
// Include the very same messages in receipt checks and around. An existing
// ledger row (even a retired one) always wins over the in-memory copy.
function exchangeRows(session: Session, rows: RowSource, lo: number, hi: number, tail: boolean): SearchRow[] | null {
    const stored = rows.byRefRange(session.id, lo, hi);
    const current = tail ? session.transient?.pluginMessages?.original : undefined;
    if (!stored || !current?.length) return stored;
    const present = new Set(stored.map(row => row.refNum));
    const refs = session.state.messageRefs;
    const result = [...stored];
    let seq = stored.reduce((max, row) => Math.max(max, row.seq), 0);
    for (const m of current) {
        const ref = refs.byRaw[m.id];
        if (!ref || refs.byRef?.[ref] !== m.id) continue;
        const n = Number(ref.slice(1));
        if (n < lo || n > hi || present.has(n)) continue;
        result.push({ seq: ++seq, refNum: n, role: m.role, kind: m.contentType, retired: false, content: JSON.stringify(m) });
        present.add(n);
    }
    return result;
}

// Inspect the same bounded ledger interval for both keyword hits and around.
// A receipt can have stricter readers than the words in the chat.
function readExchange(
    rows: SearchRow[], state: CompressionState, s: SearchV2Settings, ts: TombstoneSet | null,
    ledger: ReadersLedgerIndex | null, turnAud: TurnAudience | null,
) {
    const refs = state.messageRefs;
    const texts = new Map<number, string>();
    const status = new Map<number, string>();
    const originals = new Map<number, number>();
    const tools: CoreMessage[] = [];
    for (const row of rows) {
        const ref = row.refNum;
        if (ref === null || texts.has(ref)) continue;
        let m: CoreMessage;
        try { m = JSON.parse(row.content) as CoreMessage; } catch { continue; }
        if (typeof m?.text === "string") texts.set(ref, m.text);
        if (m?.role === "assistant" && m.contentType === "tool-call" && m.toolName === "im_send") status.set(ref, "发送未核实");
        if (!row.retired && m?.toolCallId && refs.byRef?.[mref(ref)] === m.id) tools.push(m);
    }
    for (const [ref, row] of imSendEvidence(tools, refs, ts)) {
        const { ack, status: outcome } = row;
        const receipt = refs.byRaw[ack.id]!;
        const refNum = Number(receipt.slice(1));
        if (turnAud && !isRowAllowedForAudience(resolveRowReaders({ refNum, rawId: ack.id, rawText: ack.text }, ledger, s), turnAud)) continue;
        const call = Number(ref.slice(1));
        status.set(call, outcome === "sent" ? `已发，回执 ${receipt}` : `当时待放行，后续未核实，回执 ${receipt}`);
        originals.set(refNum, call);
        if (row.status !== "queued" || !turnAud?.isOwnerTurn || turnAud.chatKey !== row.chat ||
            !s.ownerIds.some(id => row.chat === `qq:private:${id}`)) continue;
        const decision = reviewedDraft(tools, row, refs, ts);
        if (!decision) continue;
        const pair = [decision.review, decision.ack];
        if (!pair.every(m => isRowAllowedForAudience(resolveRowReaders({
            rawId: m.id, rawText: m.text, refNum: Number(refs.byRaw[m.id]!.slice(1)), lane: row.chat,
        }, ledger, s), turnAud, false))) continue;
        const choice = refs.byRaw[decision.review.id]!;
        const sent = refs.byRaw[decision.ack.id]!;
        status.set(call, `本行是初稿，回执 ${receipt}；后续选择${decision.label} ${choice}，同址发出回执 ${sent}`);
        originals.set(Number(choice.slice(1)), call);
        originals.set(Number(sent.slice(1)), call);
    }
    return { texts, status, originals };
}

// A single date over a whole excerpt can backdate later replies. Unknown
// times also break a run instead of inheriting a neighbour's clock.
function stampDates(lines: string[], dates: Array<string | null>): string | null {
    if (dates.every(d => d === dates[0])) return dates[0] ?? null;
    for (const [i, date] of dates.entries()) {
        if (i === 0 || date !== dates[i - 1]) lines[i] = `〔${date ?? "时间不明"}〕\n${lines[i]}`;
    }
    return null;
}

/** The search: null = cannot serve (caller falls back to the old path). */
async function executeSearchContextV2(
    args: Record<string, unknown>,
    session: Session,
    settings: SearchV2Settings,
    opts: { rows: RowSource; log?: (m: string) => void; aroundOn?: boolean; ext?: OccExtReader | null },
): Promise<ProxyToolResult | null> {
    const explicitAudience = args.__audience;
    // no unified store (persistence off, shadow disabled) → the old path answers everything
    if (opts.rows.page(session.id, Number.MAX_SAFE_INTEGER, 1) === null) return null;
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (query.length === 0) return toolFail("[search_context 没执行：query 是空的]");
    const state = session.state;
    if (state.blocks.length === 0 && !settings.includeUnfoldedTail) {
        return toolOk("（还没有折起来的旧对话，没有可找的。）");
    }
    const rawLimit = typeof args.limit === "number" ? args.limit : typeof args.limit === "string" && /^\d+$/.test(args.limit.trim()) ? Number(args.limit.trim()) : NaN;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(SEARCH_V2_MAX_HITS, Math.floor(rawLimit)) : settings.maxHits;
    const t0 = Date.now();
    const baseCorpus = await ensureCorpus(session.id, state, settings, { rows: opts.rows, log: opts.log });
    if (!baseCorpus) return null;
    const rt = effectiveFishRuntime(session);
    const ts = loadTombstones(settings.tombstonesDir ?? rt.tombstonesDir);
    const audOpts = { ownerIds: settings.ownerIds, ownerLabels: settings.ownerLabels, headPatterns: settings.headPatterns };
    const ledger = loadReadersLedger(settings.readersLedgerDir ?? rt.readersLedgerDir, audOpts);
    const enforceAud = settings.enforceAudience || rt.enforceAudience === true || ledger !== null || explicitAudience !== undefined;
    const turnAud = (enforceAud || settings.includeUnfoldedTail)
        ? resolveCurrentTurnAudience(session, undefined, { ...audOpts, ledger, explicitAudience })
        : null;
    const { corpus, filteredAny } = buildEffectiveCorpusView(baseCorpus, session, settings, opts.rows, ts, enforceAud || settings.includeUnfoldedTail ? turnAud : null, ledger);
    const tBuilt = Date.now();
    // fork（日期，S7/D5）：fish.dateNotes 开着、reldate 核过 sha 才有注记器；关着时这里不读任何东西
    const dates = fishDateNotesWanted() ? openSearchDateNoter(session.id, state, opts.rows, opts.ext ?? null) : null;
    let dateHeaderOfRef: ((refNum: number) => string | null) | undefined;
    if (settings.includeDateHeader) {
        const tz = fishDateNotesTz();
        const occ = openOccLookup(session.id, state, opts.rows, opts.ext ?? null);
        const byRef = state.messageRefs?.byRef ?? {};
        const stateStamps = (state as { tsStamps?: Record<string, number> }).tsStamps ?? {};
        const metaStamps = (session.metadata?.tsStamps && typeof session.metadata.tsStamps === "object")
            ? (session.metadata.tsStamps as Record<string, number>)
            : {};
        dateHeaderOfRef = (refNum: number): string | null => {
            const fromOcc = formatOccWhenHeader(occ.whenOf(refNum), tz);
            if (fromOcc) return fromOcc;
            const rawId = byRef[mref(refNum)];
            if (rawId) {
                const baseId = rawId.includes("#") ? rawId.slice(0, rawId.indexOf("#")) : rawId;
                const st = stateStamps[rawId] ?? stateStamps[baseId] ?? metaStamps[rawId] ?? metaStamps[baseId];
                if (typeof st === "number" && Number.isFinite(st) && st > 0) return formatDayMinute(st, tz);
            }
            return null;
        };
    }
    // Read evidence only for the few visible self lines left after ranking
    // and clipping. Neither the ranking nor the original text budget changes.
    const known = new Map<number, string | undefined>();
    const statusOf = (ref: number) => {
        if (known.has(ref)) return known.get(ref);
        const got = exchangeRows(session, opts.rows, Math.max(0, ref - AROUND_SPAN), ref + AROUND_SPAN, settings.includeUnfoldedTail);
        if (!got) return undefined;
        const live = got.filter(r => !r.retired && (r.kind === "tool-call" || r.kind === "tool-result")).sort((a, b) => a.seq - b.seq);
        const { status } = readExchange(live, state, settings, ts, ledger, turnAud);
        // Only this ref was checked over its own full span. A neighbour's receipt can lie just outside.
        known.set(ref, status.get(ref));
        return known.get(ref);
    };
    const text = renderSearch(query, limit, corpus, state, settings, {
        statusOf: opts.aroundOn ? statusOf : undefined,
        aroundOn: opts.aroundOn === true,
        dates,
        dateHeaderOfRef,
        filteredNote: filteredAny && turnAud && !turnAud.isOwnerTurn
            ? "（只列出了当前对话在场读者有权限查看且未撤回的记录；权限拿不到或未匹配的记录不会显示，没拿到不等于没有。）"
            : undefined,
    });
    dates?.done();
    opts.log?.(`[search-v2] query units=${text.units} hits=${text.hits} edge=${text.edge} summaries=${text.summaries} chars=${text.out.length} build_ms=${tBuilt - t0} query_ms=${Date.now() - tBuilt}`);
    return toolOk(text.out);
}

const NOT_FOUND_TAIL = "只找了折起来的部分，眼前还看得到的对话不在这里；没找到不等于没说过，换个更具体的词再试。";

/** Pure render over a built corpus (exported for tests / evaluation). */
export function renderSearch(
    query: string,
    limit: number,
    corpus: Corpus,
    state: CompressionState,
    s: SearchV2Settings,
    opts: { aroundOn?: boolean; statusOf?: (ref: number) => string | undefined; dates?: SearchDateNoter | null; dateHeaderOfRef?: (refNum: number) => string | null; filteredNote?: string } = {},
): { out: string; hits: number; edge: number; summaries: number; units: number } {
    const dates = opts.dates ?? null;
    const docs = corpus.windows;
    const q = query.replace(/\s+/g, " ");
    const p = prepareQuery(query, s, corpus.index);
    if (p.noUnits) return { out: `「${q}」：这种符号找不了（只认中文、字母和数字）；换成字词再找。`, hits: 0, edge: 0, summaries: 0, units: 0 };
    if (p.tooBroad) return { out: `「${q}」：这几个字到处都有，太宽了；换个更具体的词（人名、地方、东西、数字）再找。`, hits: 0, edge: 0, summaries: 0, units: 0 };
    let partial: Scored[] = [];
    let { passed, near, edge } = scoreWindows(p, corpus.index, docs, partial);
    // S6 promise flip: a second reading with 你↔我 swapped; a window keeps the
    // higher of its two scores (the swap keeps the length, so positions agree).
    let flipP: Prepared | null = null;
    if (s.promiseFlip && PROMISE_RE.test(query)) {
        const fq = flipPerson(query);
        if (fq !== query) {
            flipP = prepareQuery(fq, s, corpus.index);
            if (!flipP.tooBroad && !flipP.noUnits) {
                const part2: Scored[] = [];
                const r2 = scoreWindows(flipP, corpus.index, docs, part2);
                passed = mergeBest(passed, r2.passed);
                const full = new Set(passed.map((x) => x.doc));
                near = mergeBest(near, r2.near).filter((x) => !full.has(x.doc));
                for (const x of near) full.add(x.doc);
                partial = mergeBest(partial, part2).filter((x) => !full.has(x.doc));
                edge = Math.max(edge, r2.edge);
            }
        }
    }
    // only near matches (a short word with a char off: 王小明 → 王小红), or
    // for a question only part matches: list them as such. What is not a
    // candidate counts with the edge
    partial.sort((a, b) => b.score - a.score || a.doc - b.doc);
    const { pool, tier } = listed(p, { passed, near, partial }, docs);
    const useNear = tier === "near";
    if (!useNear) edge += near.length;
    const pooled = new Set(pool.map((x) => x.doc));
    edge = Math.max(0, edge - partial.filter((x) => pooled.has(x.doc)).length);
    // dedupe / diversity
    const picked: Scored[] = [];
    const perBlock = new Map<string, number>();
    const taken: Array<{ w: Window; grams: Set<string> }> = [];
    for (const c of pool) {
        if (picked.length >= limit) break;
        const w = docs[c.doc]!;
        if ((perBlock.get(w.blockId) ?? 0) >= MAX_PER_BLOCK) continue;
        let dup = false;
        let grams: Set<string> | null = null;
        for (const t of taken) {
            if (t.w.lane === w.lane && t.w.blockId === w.blockId && t.w.refFirst <= w.refLast && w.refFirst <= t.w.refLast) { dup = true; break; }
            if (t.w.lane !== w.lane) {
                grams ??= bigramSet(w.text);
                if (jaccard(grams, t.grams) >= DUP_JACCARD) { dup = true; break; }
            }
        }
        if (dup) continue;
        picked.push(c);
        perBlock.set(w.blockId, (perBlock.get(w.blockId) ?? 0) + 1);
        taken.push({ w, grams: grams ?? bigramSet(w.text) });
    }
    // excerpts: natural lengths → fair split of the budget
    const groupsForSpan = (g: Prepared): Array<{ surfaces: string[]; idf: number }> => g.groups.filter((x) => x.content).map((x) => ({ surfaces: x.surfaces, idf: x.idf }));
    const spanGroups = groupsForSpan(p);
    const promiseBonus = flipP ? PROMISE_WORDS.filter((x) => query.includes(x)).map((x) => ({ surfaces: [x], idf: 1 })) : [];
    const prepared = picked.map((c) => {
        const w = docs[c.doc]!;
        let hits = findHits(w.lower, [...spanGroups, ...promiseBonus]);
        const say = p.latest ? lastSaying(p, w) : undefined;
        if (say) hits = hits.filter((h) => h.pos >= say.start && h.pos < say.end);
        const nat = naturalSpan(w.text, hits, EXCERPT_MAX);
        const line = lineAt(w, nat.start);
        const spk = line && nat.start > line.start && line.speaker ? line.speaker.length + 3 : 0;
        return { c, w, hits, nat, natural: nat.end - nat.start + spk };
    });
    const lens = allocateExcerptBudget(prepared.map((x) => x.natural), s.budget);
    const cuts: Array<{ x: (typeof prepared)[number]; cut: Cut; len: number; literal: string }> = [];
    prepared.forEach((x, i) => {
        const len = lens[i]!;
        if (len <= 0) return;
        const literal = opts.aroundOn && cuts.length === 0 ? foldSameLength(q.trim()) : "";
        cuts.push({ x, len, literal, cut: cutExcerpt(x.w, x.hits, len, x.nat, p, x.c.tf, dates, literal) });
    });
    let left = s.budget;
    for (const k of cuts) left -= k.cut.rawLen;
    // Reserve replies first. Spare space can then finish the matched line
    // without displacing the answer, another hit, or the around target.
    const replies = cuts.map(({ x, cut }) => {
        if (left < 30) return;
        const nx = followingLine(x.w, cut.lastRef, docs);
        if (!nx || !nx.speaker || nx.speaker === cut.lastSpeaker) return;
        const piece = clipLine(nx.text, Math.min(left, REPLY_MAX));
        if (!piece) return;
        left -= piece.length + 1;
        return { nx, piece };
    });
    for (const [i, k] of cuts.entries()) {
        const reply = replies[i];
        const { w, hits, nat, c } = k.x;
        const line = left > 0 && k.x.natural <= k.len ? lineAt(w, nat.end - 1) : undefined;
        if (line && line.end > nat.end &&
            line.end - line.start <= REPLY_MAX && line.end - nat.start <= EXCERPT_MAX &&
            hits.some(h => h.pos >= line.start && h.pos < nat.end)) {
            const span = { start: nat.start, end: line.end };
            const full = cutExcerpt(w, hits, span.end - span.start, span, p, c.tf, dates, k.literal);
            const extra = full.rawLen - k.cut.rawLen;
            if (extra <= left && full.mark === k.cut.mark && full.aroundRef === k.cut.aroundRef &&
                (!reply || full.noteHits === k.cut.noteHits)) {
                k.cut = full;
                left -= extra;
            }
        }
        if (!reply) continue;
        const { nx, piece } = reply;
        if (dates && k.cut.noteHits < dates.maxPerSnippet) {
            // fork（日期）：回话那一行用它自己的锚点；clipLine 只会在末尾加「……」
            const core = nx.text.startsWith(piece) ? piece.length : piece.length - 2;
            const noted = dates.line(nx.w, nx.text, nx.ref, nx.speaker, core, dates.maxPerSnippet - k.cut.noteHits);
            k.cut.noteHits += noted.hits;
            k.cut.text += `\n${noted.hits > 0 ? noted.text + piece.slice(core) : piece}`;
        } else k.cut.text += `\n${piece}`;
        k.cut.lines.push({ ref: nx.ref, speaker: nx.speaker });
        k.cut.refHi = Math.max(k.cut.refHi, nx.ref);
    }
    const parents = parentMap(state);
    const items: string[] = [];
    const fully = new Set(passed.map((x) => x.doc));
    let below = 0;
    let n = 0;
    let tip: { ref: number; mark: string; block: string } | null = null;
    for (const { x, cut } of cuts) {
        n++;
        tip ??= { ref: cut.aroundRef, mark: cut.mark, block: x.w.blockId };
        const span = cut.refLo === cut.refHi ? mref(cut.refLo) : `${mref(cut.refLo)}–${mref(cut.refHi)}`;
        const up = topParent(parents, x.w.blockId);
        const upNote = up ? `（已折进 ${up}）` : "";
        // fork（日期 / 11-27）：includeDateHeader 开着时在命中头行前置 UTC+9 发生日期（YYYY-MM-DD HH:mm / YYYY-MM-DD）；关着时逐字节同旧版
        let dateHead = opts.dateHeaderOfRef?.(cut.refLo) ?? null;
        const lines = cut.text.split("\n");
        if (opts.statusOf && lines.length === cut.lines.length) {
            const labels = cut.lines.map((l, i) => lines[i] && l.speaker === s.selfName ? opts.statusOf!(l.ref) : undefined);
            if (labels.some(Boolean)) {
                for (const [i, line] of lines.entries()) {
                    if (line) lines[i] = `${mref(cut.lines[i]!.ref)} ${labels[i] ? `〔${labels[i]}〕` : ""}${line}`;
                }
                if (opts.dateHeaderOfRef) dateHead = stampDates(lines, cut.lines.map(l => opts.dateHeaderOfRef!(l.ref)));
            }
        }
        const part = tier === "passed" && !fully.has(x.c.doc);
        if (part) below++;
        const missNote = useNear && x.c.miss ? `（「${charsAt(p, x.c.miss).join("」「")}」没对上）` : part ? "（只对上一部分）" : "";
        const head = `[${n}] ${dateHead ? `${dateHead} · ` : ""}${x.w.blockId} · ${laneTitle(x.w)} · ${span}${upNote}${missNote}`;
        items.push(`${head}\n  ${lines.join("\n").replaceAll("\n", "\n  ")}`);
    }
    // summary path
    const compiled = compileSettings(s);
    const sum = corpus.summary;
    const sp = prepareQuery(query, s, sum.index);
    const sres = scoreWindows(sp, sum.index, sum.lowers.map((l) => ({ lower: l, weight: 1 })));
    const sumLines: string[] = [];
    let sumChars = 0;
    for (const c of sres.passed) {
        if (sumLines.length >= SUMMARY_MAX_BLOCKS) break;
        const bid = sum.blockIds[c.doc]!;
        const b = state.blocks.find((x) => x.blockId === bid);
        const t = sum.texts[c.doc]!;
        // the indexed text is "topic summary": the topic shows once (in 「」),
        // the snippet comes from the summary part
        const topicFull = scrubText(b?.topic ?? "", compiled);
        const bodyAt = topicFull && t.startsWith(topicFull) ? Math.min(t.length, topicFull.length + 1) : 0;
        const body = t.slice(bodyAt);
        const hits = findHits(sum.lowers[c.doc]!.slice(bodyAt), groupsForSpan(sp));
        const span = bestSpan(hits, body.length, SUMMARY_SNIPPET);
        let snip = safeSlice(body, span.start, span.end);
        if (snip && span.start > 0) snip = `……${snip}`;
        if (snip && span.end < body.length) snip = `${snip}……`;
        const sumMark = markNeedle(sp, c.tf, snip);
        // fork（日期）：她写的摘要只在 fish.dateNotes.summaries 开着时标，锚点是块覆盖的那段时间（跨日不标）
        const sb = safeBounds(body, span.start, span.end);
        const sumNoted = dates && b && snip ? dates.summary(body, sb[0], sb[1], summaryAnchor(b, state)) : null;
        if (sumNoted !== null && sumNoted !== body.slice(sb[0], sb[1])) {
            snip = markFirstOutside(`${span.start > 0 ? "……" : ""}${sumNoted}${span.end < body.length ? "……" : ""}`, sumMark);
        } else snip = markFirst(snip, sumMark);
        const topic = topicFull.length > 30 ? `${safeSlice(topicFull, 0, 30)}…` : topicFull;
        const line = `- ${bid}${topic ? `「${topic}」` : ""}${b && !b.active ? "（已折进更大的块）" : ""}${snip ? " " + snip : ""}`;
        if (sumChars + line.length > SUMMARY_MAX_CHARS && sumLines.length > 0) break;
        sumLines.push(line);
        sumChars += line.length;
    }
    // render
    const notes: string[] = [];
    if (p.missing.length > 0) notes.push(`「${p.missing.slice(0, 6).join("」「")}」一处都没有。`);
    if (n === 0 && sumLines.length === 0) {
        const content = p.groups.filter((g) => g.content);
        // every word of the query is everywhere: 太宽, not 没找到
        if (content.length > 0 && p.missing.length === 0 && content.every((g) => !isStrong(corpus.index, g.df))) {
            const most = content.reduce((m, g) => Math.max(m, g.df), 0);
            return {
                out: `「${q}」：这些字词到处都有（约 ${most} 处都沾得上），单靠它们分不出是哪一段，太宽了；加一个更具体的词（人名、地方、东西、数字）一起找。`
                    + (s.includeUnfoldedTail ? "" : "\n" + NOT_FOUND_TAIL),
                hits: 0,
                edge,
                summaries: 0,
                units: p.groups.length,
            };
        }
        const common = content.filter((g) => !isStrong(corpus.index, g.df)).map((g) => g.label).slice(0, 4);
        const parts = [`「${q}」：在${s.includeUnfoldedTail ? "旧对话和近期对话" : "折起来的旧对话"}里没找到。`];
        if (common.length > 0) parts.push(`「${common.join("」「")}」到处都有，单靠它们分不出是哪一段。`);
        if (edge > 0) parts.push(`另有约 ${edge} 处只沾到一点边，没列。`);
        parts.push(...notes);
        if (opts.filteredNote) parts.push(opts.filteredNote);
        parts.push(s.includeUnfoldedTail ? "没找到不等于没说过，换个更具体的词再试。" : NOT_FOUND_TAIL);
        return { out: parts.join("\n"), hits: 0, edge, summaries: 0, units: p.groups.length };
    }
    const sumPart = sumLines.length > 0 ? `、${sumLines.length} 块摘要` : "";
    const header = n === 0
        ? `「${q}」：原话里没找到，摘要里有 ${sumLines.length} 块（按相关排；没列出来的不等于没有）`
        : tier !== "passed"
            ? `「${q}」：没有原样对上的；下面 ${n} 处只对上了一部分${sumPart ? `（另有${sumPart.slice(1)}）` : ""}，可能是别的${useNear ? "名字或东西" : "事"}，看清楚再用`
            : `「${q}」：找到 ${n - below} 处原话${below > 0 ? `、${below} 处只对上一部分的` : ""}${sumPart}（${p.latest ? "对得差不多的里晚说的在前" : "按相关排"}，每处只给命中的一小段；没列出来的不等于没有）`;
    const blocks: string[] = [header];
    if (notes.length > 0) blocks.push(notes.join("\n"));
    if (opts.filteredNote) blocks.push(opts.filteredNote);
    if (items.length > 0) blocks.push(items.join("\n"));
    if (sumLines.length > 0) blocks.push(`你写的摘要：\n${sumLines.join("\n")}`);
    if (edge > 0 && n < limit) blocks.push(`另有约 ${edge} 处只沾到一点边，没列。`);
    const t = tip as { ref: number; mark: string; block: string } | null;
    // the tip's query: the marked word, else what was typed (never empty)
    const tipQuery = safeSlice((t && t.mark ? t.mark : q).replace(/["\\\n]/g, "").trim(), 0, 30);
    const aroundTip = t && opts.aroundOn && tipQuery ? `要看哪一处前后：search_context({ query: "${tipQuery}", around: "${mref(t.ref)}" })；` : "";
    const firstBlock = t ? t.block : sres.passed.length > 0 ? sum.blockIds[sres.passed[0]!.doc]! : "";
    if (firstBlock && firstBlock !== TAIL_BLOCK_ID) {
        blocks.push(`${aroundTip}要看整块：decompress({ blockId: "${firstBlock}" })`);
    } else if (aroundTip) {
        blocks.push(aroundTip.slice(0, -1));
    }
    const legend = dates ? dates.legend() : "";
    if (legend) blocks.push(legend);
    return { out: blocks.join("\n\n"), hits: n, edge, summaries: sumLines.length, units: p.groups.length };
}

/**
 * The scoring half of renderSearch for other callers (the read-only history
 * API, src/history/core.ts): the same query preparation, evidence gate and
 * BM25 scores, with the promise flip when `flip` is set — no excerpts, no
 * text. Each list is sorted by score desc, then doc id. `passed`: windows
 * that pass the gate; `near`: windows that pass it but miss one char of a
 * short word (王小明 ↔ 王小红); `partial`: windows that hold a strong unit
 * but cover less than half of the query's evidence mass (a long sentence
 * with words the conversation never had), scored × the share they cover.
 */
export function rankWindows(
    query: string,
    s: SearchV2Settings,
    index: GramIndex,
    docs: RankDoc[],
    flip: boolean,
): { tooBroad: boolean; noUnits: boolean; passed: RankedWindow[]; near: RankedWindow[]; partial: RankedWindow[]; listed: RankedWindow[] } {
    const p = prepareQuery(query, s, index);
    if (p.noUnits || p.tooBroad) return { tooBroad: p.tooBroad, noUnits: p.noUnits, passed: [], near: [], partial: [], listed: [] };
    let partial: Scored[] = [];
    let { passed, near } = scoreWindows(p, index, docs, partial);
    if (flip && s.promiseFlip && PROMISE_RE.test(query)) {
        const fq = flipPerson(query);
        if (fq !== query) {
            const fp = prepareQuery(fq, s, index);
            if (!fp.tooBroad && !fp.noUnits) {
                const part2: Scored[] = [];
                const r2 = scoreWindows(fp, index, docs, part2);
                passed = mergeBest(passed, r2.passed);
                const full = new Set(passed.map((x) => x.doc));
                near = mergeBest(near, r2.near).filter((x) => !full.has(x.doc));
                for (const x of near) full.add(x.doc);
                partial = mergeBest(partial, part2).filter((x) => !full.has(x.doc));
            }
        }
    }
    const content = p.groups.filter((g) => g.content);
    const tooBroad =
        passed.length === 0 &&
        near.length === 0 &&
        partial.length === 0 &&
        content.length > 0 &&
        p.missing.length === 0 &&
        content.every((g) => !isStrong(index, g.df));
    const order = (a: Scored, b: Scored): number => b.score - a.score || a.doc - b.doc;
    const out = (xs: Scored[]): RankedWindow[] => [...xs].sort(order).map((x) => ({ doc: x.doc, score: x.score }));
    return { tooBroad, noUnits: false, passed: out(passed), near: out(near), partial: out(partial), listed: listed(p, { passed, near, partial: [...partial].sort(order) }, docs).pool.map((x) => ({ doc: x.doc, score: x.score })) };
}

interface RankedWindow {
    doc: number;
    score: number;
}

// ------------------------------------------------------------ around (S4)

/**
 * `around: "m12345"` — the messages before and after one ref in the same
 * lane, read from the ledger rows (conversation and experience only, never
 * reasoning), at most 1,500 chars; `query` (optional) only marks 【】.
 */
export function executeSearchAround(
    args: Record<string, unknown>,
    session: Session,
    settings: SearchV2Settings,
    rows: RowSource,
    ext: OccExtReader | null = null,
): ProxyToolResult | null {
    const around = typeof args.around === "string" ? args.around.trim() : "";
    const m = /^m0*(\d+)$/.exec(around);
    if (!m) return toolFail(`[search_context 没执行：around 要填结果里的 m 编号，比如 "m12345"]`);
    let target = Number(m[1]);
    const lo = Math.max(0, target - AROUND_SPAN);
    const hi = target + AROUND_SPAN;
    const got = exchangeRows(session, rows, lo, hi, settings.includeUnfoldedTail);
    if (got === null) return null;
    // fork（G2 终审 I1）：看得到的编号 = 有活行的，或被某个块盖住的（decompress 够得着的那些）。
    // 只剩旧一代、又没有块盖住的行（会话已经不带它们，比如被拿掉的消息）不给看，编号本身也答「没有」。
    const liveHere = new Set<number>();
    for (const row of got) if (!row.retired && row.refNum !== null) liveHere.add(row.refNum);
    const coveredHere = coveredRefsIn(session.state, lo, hi);
    const reachable = (n: number): boolean => liveHere.has(n) || coveredHere.has(n);
    if (!reachable(target)) return toolOk(`（没有 ${mref(target)} 这个编号；换一个结果里的 m 编号。）`);
    const rt = effectiveFishRuntime(session);
    const ts = loadTombstones(settings.tombstonesDir ?? rt.tombstonesDir);
    const audOpts = { ownerIds: settings.ownerIds, ownerLabels: settings.ownerLabels, headPatterns: settings.headPatterns };
    const ledger = loadReadersLedger(settings.readersLedgerDir ?? rt.readersLedgerDir, audOpts);
    const enforceAud = settings.enforceAudience || rt.enforceAudience === true || ledger !== null || args.__audience !== undefined;
    const turnAud = (enforceAud || settings.includeUnfoldedTail)
        ? resolveCurrentTurnAudience(session, undefined, { ...audOpts, ledger, explicitAudience: args.__audience })
        : null;
    const byRef = session.state.messageRefs?.byRef ?? {};

    const s: SearchV2Settings = { ...settings, includeReasoning: false };
    const c = compileSettings(s);
    const labels = new Map<string, string>();
    const byRefMap = new Map<number, CorpusMessage>();
    const orderedRows = got.filter(r => !r.retired || r.refNum === null || !liveHere.has(r.refNum)).sort((a, b) => a.seq - b.seq);
    const { texts, status, originals } = readExchange(orderedRows, session.state, s, ts, ledger, turnAud);
    // seq order: her visible text right after a desk message joins the desk
    const follow: { follow: FollowLane | null } = { follow: null };
    for (const row of orderedRows) {
        const msg = classifyRow(row, s, c, labels);
        applyFollow(follow, msg, c.ownerLabels);
        if (!msg) continue;
        if (!reachable(msg.ref)) continue; // G2 终审 I1（分道照旧按全部行走，和语料一样）
        const refStr = mref(msg.ref);
        const rawId = byRef[refStr] ?? null;
        const rawTxt = texts.get(msg.ref) ?? msg.lines.map((l) => l.text).join("\n");
        if (isTombstoneHit(ts, { ref: refStr, refNum: msg.ref, msgId: rawId, text: rawTxt })) {
            if (msg.ref === target) return toolOk(`（${mref(target)} 已撤回或删除，不再显示。）`);
            continue;
        }
        if (turnAud) {
            const rdrs = resolveRowReaders({ refNum: msg.ref, rawId, lane: msg.lane, rawText: rawTxt }, ledger, audOpts);
            if (!isRowAllowedForAudience(rdrs, turnAud)) {
                if (msg.ref === target) return toolOk(`（这一轮在场读者的权限拿不到 ${mref(target)} 这条记录；没拿到不等于没有。）`);
                continue;
            }
        }
        const prev = byRefMap.get(msg.ref);
        if (!prev || (!prev.live && msg.live)) byRefMap.set(msg.ref, msg);
        else if (prev.live === msg.live) for (const l of msg.lines) if (!prev.lines.some((x) => x.text === l.text && x.speaker === l.speaker)) prev.lines.push(l);
    }
    // Only follow a receipt if the original was independently visible.
    const original = originals.get(target);
    if (original !== undefined && byRefMap.has(original)) target = original;
    const center = byRefMap.get(target);
    if (!center) return toolOk(`（${mref(target)} 没有可展开的原话。压缩范围的起止编号未必对应对话。可以把关键词填进 query，不填 around，再用结果里原话旁的 m 编号看前后。）`);
    const lane = center.lane;
    // The map was populated in ledger order. A stable m number can survive a rewrite.
    const refs = [...byRefMap.keys()].filter((r) => byRefMap.get(r)!.lane === lane);
    const lineOf = (r: number): string => byRefMap.get(r)!.lines.map((l) => `${r === target ? "→ " : ""}${mref(r)} ${l.speaker ? `${l.speaker}：` : ""}${l.text}`).join("\n");
    const ci = refs.indexOf(target);
    const chosen = new Set<number>([target]);
    let used = lineOf(target).length;
    let L = ci - 1;
    let R = ci + 1;
    while ((L >= 0 && ci - L <= AROUND_EACH) || (R < refs.length && R - ci <= AROUND_EACH)) {
        let progressed = false;
        if (R < refs.length) {
            const t = lineOf(refs[R]!).length + 1;
            if (used + t <= AROUND_MAX_CHARS) { chosen.add(refs[R]!); used += t; progressed = true; }
            R++;
        }
        if (L >= 0) {
            const t = lineOf(refs[L]!).length + 1;
            if (used + t <= AROUND_MAX_CHARS) { chosen.add(refs[L]!); used += t; progressed = true; }
            L--;
        }
        if (!progressed && used >= AROUND_MAX_CHARS - 20) break;
    }
    const ordered = refs.filter(r => chosen.has(r));
    let lines = ordered.map(lineOf);
    // fork（日期，D5）：前后的对话（中心那一路是 talk 才标）每行用自己的锚点加注记；超长要截的不标（截法按原话算）
    let datesLegend = "";
    let noted = false;
    if (fishDateNotesWanted() && center.kind === "talk" && used <= AROUND_MAX_CHARS) {
        const dn = openSearchDateNoter(session.id, session.state, rows, ext);
        if (dn) {
            const notedLine = (r: number): string => byRefMap.get(r)!.lines.map((l) => {
                const lt = l.speaker ? `${l.speaker}：${l.text}` : l.text;
                const nl = dn.line(null, lt, r, l.speaker, lt.length, Number.MAX_SAFE_INTEGER, l.noDates === true);
                return `${r === target ? "→ " : ""}${mref(r)} ${nl.text}`;
            }).join("\n");
            const nb = ordered.map(notedLine);
            datesLegend = dn.legend();
            dn.done();
            if (datesLegend) { lines = nb; noted = true; }
        }
    }
    // A target longer than the budget is always the only selected message.
    if (used > AROUND_MAX_CHARS) lines[0] = `${safeSlice(lines[0]!, 0, AROUND_MAX_CHARS)}……`;
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (query) {
        const hubs = new Set(s.hubs.map((h) => foldSameLength(h)));
        const folded = foldSameLength(query);
        const units = queryUnits(folded).filter(u => !u.single || !hubs.has(u.surfaces[0]!));
        const mark = noted ? markFirstOutside : markFirst;
        // Keep the reference intact, even when the query contains its digits.
        const highlight = (i: number, needle: string): boolean => {
            const parts = lines[i]!.split("\n");
            for (const [j, line] of parts.entries()) {
                const start = line.indexOf(" ", line.startsWith("→ ") ? 2 : 0) + 1;
                const text = line.slice(start);
                const marked = mark(text, needle);
                if (marked === text) continue;
                parts[j] = line.slice(0, start) + marked;
                lines[i] = parts.join("\n");
                return true;
            }
            return false;
        };
        if (units.length && !highlight(ordered.indexOf(target), folded)) {
            for (const u of units) if (lines.some((_, i) => highlight(i, u.surfaces[0]!))) break;
        }
    }
    const speaker = lane.startsWith("qq:private:") && center.lines.length === 1 ? center.lines[0]!.speaker : "";
    const label = speaker === s.selfName || speaker === s.ownerName
        ? `${center.laneLabel}，中心行标注「${speaker}」` : center.laneLabel;

    const delivery = status.get(target);
    const evidence = delivery ? `，im_send ${delivery === "发送未核实" ? "调用，未核实发出" : delivery}` : "";
    let annotated = false;
    for (const [i, r] of ordered.entries()) {
        const label = status.get(r);
        if (r === target || !label) continue;
        lines[i] = lines[i]!.replace(/^m\d+ /, `$&〔${label}〕`);
        annotated = true;
    }
    let aroundDate = "";
    if (settings.includeDateHeader) {
        const tz = fishDateNotesTz();
        const occ = openOccLookup(session.id, session.state, rows, ext);
        const dates = ordered.map(r => formatOccWhenHeader(occ.whenOf(r), tz));
        const header = stampDates(lines, dates);
        if (header) aroundDate = `${header} · `;
        else if (dates.some(Boolean)) annotated = true;
    }
    const extra = annotated ? "，时间与回执标注另算" : "";
    return toolOk(`${mref(target)} 前后（${aroundDate}${label}${evidence}，同一处的，最多 ${AROUND_MAX_CHARS} 字${noted ? "，日期括号另算" : ""}${extra}）：\n${lines.join("\n")}${datesLegend ? `\n${datesLegend}` : ""}`);
}

// ------------------------------------------------------------ dispatch

const storeRowSource: RowSource = {
    page: (id, after, limit, skipKinds) => getStore().unifiedSearchRowsPage(id, after, limit, skipKinds),
    byRefRange: (id, lo, hi) => getStore().unifiedSearchRowsByRefRange(id, lo, hi),
};

/**
 * Entry from executeProxyToolAsync. Null ⇒ run the old path unchanged.
 * Only own-session searches are served (a foreign conversation_id keeps the
 * old read-only path).
 */
export async function maybeSearchV2(
    args: Record<string, unknown>,
    session: Session,
    lane: SearchLane | undefined,
    log: (m: string) => void,
    rows: RowSource = storeRowSource,
    ext: OccExtReader | null = fishOccExt,
): Promise<ProxyToolResult | null> {
    const requested = typeof args.conversation_id === "string" ? args.conversation_id.trim() : "";
    if (requested && requested !== session.id && requested.toLowerCase() !== "current") return null;
    const v2 = effectiveSearchV2(session);
    try {
        // fork（日期）：开着时先等 reldate 载好（核 sha；对不上就没有注记，结果和关着一样）
        if (fishDateNotesWanted()) await readyFishDateNotes();
        const around = typeof args.around === "string" ? args.around.trim() : "";
        if (around && lane?.around === true) {
            const s = v2 ?? resolveSearchV2Settings(lane.raw, typeof session.metadata.lastModel === "string" ? session.metadata.lastModel : undefined);
            const r = executeSearchAround(args, session, s, rows, ext);
            if (r) log(`[search-v2] around outcome=${r.outcome ?? "success"}`);
            return r;
        }
        if (!v2) return null;
        return await executeSearchContextV2(args, session, v2, { rows, log, aroundOn: lane?.around === true, ext });
    } catch (err) {
        log(`[search-v2] fell back to substring: ${err instanceof Error ? err.name : "error"}`);
        return null;
    }
}
