/**
 * Image bytes of a session envelope, kept in one append-only file beside it.
 *
 * Every save rewrites the whole `<session>.json`. With images in the retained
 * tail that meant re-writing every picture on every save, usually twice (once
 * in `imageBase64`, once inside the raw wire part). On disk the envelope now
 * carries `{$media: <sha256>}` references instead, plus the list `mediaRefs`,
 * and the bytes are appended ONCE to `<session>.media.jsonl`.
 *
 * Rules that keep this safe:
 *  - Bytes land (append + fsync) before the envelope that refers to them. If
 *    the append fails, the caller writes the images inline, as before.
 *  - Reading is by content: a line whose bytes do not match its hash (torn
 *    tail, disk damage) counts as absent.
 *  - Only hashes listed in `mediaRefs` are substituted, so message text that
 *    merely looks like a reference is left alone.
 *  - Envelopes without `mediaRefs` (every older file) are read untouched.
 *  - Lines from before an encryption key was set are encrypted by the next
 *    save, as the envelope itself is. Whenever the file is rewritten, a line
 *    that cannot be read (written with another key, damaged) is carried over.
 *
 * The reference spelling is the one the unified index already uses
 * (storage/identity.ts), so an older build that imports such an envelope still
 * resolves the images its index knows.
 *
 * MediaCompanion itself knows nothing about images; the originals of folded
 * blocks use it for a file of their own (src/block-companion.ts).
 */
import { createHash } from "node:crypto";
import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { StateStoreCodec } from "acp-kernel/persist";
import { ENCRYPT_MAGIC } from "./encrypt.js";

export const MEDIA_COMPANION_SUFFIX = ".media.jsonl";
/** Smaller payloads stay inline: a reference would save next to nothing. */
const MIN_SPLIT_CHARS = 2048;
/** Rewrite the companion once this much of it is unreferenced (and it is the
 *  larger half). Low enough to bound disk use, high enough to stay rare. */
const COMPACT_MIN_DEAD_CHARS = 8 * 1024 * 1024;
const DATA_URL_HEAD_RE = /^data:[^,]{0,200};base64,/;
const DATA_URL_REF_RE = /^(data:[^,]{0,200};base64,)\{\$media:([0-9a-f]{64})\}$/;
const MEDIA_FIELDS = ["messages", "pluginSnapshot"] as const;
const MISSING_NOTE = "[image data missing from the saved session]";

type MediaRecord = { messages?: unknown; pluginSnapshot?: unknown; mediaRefs?: unknown };

function sha256(bytes: string): string {
    return createHash("sha256").update(bytes, "utf8").digest("hex");
}

/** `<dir>/<name>.json` and its `.fb.json` spill share one companion. */
export function mediaCompanionFor(envelopeFile: string): string {
    return companionFor(envelopeFile, MEDIA_COMPANION_SUFFIX);
}

export function companionFor(envelopeFile: string, suffix: string): string {
    return envelopeFile.replace(/(\.fb)?\.json$/, "") + suffix;
}

/** Copy-on-write walk: returns the SAME object when nothing below changed, so
 *  the live session's messages are never modified. */
function mapStrings(value: unknown, key: string, fn: (s: string, key: string) => unknown): unknown {
    if (typeof value === "string") return fn(value, key);
    if (Array.isArray(value)) {
        let out: unknown[] | undefined;
        for (let i = 0; i < value.length; i++) {
            const next = mapStrings(value[i], "", fn);
            if (next !== value[i]) (out ??= value.slice())[i] = next;
        }
        return out ?? value;
    }
    if (value !== null && typeof value === "object") {
        const src = value as Record<string, unknown>;
        let out: Record<string, unknown> | undefined;
        for (const k of Object.keys(src)) {
            const next = mapStrings(src[k], k, fn);
            if (next !== src[k]) (out ??= { ...src })[k] = next;
        }
        return out ?? value;
    }
    return value;
}

/** Swap image payloads for references. `media` maps hash → bytes. */
export function splitRecordMedia<T extends object>(record: T): { record: T; media: Map<string, string> } {
    const media = new Map<string, string>();
    const take = (bytes: string): string => {
        const hash = sha256(bytes);
        media.set(hash, bytes);
        return hash;
    };
    const src = record as MediaRecord;
    const out: MediaRecord = { ...src };
    for (const field of MEDIA_FIELDS) {
        if (src[field] === undefined) continue;
        out[field] = mapStrings(src[field], "", (s, key) => {
            if (s.length < MIN_SPLIT_CHARS) return s;
            const head = DATA_URL_HEAD_RE.exec(s)?.[0];
            if (head !== undefined) return `${head}{$media:${take(s.slice(head.length))}}`;
            // imageBase64: the shared sidecar. data: Gemini inlineData and
            // Anthropic image sources. Any string is reversible here.
            return key === "imageBase64" || key === "data" ? { $media: take(s) } : s;
        });
    }
    if (media.size === 0) return { record, media };
    out.mediaRefs = [...media.keys()];
    return { record: out as T, media };
}

