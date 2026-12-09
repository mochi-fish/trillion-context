// Raw islands (stale-context guard). A compress call can fold the history on
// both sides of a stretch and leave that stretch raw: one call folds
// m00100–m00131, a later one folds m00144–m00378, and m00132–m00143 stays as
// raw messages sitting between two summaries. A user message in that gap then
// reads like a fresh request — its handling went into a summary that may not
// say it is done, and nothing next to it says how old it is. A model that saw
// an old scheduled reminder there ran the task again.
//
// After every model-initiated fold the receipt names such gaps when they hold
// user messages: refs, size, the two blocks around them, and how much older
// the newest user message there is than the latest message in the view. The
// age is the difference of two STORED first-sight stamps (state.tsStamps /
// CoreMessage.ts), never the wall clock, so the receipt does not depend on
// when the call ran. Advisory only: any failure returns no islands.
//
// Detection walks the post-fold coverage over the apply-class view in array
// order. A gap counts only when the covered messages on its two sides belong
// to DIFFERENT active blocks — raw messages inside one block's span are the
// kernel's own exclusions, not something the model left behind. A rendered
// summary message (acp_summary_<blockId>) of an active block counts as that
// block, so a view that already carries summaries in place of the folded
// messages is read the same way.

import { BLOCKED_REF, baseIdOf, isSummaryMessageId, refForRaw, summaryMessageId, type CompressionState, type CoreMessage } from "acp-kernel";
import { withoutTurnSeparators } from "./turn-separator.js";

export interface RawIsland {
    startRef: string;
    endRef: string;
    /** Raw messages with a ref in the gap. */
    count: number;
    /** User-written messages among them (tool results excluded). */
    userCount: number;
    /** Block ids of the summaries before and after the gap. */
    before: string;
    after: string;
    /** Newest user message's stamp minus the latest stamp in the view, as a
     *  non-negative ms distance; absent when either stamp is unknown. */
    newestUserAgeMs?: number;
}

/** How many islands the receipt line lists by name (the structured field
 *  carries all of them up to RAW_ISLAND_FIELD_CAP). */
export const RAW_ISLANDS_LISTED = 3;
const RAW_ISLAND_FIELD_CAP = 20;

function isUserWritten(m: CoreMessage): boolean {
    return m.role === "user" && m.contentType !== "tool-result" && m.contentType !== "tool-call";
}

function stampOf(m: CoreMessage, state: CompressionState): number | undefined {
    const ts = m.ts ?? state.tsStamps?.[m.id] ?? state.tsStamps?.[baseIdOf(m.id)];
    return typeof ts === "number" && Number.isFinite(ts) ? ts : undefined;
}

/** Map each message to the active block that covers it (id path, then the
 *  #4316 seq-interval path), or undefined when it is raw. */
function coverageLookup(state: CompressionState): (m: CoreMessage) => string | undefined {
    const byBase = new Map<string, string>();
    const bySummaryId = new Map<string, string>();
    const seqs: Array<{ start: number; end: number; blockId: string }> = [];
    for (const b of state.blocks) {
        if (!b.active) continue;
        bySummaryId.set(summaryMessageId(b.blockId), b.blockId);
        for (const id of b.effectiveMessageIds) byBase.set(baseIdOf(id), b.blockId);
        if (typeof b.startSeq === "number" && typeof b.endSeq === "number" && b.startSeq >= 0 && b.endSeq >= b.startSeq) {
            seqs.push({ start: b.startSeq, end: b.endSeq, blockId: b.blockId });
        }
    }
    return (m) => {
        if (isSummaryMessageId(m.id)) return bySummaryId.get(m.id);
        const hit = byBase.get(baseIdOf(m.id));
        if (hit !== undefined) return hit;
        const seq = m.ledgerSeq;
        if (typeof seq === "number" && Number.isInteger(seq)) {
            for (const s of seqs) if (seq >= s.start && seq <= s.end) return s.blockId;
        }
        return undefined;
    };
}

