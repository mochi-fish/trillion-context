// Archiving folded dsh history.
//
// A fold shortens what the model sees, but dsh still resends every folded
// original on every request, so parsing, hashing and matching grow with the
// age of the session. An archive replaces the folded prefix of the dsh session
// surface with one checkpoint message (dsh's own compaction events, written by
// src/agent/dsh-archive.ts while the agent is idle). dsh keeps the originals
// in its raw log; this side keeps the fold ledger, so search_context,
// decompress and the history API still reach them.
//
// The checkpoint is an authored one (src/server/dsh-authored-compaction.ts):
// its identity header names this session and the archived blocks, and that
// header alone decides whether a resent history is an archive landing.
//
// Message ids are content hashes, with a counter for repeats of the same text
// that starts over on every request. Once dsh stops sending the archived
// originals, the next "good night" would get the id of the first one ever said
// and be taken for folded text. So while a checkpoint leads the history, the
// counter goes on from the archived repeats (continueRepeatCounters).
import { countMessageTokens, type CoreMessage } from "acp-kernel";
import { dshRuntimeContextPath } from "./durable-message-guards.js";
import { SNAPSHOT_TAG_PREFIX } from "./server/dsh-authored-compaction.js";
import { renderForgedSummary } from "./codex-compact.js";
import { DSH_CHECKPOINT_OPEN_TAG } from "./server/dsh-compaction-guard.js";
import { markDirty, type Session } from "./session.js";

/** Session metadata key: DshArchive[], oldest first. */
export const DSH_ARCHIVES_KEY = "dshArchives";
/** Session metadata key: the last plan, until its checkpoint shows up. */
const DSH_ARCHIVE_PLAN_KEY = "dshArchivePlan";
/** Messages between two folds are copied into the checkpoint word for word, so
 *  the model keeps seeing what it saw. Past this many characters in total the
 *  archive ends before them: the checkpoint is one message, and can only be
 *  folded as a whole. */
const RAW_COPY_MAX_CHARS = 60_000;
/** The checkpoint sits right after the leading system messages. */
const LANDING_SCAN_MESSAGES = 12;
const IMAGE_HINT_RE = /\[image|attachments\/v1\/objects/i;

type ArchiveBlock = { blockId: string; active: boolean; expanded?: boolean; effectiveMessageIds?: readonly string[]; directBlockIds?: readonly string[] };

/** One landed checkpoint: the blocks its header lists, and the messages it
 *  took off the wire that no block covers (copied word for word, or hidden). */
interface DshArchive {
    at: number;
    blocks: string[];
    extra: string[];
}

const strings = (x: unknown): string[] => (Array.isArray(x) ? x.filter((v): v is string => typeof v === "string") : []);
const sameBlocks = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((id, i) => id === b[i]);

function archivesOf(metadata: Record<string, unknown> | undefined): DshArchive[] {
    const raw = metadata?.[DSH_ARCHIVES_KEY];
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((a: unknown) => {
        const { at, blocks, extra } = (a ?? {}) as Record<string, unknown>;
        return typeof at === "number" ? [{ at, blocks: strings(blocks), extra: strings(extra) }] : [];
    });
}

/** `ids` plus every older block merged into them. */
function withMerged(ids: readonly string[], byId: ReadonlyMap<string, ArchiveBlock>): Set<string> {
    const out = new Set<string>();
    const queue = [...ids];
    for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
        if (out.has(id)) continue;
        out.add(id);
        queue.push(...(byId.get(id)?.directBlockIds ?? []));
    }
    return out;
}

/** Blocks whose originals an archive took off the wire, including the older
 *  blocks merged into them. A block that is active again (the originals came
 *  back, e.g. after a rewind) does not count. */
export function dshArchivedBlockIds(metadata: Record<string, unknown> | undefined, blocks: readonly ArchiveBlock[]): Set<string> {
    const listed = archivesOf(metadata).flatMap((a) => a.blocks);
    if (listed.length === 0) return new Set();
    const byId = new Map(blocks.map((b) => [b.blockId, b]));
    return withMerged(listed.filter((id) => byId.get(id)?.active === false), byId);
}