export function recordMediaRefs(record: unknown): string[] {
    const refs = (record as MediaRecord | null | undefined)?.mediaRefs;
    return Array.isArray(refs) ? refs.filter((r): r is string => typeof r === "string") : [];
}

/** Put the bytes back, in place, on a record just parsed from disk. Returns
 *  the hashes that could not be found. A message that lost its image keeps its
 *  text and says so; the broken image fields go, because a reference sent
 *  upstream as if it were an image would be refused. */
export function joinRecordMedia(record: object, media: ReadonlyMap<string, string>): string[] {
    const rec = record as MediaRecord;
    const refs = new Set(recordMediaRefs(rec));
    delete rec.mediaRefs;
    if (refs.size === 0) return [];
    const missing = new Set<string>();
    const resolve = (hash: string): string | undefined => {
        const bytes = media.get(hash);
        if (bytes === undefined) missing.add(hash);
        return bytes;
    };
    const join = (value: unknown): unknown => {
        if (typeof value === "string") {
            // References are short; skip the regex on long texts.
            const m = value.length < 400 && value.startsWith("data:") ? DATA_URL_REF_RE.exec(value) : null;
            if (!m || !refs.has(m[2]!)) return value;
            const bytes = resolve(m[2]!);
            return bytes === undefined ? value : m[1]! + bytes;
        }
        if (value === null || typeof value !== "object") return value;
        if (Array.isArray(value)) {
            for (let i = 0; i < value.length; i++) value[i] = join(value[i]);
            return value;
        }
        const obj = value as Record<string, unknown>;
        const keys = Object.keys(obj);
        const hash = obj.$media;
        if (keys.length === 1 && typeof hash === "string" && refs.has(hash)) return resolve(hash) ?? value;
        for (const k of keys) obj[k] = join(obj[k]);
        return obj;
    };
    for (const field of MEDIA_FIELDS) {
        const list = rec[field];
        if (!Array.isArray(list)) continue;
        for (const message of list as unknown[]) {
            if (message === null || typeof message !== "object") continue;
            const m = message as Record<string, unknown>;
            let lost = false;
            for (const k of Object.keys(m)) {
                const before = missing.size;
                const absentBefore = new Set(missing);
                m[k] = join(m[k]);
                // `missing` is a set: a second field naming the same lost image
                // adds nothing, so look at the field itself as well.
                if (missing.size > before || (absentBefore.size > 0 && namesAny(m[k], absentBefore))) {
                    delete m[k];
                    lost = true;
                }
            }
            if (lost) {
                delete m.imagePart;
                delete m.imageMediaType;
                m.text = typeof m.text === "string" && m.text.length > 0 ? `${m.text}\n${MISSING_NOTE}` : MISSING_NOTE;
            }
        }
    }
    return [...missing];
}

function namesAny(value: unknown, hashes: ReadonlySet<string>): boolean {
    let hit = false;
    mapStrings(value, "", (s, key) => {
        if (key === "$media" ? hashes.has(s) : hashes.has(DATA_URL_REF_RE.exec(s.slice(0, 400))?.[2] ?? "")) hit = true;
        return s;
    });
    return hit;
}

type Known = { size: number; mtimeMs: number; ino: number; chars: Map<string, number>; plain: boolean };
/** `unread`: the lines that yield no payload. `plain`: some line is not
 *  encrypted. */
type Contents = { payloads: Map<string, string>; unread: string[]; plain: boolean };

/** By its header: a compressed line does not look like JSON either. */
function isEncrypted(line: string): boolean {
    return Buffer.from(line.slice(0, 12), "base64").subarray(0, ENCRYPT_MAGIC.length).equals(ENCRYPT_MAGIC);
}

/** Reads and appends companions. Remembers which hashes a file holds, keyed to
 *  the file's stat, so another process touching the file forces a re-read. */
export class MediaCompanion {
    private readonly known = new Map<string, Known>();
    /** Refs of the last two envelopes built per file. After an envelope lands,
     *  the one on disk is always among them. */
    private readonly recent = new Map<string, Set<string>[]>();
    private readonly encrypts: boolean;

    constructor(private readonly codec: StateStoreCodec | undefined, private readonly readCodec: StateStoreCodec) {
        this.encrypts = isEncrypted(this.encode("{}"));
    }

    /** Make sure every payload is durable in `file`, and nothing in it is left
     *  unencrypted once there is a key. Throws on failure. `alsoNamed`: hashes
     *  the envelope refers to without having the payload. */
    store(file: string, media: ReadonlyMap<string, string>, alsoNamed: readonly string[] = []): void {
        // Also without payloads: what an earlier save left behind is still text.
        if (this.encrypts && this.look(file)?.plain) {
            const { payloads, unread } = this.scan(file);
            this.rewrite(file, payloads, unread);
        }
        if (media.size === 0) return;
        const have = this.look(file)?.chars ?? new Map<string, number>();
        const lines: string[] = [];
        for (const [hash, bytes] of media) {
            if (!have.has(hash)) lines.push(this.encodeLine(hash, bytes));
        }
        const previous = this.recent.get(file)?.at(-1);
        this.recent.set(file, [...(previous ? [previous] : []), new Set([...media.keys(), ...alsoNamed])]);
        if (lines.length === 0) return;
        mkdirSync(path.dirname(file), { recursive: true });
        const fd = openSync(file, "a", 0o600);
        try {
            // The leading newline closes a line a crash may have cut short.
            writeFileSync(fd, `\n${lines.join("\n")}\n`);
            fsyncSync(fd);
        } catch (err) {
            this.known.delete(file);
            throw err;
        } finally {
            closeSync(fd);
        }
        const chars = new Map(have);
        for (const [hash, bytes] of media) chars.set(hash, bytes.length);
        this.remember(file, chars, !this.encrypts);
    }