export function findRawIslands(view: readonly CoreMessage[], state: CompressionState): RawIsland[] {
    try {
        const messages = withoutTurnSeparators([...view]);
        const coverOf = coverageLookup(state);
        let latest: number | undefined;
        for (const m of messages) {
            const ts = stampOf(m, state);
            if (ts !== undefined && (latest === undefined || ts > latest)) latest = ts;
        }
        const islands: RawIsland[] = [];
        let lastBlock: string | undefined;
        let run: CoreMessage[] = [];
        let runRefs: string[] = [];
        for (const m of messages) {
            const block = coverOf(m);
            if (block !== undefined) {
                if (lastBlock !== undefined && block !== lastBlock && run.length > 0) {
                    const users = run.filter(isUserWritten);
                    if (users.length > 0) {
                        // One unstamped user message voids the age: a
                        // known-older one must not pass for the newest.
                        let newest: number | undefined;
                        for (const u of users) {
                            const ts = stampOf(u, state);
                            if (ts === undefined) { newest = undefined; break; }
                            if (newest === undefined || ts > newest) newest = ts;
                        }
                        islands.push({
                            startRef: runRefs[0]!,
                            endRef: runRefs[runRefs.length - 1]!,
                            count: runRefs.length,
                            userCount: users.length,
                            before: lastBlock,
                            after: block,
                            ...(newest !== undefined && latest !== undefined ? { newestUserAgeMs: Math.max(0, latest - newest) } : {}),
                        });
                    }
                }
                lastBlock = block;
                run = [];
                runRefs = [];
                continue;
            }
            const ref = refForRaw(state.messageRefs, m.id);
            if (!ref || ref === BLOCKED_REF) continue; // unnumbered: neither raw history nor a boundary
            run.push(m);
            runRefs.push(ref);
        }
        return islands.slice(0, RAW_ISLAND_FIELD_CAP);
    } catch {
        return [];
    }
}

/** "~20 h" style distance; minutes under an hour, hours under two days. */
export function formatAge(ms: number): string {
    const min = Math.round(ms / 60_000);
    if (min < 1) return "<1 min";
    if (min < 60) return `~${min} min`;
    const h = Math.round(ms / 3_600_000);
    if (h < 48) return `~${h} h`;
    return `~${Math.round(ms / 86_400_000)} d`;
}

function span(i: RawIsland): string {
    return i.startRef === i.endRef ? i.startRef : `${i.startRef}–${i.endRef}`;
}

function holds(i: RawIsland): string {
    const age = i.newestUserAgeMs !== undefined ? ` from ${formatAge(i.newestUserAgeMs)} before the latest one` : "";
    if (i.userCount === 1) return `a user message${age}`;
    return age ? `${i.userCount} user messages, the newest${age}` : `${i.userCount} user messages`;
}

/** One or two receipt lines, or "" when there is nothing to flag. */
export function describeRawIslands(islands: readonly RawIsland[], maxListed = RAW_ISLANDS_LISTED): string {
    if (islands.length === 0) return "";
    if (islands.length === 1) {
        const i = islands[0]!;
        const size = i.count === 1 ? "" : ` (${i.count} messages)`;
        // A run this short is often under the fold minimum on its own; a
        // block-to-block range (bN–bM) takes it in with both summaries.
        return `${span(i)}${size} stays raw between ${i.before} and ${i.after} and holds ${holds(i)}. If it is history already handled, fold it too (a ${i.before}–${i.after} range takes it in); don't treat it as a new request.`;
    }
    const listed = islands.slice(0, maxListed).map((i) => `${span(i)} (${i.count} message${i.count === 1 ? "" : "s"}, between ${i.before} and ${i.after}, holds ${holds(i)})`);
    const more = islands.length > maxListed ? `; +${islands.length - maxListed} more` : "";
    return `${islands.length} raw runs stay between summaries and hold user messages: ${listed.join("; ")}${more}.\nIf they are history already handled, fold them too (a range from the block before to the block after takes each in); don't treat them as new requests.`;
}
