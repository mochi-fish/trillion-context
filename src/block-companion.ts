/**
 * Originals of folded blocks, kept in one append-only file beside the session
 * envelope, the way its images are (src/media-companion.ts, issue 26).
 *
 * A fold captures the full text it covers once and never changes it, yet every
 * save rewrote all of it with the rest of `<session>.json`: 60 % of the file at
 * 10,000 messages, on every turn. Each block's content now goes ONCE into
 * `<session>.blocks.jsonl`. The envelope keeps an empty entry for the block, so
 * the order of the blocks survives, and `metadata.blockOriginals` names the
 * payload by hash.
 *
 * On top of the companion's own rules (bytes first, read by content, inline on
 * failure):
 *  - The references sit in `metadata` because an older build copies metadata
 *    through its own saves untouched, while it drops fields it does not know.
 *    Where it has no index to read (`legacy` / `shadow` storage, or an
 *    encryption key) such a build loads the session without the originals; the
 *    next start of this version finds them again.
 *  - Reading is lazy. Most reads of an envelope want its counters or its
 *    metadata, and one of them happens on every save.
 *  - An original that cannot be found leaves its block without content, which
 *    every reader already handles; the summary is unaffected. Its reference
 *    stays in the envelope (`openBlockRefs`): the file may only be locked, or
 *    still be on its way from another machine.
 */
import { createHash } from "node:crypto";
import type { CompressionState } from "acp-kernel";
import { blockContentSnapshot, type BlockContent } from "./session.js";

export const BLOCK_COMPANION_SUFFIX = ".blocks.jsonl";
/** Smaller blocks stay inline: a reference would save next to nothing. */
const MIN_SPLIT_CHARS = 2048;
const REFS_KEY = "blockOriginals";

/** `h` names the payload; `n` is its length, so a size budget (#2803) can count
 *  the text without reading it. */
export type BlockRef = { h: string; n: number };
type BlockRecord = { metadata?: Record<string, unknown>; blockContents: Record<string, BlockContent>; state: CompressionState };

/** Does a record have the block's text itself? The stand-in the index keeps for
 *  a block that never had any (completeBlockContents) does not count. */
function hasOriginal(contents: Record<string, BlockContent>, block: { blockId: string; summary?: string }): boolean {
    return contents[block.blockId]?.full !== undefined && blockContentSnapshot({ get: (id) => contents[id] }, block) !== undefined;
}

/** What the envelopes of one session named, by block (`bornAs`). */
export type NamedOriginals = Map<string, { ref: BlockRef; savedAt: number }>;

/** Ids start over when a session is reset, and the new b1 must not get the old
 *  one's text. */
function bornAs(block: { blockId: string; createdAt: number }): string {
    return `${block.blockId}@${block.createdAt}`;
}

/** Add what one envelope names. Nothing is dropped: after a change of upstream
 *  a session has an older file as well, and that one being read last must not
 *  undo what the current one named. For a block both name, the later save
 *  counts. */
export function nameOriginals(named: NamedOriginals, record: { savedAt: number; state: CompressionState }, refs: ReadonlyMap<string, BlockRef>): void {
    for (const block of record.state.blocks) {
        const ref = refs.get(block.blockId);
        const known = named.get(bornAs(block));
        if (ref && !(known && known.savedAt > record.savedAt)) named.set(bornAs(block), { ref, savedAt: record.savedAt });
    }
}

/** The references of blocks a session still has but whose text is not in
 *  `contents`. */
export function openBlockRefs(state: CompressionState, contents: Record<string, BlockContent>, named: NamedOriginals): Map<string, BlockRef> {
    const open = new Map<string, BlockRef>();
    for (const block of state.blocks) {
        const known = named.get(bornAs(block));
        if (known && !hasOriginal(contents, block)) open.set(block.blockId, known.ref);
    }
    return open;
}

function blockRefs(metadata: Record<string, unknown> | undefined): Map<string, BlockRef> {
    const out = new Map<string, BlockRef>();
    const refs = metadata?.[REFS_KEY];
    if (refs === null || typeof refs !== "object") return out;
    for (const [id, ref] of Object.entries(refs)) {
        const { h, n } = (ref ?? {}) as Partial<BlockRef>;
        if (typeof h === "string" && typeof n === "number") out.set(id, { h, n });
    }
    return out;
}

/** The references of a record as read from disk, removed from its metadata: a
 *  session in memory never carries them. */
export function takeBlockRefs(record: { metadata?: Record<string, unknown> }): Map<string, BlockRef> {
    const refs = blockRefs(record.metadata);
    if (record.metadata) delete record.metadata[REFS_KEY];
    return refs;
}

/** Swap block contents for references. `texts` maps hash → payload; `whole` is
 *  the record to write when they cannot be stored. Both carry `open`, the
 *  references whose text the session does not have. */
export function splitRecordBlocks<T extends BlockRecord>(record: T, open: ReadonlyMap<string, BlockRef> = new Map()): { record: T; texts: Map<string, string>; whole: T } {
    const texts = new Map<string, string>();
    const refs: Record<string, BlockRef> = {};
    const inline: Record<string, BlockContent | object> = {};
    for (const [id, content] of Object.entries(record.blockContents)) {
        const text = JSON.stringify(content);
        if (text.length < MIN_SPLIT_CHARS) {
            inline[id] = content;
            continue;
        }
        const h = createHash("sha256").update(text, "utf8").digest("hex");
        texts.set(h, text);
        refs[id] = { h, n: text.length };
        inline[id] = {};
    }
    if (texts.size === 0 && open.size === 0) return { record, texts, whole: record };
    const empty = Object.fromEntries([...open.keys()].map((id) => [id, {}]));
    const naming = (contents: Record<string, BlockContent | object>, own: Record<string, BlockRef>): T =>
        ({ ...record, blockContents: { ...contents, ...empty }, metadata: { ...record.metadata, [REFS_KEY]: { ...own, ...Object.fromEntries(open) } } });
    return { record: naming(inline, refs), texts, whole: open.size === 0 ? record : naming(record.blockContents, {}) };
}

/** Undo splitRecordBlocks on a record just parsed from disk: `blockContents`
 *  becomes a property that calls `load` when something first reads it. Content
 *  written inline wins over a reference, because only an older build that took
 *  over the session in between writes both. Returns the references that are
 *  left. */
export function joinRecordBlocks(record: BlockRecord, load: (refs: ReadonlyMap<string, BlockRef>) => ReadonlyMap<string, BlockContent>): ReadonlyMap<string, BlockRef> {
    const inline = record.blockContents ?? {};
    const refs = takeBlockRefs(record);
    if (refs.size === 0) return refs;
    const blocks = new Map(record.state.blocks.map((b) => [b.blockId, b]));
    for (const id of refs.keys()) {
        if (hasOriginal(inline, blocks.get(id) ?? { blockId: id })) refs.delete(id);
    }
    if (refs.size === 0) return refs;
    let joined: Record<string, BlockContent> | undefined;
    Object.defineProperty(record, "blockContents", {
        enumerable: true,
        configurable: true,
        get(): Record<string, BlockContent> {
            if (joined) return joined;
            const found = load(refs);
            const all: Record<string, BlockContent> = {};
            for (const id of new Set([...Object.keys(inline), ...refs.keys()])) {
                const content = refs.has(id) ? found.get(id) : inline[id];
                if (content !== undefined) all[id] = content;
            }
            return (joined = all);
        },
        set(value: Record<string, BlockContent>) {
            joined = value;
        },
    });
    return refs;
}