/** Every message id an archive took off the wire, with the time it landed. */
export function dshArchivedMessages(metadata: Record<string, unknown> | undefined, blocks: readonly ArchiveBlock[]): Map<string, number> {
    const out = new Map<string, number>();
    const byId = new Map(blocks.map((b) => [b.blockId, b]));
    for (const archive of archivesOf(metadata)) {
        const add = (id: string): void => void (out.has(id) || out.set(id, archive.at));
        for (const blockId of withMerged(archive.blocks.filter((id) => byId.get(id)?.active === false), byId)) byId.get(blockId)?.effectiveMessageIds?.forEach(add);
        archive.extra.forEach(add);
    }
    return out;
}

/** Drops from `ids` (what the active folds cover) the messages an archive took
 *  off the wire. A fold that reaches past the cut stays active with the rest
 *  of its messages; the archived ones are not missing, they are not expected. */
export function withoutDshArchived(ids: Set<string>, session: Session, msgs: readonly CoreMessage[]): Set<string> {
    if (ids.size > 0 && session.metadata?.[DSH_ARCHIVES_KEY] !== undefined && carriesDshArchive(session.id, msgs)) {
        for (const id of dshArchivedMessages(session.metadata, session.state.blocks).keys()) ids.delete(id);
    }
    return ids;
}

/** Block ids and body of one of OUR checkpoints for this session, or null. */
function parseCheckpoint(text: string, sessionId: string): { blockIds: string[]; body: string } | null {
    const at = text.indexOf(SNAPSHOT_TAG_PREFIX);
    if (at === -1) return null;
    const eol = text.indexOf("\n", at);
    const header = eol === -1 ? text.slice(at) : text.slice(at, eol);
    if (/ conv="([^"]*)"/.exec(header)?.[1] !== sessionId) return null;
    const blockIds = (/ blocks="([^"]*)"/.exec(header)?.[1] ?? "").split("+").filter((s) => s !== "");
    const body = eol === -1 ? "" : text.slice(eol + 1).replace(/\s*\x3c\/compacted-summary>\s*$/, "").trim();
    return { blockIds, body };
}

function leadingCheckpoint(sessionId: string, msgs: readonly CoreMessage[]): { blockIds: string[] } | null {
    for (let i = 0; i < msgs.length && i < LANDING_SCAN_MESSAGES; i++) {
        const m = msgs[i]!;
        if (m.role !== "user" || m.contentType !== "text" || typeof m.text !== "string" || !m.text.includes(DSH_CHECKPOINT_OPEN_TAG)) continue;
        const parsed = parseCheckpoint(m.text, sessionId);
        if (parsed) return parsed;
    }
    return null;
}

/** Whether this history starts with one of this session's checkpoints. When it
 *  does not (a rewind to before the archive), the archived originals are
 *  expected back and fold recovery has to look for them again. */
export function carriesDshArchive(sessionId: string, msgs: readonly CoreMessage[]): boolean {
    return leadingCheckpoint(sessionId, msgs) !== null;
}

type DshArchivePlan =
    | { ok: true; anchorCallId: string; text: string; blocks: string[]; tokens: number }
    /** `at`: the unfolded message that stopped the archive, if one did, and why. */
    | { ok: false; reason: "no-view" | "nothing-folded" | "no-safe-cut"; at?: string };

/** Plan an archive from the last request this session made.
 *
 *  Walks that request in order and extends the archive over everything the
 *  model no longer sees as an original: folded messages, messages the pipeline
 *  hides, dsh's system prompt and runtime context (dsh sends both again after
 *  a compaction), an earlier checkpoint. Few enough messages left between two
 *  folds are copied word for word. Folds overlap and nest freely, so one may
 *  reach past the cut: it is not part of the checkpoint and goes on folding
 *  the messages that stay. The cut is always right after a tool result
 *  with no open tool call, because the tool call id is the one name both dsh
 *  and this process have for that place. */
