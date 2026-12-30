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
 *    With `legacy` / `shadow` storage such a build loads the session without
 *    the originals; the next start of this version finds them again.
 *  - Reading is lazy. Most reads of an envelope want its counters or its
 *    metadata, and one of them happens on every save.
 *  - An original that cannot be found leaves its block without content, which
 *    every reader already handles; the summary is unaffected.
 */
import { createHash } from "node:crypto";
import type { BlockContent } from "./session.js";

export const BLOCK_COMPANION_SUFFIX = ".blocks.jsonl";
/** Smaller blocks stay inline: a reference would save next to nothing. */
const MIN_SPLIT_CHARS = 2048;
const REFS_KEY = "blockOriginals";

/** `h` names the payload; `n` is its length, so a size budget (#2803) can count
 *  the text without reading it. */
type BlockRef = { h: string; n: number };
type BlockRecord = { metadata?: Record<string, unknown>; blockContents: Record<string, BlockContent> };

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

/** Swap block contents for references. `texts` maps hash → payload. */
export function splitRecordBlocks<T extends BlockRecord>(record: T): { record: T; texts: Map<string, string> } {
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
    if (texts.size === 0) return { record, texts };
    return { record: { ...record, blockContents: inline, metadata: { ...record.metadata, [REFS_KEY]: refs } }, texts };
}

/** Undo splitRecordBlocks on a record just parsed from disk: `blockContents`
 *  becomes a property that calls `load` when something first reads it. Content
 *  written inline wins over a reference, because only an older build that took
 *  over the session in between writes both. Returns the length of the text left
 *  outside, for the decoded-size budgets. */
export function joinRecordBlocks(record: BlockRecord, load: (refs: ReadonlyMap<string, BlockRef>) => ReadonlyMap<string, BlockContent>): number {
    const inline = record.blockContents ?? {};
    const refs = takeBlockRefs(record);
    for (const [id, content] of Object.entries(inline)) {
        if (content?.full !== undefined) refs.delete(id);
    }
    if (refs.size === 0) return 0;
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
    let chars = 0;
    for (const { n } of refs.values()) chars += n;
    return chars;
}