    /** Payloads held by `file`; empty when it does not exist. */
    read(file: string): Map<string, string> {
        return this.scan(file).payloads;
    }

    private scan(file: string): Contents {
        const out: Contents = { payloads: new Map(), unread: [], plain: false };
        let text: string;
        try {
            text = readFileSync(file, "utf8");
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
            throw err;
        }
        for (const line of text.split("\n")) {
            if (line.length === 0) continue;
            if (!isEncrypted(line)) out.plain = true;
            try {
                const json = line.startsWith("{") ? line : this.readCodec.decode(Buffer.from(line, "base64"));
                const { h, b } = JSON.parse(json) as { h?: unknown; b?: unknown };
                if (typeof h === "string" && typeof b === "string" && sha256(b) === h) {
                    out.payloads.set(h, b);
                    continue;
                }
            } catch (err) {
                // Out of memory is not damage: calling the payload absent here
                // would let the next save drop the reference to it.
                if (err instanceof RangeError) throw err;
            }
            // Torn or damaged line: its payload counts as absent.
            out.unread.push(line);
        }
        return out;
    }

    /** Replace `file` in one step. Throws on failure; the old file stays. */
    private rewrite(file: string, payloads: ReadonlyMap<string, string>, unread: readonly string[]): void {
        const lines = [
            ...unread.map((line) => (this.encrypts && !isEncrypted(line) ? this.encode(line) : line)),
            ...[...payloads].map(([hash, bytes]) => this.encodeLine(hash, bytes)),
        ];
        const tmp = path.join(path.dirname(file), `.tmp-${path.basename(file)}-${process.pid}`);
        this.known.delete(file);
        try {
            const fd = openSync(tmp, "w", 0o600);
            try {
                writeFileSync(fd, lines.map((line) => `${line}\n`).join(""));
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(tmp, file);
        } catch (err) {
            rmSync(tmp, { force: true });
            throw err;
        }
        this.remember(file, new Map([...payloads].map(([hash, bytes]) => [hash, bytes.length])), !this.encrypts);
    }

    /** Call after an envelope landed: drops payloads no envelope needs once
     *  they outweigh the rest. Best effort; the old file stays on failure. */
    compact(file: string): void {
        const have = this.known.get(file);
        const live = new Set((this.recent.get(file) ?? []).flatMap((s) => [...s]));
        if (!have || live.size === 0) return;
        let liveChars = 0;
        let deadChars = 0;
        for (const [hash, chars] of have.chars) {
            if (live.has(hash)) liveChars += chars;
            else deadChars += chars;
        }
        if (deadChars < COMPACT_MIN_DEAD_CHARS || deadChars < liveChars) return;
        // A session file set aside as `.corrupt-*` (persist.ts) refers to
        // payloads this process no longer counts as live.
        const base = `${path.basename(file).replace(/\.[a-z]+\.jsonl$/, "")}.`;
        try {
            if (readdirSync(path.dirname(file)).some((name) => name.startsWith(base) && name.includes(".corrupt-"))) return;
        } catch {
            return;
        }
        try {
            const { payloads, unread } = this.scan(file);
            this.rewrite(file, new Map([...payloads].filter(([hash]) => live.has(hash))), unread);
        } catch {
            this.known.delete(file);
        }
    }

    forget(file: string): void {
        this.known.delete(file);
        this.recent.delete(file);
    }

    private encodeLine(hash: string, bytes: string): string {
        return this.encode(JSON.stringify({ h: hash, b: bytes }));
    }

    private encode(text: string): string {
        const coded = this.codec?.encode(text);
        // A codec may decline to frame a body; unframed JSON stays readable.
        if (coded === undefined || typeof coded === "string" || coded[0] === 0x7b) return text;
        return coded.toString("base64");
    }

    /** What `file` holds; undefined when it does not exist. */
    private look(file: string): Known | undefined {
        const known = this.known.get(file);
        const st = statSync(file, { throwIfNoEntry: false });
        if (!st) return undefined;
        if (known && known.size === st.size && known.mtimeMs === st.mtimeMs && known.ino === st.ino) return known;
        const { payloads, plain } = this.scan(file);
        return this.remember(file, new Map([...payloads].map(([hash, bytes]) => [hash, bytes.length])), plain);
    }

    private remember(file: string, chars: Map<string, number>, plain: boolean): Known {
        const st = statSync(file);
        const known = { size: st.size, mtimeMs: st.mtimeMs, ino: st.ino, chars, plain };
        this.known.set(file, known);
        return known;
    }
}