export function planDshArchive(session: Session): DshArchivePlan {
    const view = session.transient?.pluginMessages;
    if (!view || view.original.length === 0 || view.processed.length === 0) return { ok: false, reason: "no-view" };
    const active = session.state.blocks.filter((b) => b.active);
    if (active.length === 0) return { ok: false, reason: "nothing-folded" };
    const original = view.original;
    const blocksOf = new Map<string, (typeof active)[number][]>();
    for (const b of active) for (const id of b.effectiveMessageIds) blocksOf.set(id, [...(blocksOf.get(id) ?? []), b]);
    const lastIndex = new Map<string, number>();
    const callUses = new Map<string, number>();
    original.forEach((m, i) => {
        for (const b of blocksOf.get(m.id) ?? []) lastIndex.set(b.blockId, i);
        if (m.contentType === "tool-result" && m.toolCallId) callUses.set(m.toolCallId, (callUses.get(m.toolCallId) ?? 0) + 1);
    });
    const visible = new Set(view.processed.map((m) => m.id));
    // Index of the result each call waits for. A call nobody answered (a turn
    // that was cut off) has none and holds nothing back.
    const answeredAt = new Map<number, number>();
    const nextResult = new Map<string, number>();
    for (let i = original.length - 1; i >= 0; i--) {
        const m = original[i]!;
        if (!m.toolCallId) continue;
        if (m.contentType === "tool-result") nextResult.set(m.toolCallId, i);
        else if (m.contentType === "tool-call") {
            const at = nextResult.get(m.toolCallId);
            if (at !== undefined) answeredAt.set(i, at);
            nextResult.delete(m.toolCallId);
        }
    }

    /** `last`: where the fold a piece summarises ends; copies have none. */
    const pieces: { text: string; last?: number }[] = [];
    const folds = new Map<string, number>();
    const earlierBlocks: string[] = [];
    let pairedUntil = -1;
    let rawChars = 0;
    let rawPending = false;
    let cutSinceFold = false;
    let firstEnd = Infinity;
    let stoppedAt: string | undefined;
    let best: { index: number; callId: string; pieces: number } | null = null;
    for (let i = 0; i < original.length; i++) {
        const m = original[i]!;
        pairedUntil = Math.max(pairedUntil, answeredAt.get(i) ?? -1);
        const covering = blocksOf.get(m.id);
        if (covering) {
            for (const block of covering) {
                if (folds.has(block.blockId)) continue;
                const last = lastIndex.get(block.blockId)!;
                folds.set(block.blockId, last);
                firstEnd = Math.min(firstEnd, last);
                pieces.push({ text: `[${block.blockId}] ${renderForgedSummary(block)}`, last });
            }
            rawPending = false;
            cutSinceFold = false;
        } else if (visible.has(m.id) && m.contentType !== "reasoning" && m.role !== "system" && m.role !== ("developer" as CoreMessage["role"]) && dshRuntimeContextPath(m) === undefined) {
            const text = m.text ?? "";
            const earlier = m.role === "user" && m.contentType === "text" ? parseCheckpoint(text, session.id) : null;
            if (earlier) {
                earlierBlocks.push(...earlier.blockIds.filter((id) => !earlierBlocks.includes(id)));
                if (earlier.body !== "") pieces.push({ text: earlier.body });
            } else {
                if (text.trim() === "" && m.contentType === "text") continue;
                rawChars += text.length;
                const ref = session.state.messageRefs.byRaw[m.id];
                const image = IMAGE_HINT_RE.test(text);
                if (image || rawChars > RAW_COPY_MAX_CHARS) {
                    stoppedAt = `${ref ?? "?"} (${i + 1} of ${original.length}: ${image ? "unfolded image" : "too much unfolded text"})`;
                    break;
                }
                const what = m.contentType === "text" ? m.role : `${m.contentType}${m.toolName ? ` ${m.toolName}` : ""}`;
                pieces.push({ text: `[${ref ? `${ref} ` : ""}${what}]\n${text}` });
                rawPending = true;
            }
        }
        // After a fold, the first possible cut is enough: going on would only copy the live tail.
        if ((rawPending && cutSinceFold) || pairedUntil > i || firstEnd > i) continue;
        if (m.contentType !== "tool-result" || !m.toolCallId || callUses.get(m.toolCallId) !== 1) continue;
        best = { index: i, callId: m.toolCallId, pieces: pieces.length };
        cutSinceFold = true;
    }
    if (best === null) return { ok: false, reason: "no-safe-cut", ...(stoppedAt === undefined ? {} : { at: stoppedAt }) };
    const cut = best.index;
    const archived = [...earlierBlocks, ...[...folds].filter(([id, last]) => last <= cut && !earlierBlocks.includes(id)).map(([id]) => id)];
    const inBlocks = new Set(session.state.blocks.filter((b) => archived.includes(b.blockId)).flatMap((b) => b.effectiveMessageIds));
    const plan: Omit<DshArchive, "at"> & { after: string[]; anchorCallId: string } = {
        anchorCallId: best.callId,
        blocks: archived,
        extra: original.slice(0, cut + 1).map((m) => m.id).filter((id) => !inBlocks.has(id)),
        after: leadingCheckpoint(session.id, original)?.blockIds ?? [],
    };
    session.metadata[DSH_ARCHIVE_PLAN_KEY] = plan;
    markDirty(session);
    const seq = Object.keys(session.state.messageRefs.byRaw).length;
    const header = `${SNAPSHOT_TAG_PREFIX}conv="${session.id}" seq="${seq}" blocks="${archived.join("+")}" />`;
    return { ok: true, anchorCallId: best.callId, text: [header, ...pieces.slice(0, best.pieces).filter((p) => (p.last ?? -1) <= cut).map((p) => p.text)].join("\n\n"), blocks: archived, tokens: original.slice(0, cut + 1).reduce((sum, m) => sum + countMessageTokens(m), 0) };
}

/** Call right after planDshArchive, under the same lock, and save before the
 *  plan is given away: from then on dsh stops sending everything up to the
 *  anchor. A save takes in the messages the session holds, and between turns
 *  that can be less than the last request carried (the folded view, or only the
 *  newest messages), so this puts the whole request back. Returns the ids of
 *  the messages the archive takes off the wire, or null when the anchor is not
 *  in the last request: then nobody can tell what would go. */
export function holdArchivedOriginals(session: Session, anchorCallId: string): string[] | null {
    const view = session.transient?.pluginMessages;
    const cut = view?.original.findIndex((m) => m.contentType === "tool-result" && m.toolCallId === anchorCallId) ?? -1;
    if (!view || cut === -1) return null;
    // A later request that got no answer is not in the view: what it withdrew must stay withdrawn.
    if (session.inFlight === 0 && view.snapshot === session.transient?.snapshots) {
        session.lastMessages = view.original;
        session.lastMessagesFolded = false;
    }
    return view.original.slice(0, cut + 1).map((m) => m.id);
}

const REPEAT_ID_RE = /^(h_[0-9a-f]{16})(?:_(\d+))?(#.*)?$/;
const counters = new WeakMap<Session, { key: string; next: Map<string, number> }>();

/** Give messages that repeat archived text the ids they had, or would have
 *  had, with the archived originals still in front of them. */
function continueRepeatCounters<T extends CoreMessage>(session: Session, archives: readonly DshArchive[], msgs: T[]): T[] {
    const key = archives.map((a) => a.at).join();
    let cached = counters.get(session);
    if (cached?.key !== key) {
        const next = new Map<string, number>();
        const count = (id: string): void => {
            const m = REPEAT_ID_RE.exec(id);
            if (m) next.set(m[1]!, Math.max(next.get(m[1]!) ?? 0, Number(m[2] ?? 0) + 1));
        };
        const byId = new Map(session.state.blocks.map((b) => [b.blockId, b]));
        for (const id of withMerged(archives.flatMap((a) => a.blocks), byId)) byId.get(id)?.effectiveMessageIds.forEach(count);
        for (const a of archives) a.extra.forEach(count);
        cached = { key, next };
        counters.set(session, cached);
    }
    const next = cached.next;
    let changed = false;
    const out = msgs.map((msg) => {
        const m = REPEAT_ID_RE.exec(msg.id);
        const skip = m ? next.get(m[1]!) : undefined;
        if (!m || skip === undefined) return msg;
        changed = true;
        return { ...msg, id: `${m[1]}_${Number(m[2] ?? 0) + skip}${m[3] ?? ""}` };
    });
    return changed ? out : msgs;
}

/** Recognise a checkpoint of this session at the head of a resent history and
 *  keep its ledger: the listed blocks stop rendering (the checkpoint carries
 *  their summaries) and are remembered as archived. Runs on the converted
 *  messages, before anything uses their ids. `landed` is true on the request
 *  that lands an archive.
 *
 *  Anything that does not match (another session's header, an unknown block,
 *  the originals still on the wire) is left to the existing paths. */
export function landDshArchive<T extends CoreMessage>(session: Session, msgs: T[], log: (level: string, msg: string) => void): { msgs: T[]; landed: boolean } {
    const unchanged = { msgs, landed: false };
    const found = leadingCheckpoint(session.id, msgs);
    if (!found || found.blockIds.length === 0) return unchanged;
    const byId = new Map(session.state.blocks.map((b) => [b.blockId, b]));
    let archives = archivesOf(session.metadata);
    const known = archives.findLastIndex((a) => sameBlocks(a.blocks, found.blockIds));
    if (known !== -1 && !found.blockIds.some((id) => byId.get(id)?.active)) {
        return { msgs: continueRepeatCounters(session, archives.slice(0, known + 1), msgs), landed: false };
    }
    const plan = session.metadata[DSH_ARCHIVE_PLAN_KEY] as { blocks?: unknown; extra?: unknown; after?: unknown; anchorCallId?: unknown } | undefined;
    const planned = plan !== undefined && sameBlocks(strings(plan.blocks), found.blockIds);
    if (planned && typeof plan.anchorCallId === "string") {
        // The anchor is the last original the archive takes away, and its call id
        // is never used again. Message ids cannot tell: messages that repeat
        // archived text (receipts, "ok") get the archived ids until the counters
        // are continued, and in a small block they are easily the majority.
        if (found.blockIds.some((id) => !byId.has(id)) || msgs.some((m) => m.toolCallId === plan.anchorCallId)) return unchanged;
    } else {
        // The odd message that repeats archived text shares its id; a history that
        // still carries most of a block still carries the originals.
        const onWire = new Set(msgs.map((m) => m.id));
        for (const id of found.blockIds) {
            const covered = byId.get(id)?.effectiveMessageIds;
            if (!covered || covered.filter((mid) => onWire.has(mid)).length * 2 > covered.length) return unchanged;
        }
    }
    if (known !== -1) {
        archives = archives.slice(0, known + 1);
    } else {
        // After a rewind, archives later than the one the plan started from are gone.
        if (planned) archives = archives.slice(0, archives.findLastIndex((a) => sameBlocks(a.blocks, strings(plan.after))) + 1);
        archives = [...archives, { at: Date.now(), blocks: found.blockIds, extra: planned ? strings(plan.extra) : [] }];
    }
    for (const id of found.blockIds) byId.get(id)!.active = false;
    session.metadata[DSH_ARCHIVES_KEY] = archives;
    delete session.metadata[DSH_ARCHIVE_PLAN_KEY];
    session.metadata.dshAuthoredCheckpointLanded = true;
    markDirty(session);
    log("info", `[${session.id}] dsh archive landed: ${found.blockIds.length} block(s) (${found.blockIds.join(", ")}) left the wire; fold ledger kept, originals stay searchable`);
    return { msgs: continueRepeatCounters(session, archives, msgs), landed: true };
}
