import {
    blockDocs,
    collectBlockContent,
    markBlockRestoredInline,
    matchToolMessagePattern,
    parseBoundary,
    retrieveByRef,
    retrievedMessageId,
    searchBlocks,
    toolPathOf,
    type CompressionBlock,
    type CompressionCore,
    type CompressionState,
    type Config,
    type CoreMessage,
    type InlineRestoreResult,
    type SearchDoc,
    type SearchResult,
} from "acp-kernel";
import type { TrillionMessage } from "acp-kernel/wire";
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { fishDateNotesTz, fishDateNotesWanted, noteDecompress } from "./fish/date-notes.js";
import { DSH_ARCHIVES_KEY, dshArchivedMessages } from "./dsh-archive.js";
import { fishOccExt, fishRowSource } from "./fish/store-readers.js";
import { blockOccSpanOf, openOccLookup } from "./fish/occurrence.js";
import { effectiveFishRuntime } from "./fish/runtime-state.js";
import { effectiveSearchV2 } from "./search-v2.js";
import { classifyMessageHeaderReaders, isRowAllowedForAudience, loadReadersLedger, resolveCurrentTurnAudience, resolveRowReaders, type ReadersLedgerIndex, type TurnAudience } from "./fish/audience-filter.js";
import { blockTouchesTombstone, isTombstoneHit, loadTombstones, type TombstoneSet } from "./fish/tombstones.js";
import { dirname, extname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { blockContentSnapshot, markDirty, preCompactionArchiveOf, peekSession, findSessionByCanonicalId, type Session } from "./session.js";
import { getStore } from "./persist.js";
import { stateDir } from "./paths.js";
import { ccrEnabled, contentStoreOf } from "./store.js";
import { safePrefix } from "./text-safe.js";
import { decompressTmpCap as knobDecompressTmpCap } from "./knobs.js";
import { toolFail, toolOk, type ProxyToolResult } from "./proxy-tool-result.js";
import { describeRestorable } from "./image-restore.js";
import { parseHostImageHandle, hostImageNoPathMap, hostImagePathEnv, hostImagePathsOfMessage, hostImagePathsOn, hostImageRestoreFailedText, noteHostImagePaths } from "./host-image-paths.js";

/** Bounded retention for large-decompress temp files. Each decompress with
 *  body > 10000 writes one file under tmpdir(); the reaper unlinks oldest past
 *  TRILLION_DECOMPRESS_TMP_CAP (default 50) and beforeExit cleans all. */
type TrackedTempFile = { path: string; mtimeMs: number };
const trackedTempFiles: TrackedTempFile[] = [];

function getDecompressTmpCap(): number {
    return knobDecompressTmpCap();
}

function reapTempFiles(): void {
    const cap = getDecompressTmpCap();
    while (trackedTempFiles.length > cap) {
        trackedTempFiles.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const oldest = trackedTempFiles.shift();
        if (!oldest) break;
        try {
            unlinkSync(oldest.path);
        } catch {}
    }
}

process.on("beforeExit", () => {
    for (const f of trackedTempFiles) {
        try {
            unlinkSync(f.path);
        } catch {}
    }
    trackedTempFiles.length = 0;
});

/** Shared ctx shape used by both the chat and responses compress loops. */
export type ProxyToolCtx = {
    core: CompressionCore;
    config: Config;
    messages: CoreMessage[];
    /** Unfolded original history. Loop paths hand the folded view as
     *  `messages`; decompress's cache-miss fallback must scan this instead. */
    compressMessages?: CoreMessage[];
    session: Session;
    log: (msg: string) => void;
};

/** #6333: where a toFile export may land. toFile used to
 *  write wherever the proxy process could write — any absolute path, `..`
 *  climbing out of the cwd, a file:// URI, missing parents created, an
 *  existing file silently replaced — a write channel no host-side file policy
 *  sees (the write is done by this process, not by the host's write tool).
 *  Exports are confined to one directory under the state dir. */
export function decompressExportRoot(): string {
    return join(stateDir(), "decompress");
}

/** Path spellings refused outright instead of normalized: device / UNC /
 *  NT-object prefixes, and on Windows a ':' after the drive letter (alternate
 *  data streams, devices), reserved device names and segments ending in a dot
 *  or a space (Windows drops those, so the name checked would not be the name
 *  opened). */
function unsafeToFileForm(p: string): string | undefined {
    if (p.includes("\0")) return "contains a NUL character";
    if (/^[\\/]{2}/.test(p) || /^\\\?\?\\/.test(p)) return "is a UNC, device or NT object path";
    if (process.platform !== "win32") return undefined;
    const rest = /^[A-Za-z]:/.test(p) ? p.slice(2) : p;
    if (rest.includes(":")) return "has a ':' after the drive letter (alternate data stream or device)";
    for (const seg of p.split(/[\\/]/)) {
        if (seg === "" || seg === "." || seg === "..") continue;
        if (/[. ]$/.test(seg)) return `has a path segment ending in a dot or a space ("${seg}")`;
        if (/^(con|prn|aux|nul|conin\$|conout\$|com[0-9]|lpt[0-9])(\.|$)/i.test(seg)) return `names a reserved device ("${seg}")`;
    }
    return undefined;
}

/** `x` lies strictly inside `root` (both absolute and resolved). On Windows
 *  path.relative compares case-insensitively and answers an absolute path when
 *  the drives differ. */
function insideDir(root: string, x: string): boolean {
    const rel = relative(root, x);
    return rel !== "" && rel !== ".." && !rel.startsWith(".." + sep) && !isAbsolute(rel);
}

type ToFileTarget = { resolved: string; root: string } | { refusal: string };

/** #2204 + #6333: classify a toFile target BEFORE touching the filesystem. A
 *  `scheme://` form whose scheme has ≥2 characters is a URI, not a path —
 *  single-letter "schemes" are drive letters, never URIs (`C://x` stays a
 *  path): `file://` resolves via fileURLToPath, every other scheme (host
 *  virtual files, e.g. OMP's `local://`) is refused up front; bili has no
 *  resolver for it and must not mkdir a directory named after its scheme. A
 *  plain name or relative path resolves under the export root; an absolute
 *  path (or the path of a file:// URI) is accepted only inside it. */
function resolveToFileTarget(target: string): ToFileTarget {
    const root = resolvePath(decompressExportRoot());
    const remedy = `pass a file name — it is created under ${root} (an absolute path or file:// URI is accepted only inside that directory) — or omit toFile to restore inline`;
    let p = target;
    const uri = target.match(/^([a-zA-Z][a-zA-Z0-9+.\-]*):\/\//);
    if (uri && uri[1]!.length >= 2) {
        const scheme = uri[1]!.toLowerCase();
        if (scheme !== "file") return { refusal: `unsupported virtual URI scheme "${scheme}" in toFile "${target}" — trillion writes to the local filesystem only; ${remedy}` };
        try {
            p = fileURLToPath(new URL(target));
        } catch (e) {
            return { refusal: `malformed file:// URI "${target}" (${String(e)})` };
        }
    }
    const bad = unsafeToFileForm(p);
    if (bad !== undefined) return { refusal: `toFile "${target}" ${bad} — ${remedy}` };
    const resolved = isAbsolute(p) ? resolvePath(p) : resolvePath(root, p);
    if (!insideDir(root, resolved)) return { refusal: `toFile "${target}" is outside the export directory ${root} — ${remedy}` };
    return { resolved, root };
}

/** #6333: write one export under the root without following a link out of it
 *  and without replacing anything. The deepest existing ancestor and, after
 *  mkdir, the parent are compared by REAL path (a symlink or junction inside
 *  the root must not lead out of it); the file is created exclusively, and a
 *  name that already exists gets a numbered sibling (`name-1.ext` …) instead
 *  of being overwritten. Returns the path written or a refusal; I/O errors
 *  throw (the caller turns them into the #2204 failure receipt). */
function writeConfinedExport(resolved: string, root: string, body: string): { path: string } | { refusal: string } {
    mkdirSync(root, { recursive: true });
    const rootReal = realpathSync.native(root);
    const within = (p: string): boolean => {
        const real = realpathSync.native(p);
        return relative(rootReal, real) === "" || insideDir(rootReal, real);
    };
    const parent = dirname(resolved);
    let probe = parent;
    while (!existsSync(probe)) {
        const up = dirname(probe);
        if (up === probe) break;
        probe = up;
    }
    const escape = { refusal: `toFile "${resolved}" leads out of the export directory ${root} through a link — pass a plain file name, or omit toFile to restore inline` };
    if (!within(probe)) return escape;
    mkdirSync(parent, { recursive: true });
    if (!within(parent)) return escape;
    const ext = extname(resolved);
    const stem = resolved.slice(0, resolved.length - ext.length);
    for (let i = 0; i < 100; i++) {
        const candidate = i === 0 ? resolved : `${stem}-${i}${ext}`;
        let fd: number;
        try {
            fd = openSync(candidate, "wx", 0o600);
        } catch (e) {
            if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
            throw e;
        }
        try {
            writeFileSync(fd, body, { encoding: "utf8" });
        } finally {
            closeSync(fd);
        }
        return { path: candidate };
    }
    return { refusal: `toFile "${resolved}" and its numbered variants -1 … -99 already exist; existing files are never overwritten — pass another file name, or omit toFile to restore inline` };
}

/** #2204: shared failure receipt for export paths. Starts with "[decompress
 *  FAILED:" so the wire loop's repeat-failure guard (loop/core.ts) and the
 *  plugin-mode success-header detection (plugin.ts) both read it as a failure;
 *  labels the preview as NOT a completed export, keeps the OS reason, and gives
 *  a recoverable retry. */
function exportFailureReceipt(path: string, err: unknown, body: string): ProxyToolResult {
    const preview = safePrefix(body, 4000);
    const scope = preview.length < body.length ? `partial content follows (${preview.length} of ${body.length} chars)` : "full content follows";
    return toolFail(
        `[decompress FAILED: could not write export to ${path}: ${String(err)}]\n` +
        `The export did NOT complete — ${scope}. Retry with a writable filesystem path, or omit toFile to restore inline.\n` +
        preview,
    );
}

/** #1691: honor the documented `toFile` argument. A non-empty string writes the
 *  restore to a file regardless of body size (never inflates context). #6333:
 *  the file lands under decompressExportRoot() — a bare name or relative path
 *  is created there, an absolute path is accepted only inside it, an existing
 *  file is never replaced (a numbered sibling is written and the receipt says
 *  so). An explicit destination is an intentional artifact, so it is
 *  deliberately NOT pushed into trackedTempFiles — the reaper/beforeExit
 *  cleanup must never remove a file asked for by name. Returns null when
 *  toFile was omitted so the caller uses its default; otherwise a
 *  status-carrying result (#2204) — success pointer on write, toolFail receipt
 *  when the target is refused or the write fails. Never a bare string, so no
 *  caller can re-wrap a failure as toolOk. */
function toFilePointer(args: Record<string, unknown>, ctx: ProxyToolCtx, header: string, body: string): ProxyToolResult | null {
    const raw = args.toFile;
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== "string") {
        ctx.log(`[acp-decompress] toFile must be a string (got ${typeof raw}) — using default output`);
        return null;
    }
    const target = raw.trim();
    if (target === "") return null;
    const t = resolveToFileTarget(target);
    if ("refusal" in t) {
        ctx.log(`[acp-decompress] toFile refused before any file operation: ${t.refusal}`);
        return toolFail(`[decompress FAILED: ${t.refusal}]`);
    }
    const resolved = t.resolved;
    try {
        const w = writeConfinedExport(resolved, t.root, body);
        if ("refusal" in w) {
            ctx.log(`[acp-decompress] toFile refused: ${w.refusal}`);
            return toolFail(`[decompress FAILED: ${w.refusal}]`);
        }
        const kept = w.path === resolved ? "" : `\n(${resolved} already existed and was left as it was — existing files are never overwritten.)`;
        return toolOk(`${header}\nContent (${body.length} chars) written to: ${w.path}${kept}\nUse the read tool to access it.`);
    } catch (e) {
        ctx.log(`[acp-decompress] toFile write failed: ${resolved} — ${String(e)}`);
        return exportFailureReceipt(resolved, e, body);
    }
}

/** Resolve a decompress request to a result string, honoring the `full` flag
 *  and the cross-round original-content cache on the session.
 *
 *  STATELESS RETRIEVAL: decompress is copy-paste — the block stays active, the
 *  forwarded view keeps folding, the cache is kept (repeat decompresses are
 *  free), and there is no expand/re-fold cycle. The one exception is the
 *  inline whole-block path, which additionally flags the block restoredInline
 *  so a later compress may refold it in place (#1294 P2 / kernel K2) — a
 *  sidecar flag only; ids and refs never move.
 *
 *  - If the block has cached originals (captured at compress time), use the
 *    cached `one` or `full` view per the flag. This is the cross-round-safe
 *    path: ctx.messages only holds the folded view by the time decompress runs.
 *  - Otherwise fall back to collectBlockContent against the unfolded view
 *    (ctx.compressMessages ?? ctx.messages); if that yields nothing, return
 *    the block summary. */
/** A decompress call asks for a range restore only when at least one range
 *  field carries a non-blank value (#1712). */
function hasRangeArgs(args: Record<string, unknown>): boolean {
    const start = typeof args.startId === "string" ? args.startId.trim() : "";
    const end = typeof args.endId === "string" ? args.endId.trim() : "";
    return start !== "" || end !== "";
}

function sanitizeChildPreviewLine(block: CompressionBlock, ts: TombstoneSet | null): string {
    const rawLines = `${block.topic ? `${block.topic} — ` : ""}${block.summary ?? ""}`
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => l.length > 0 && !l.startsWith("[这一段里有 ") && !l.startsWith("[folded images:") && !l.startsWith("[看图提示："));
    let first = rawLines[0] ?? "(无摘要首行)";
    first = first
        .replace(/(?:\\\\\?\\[^\s"'<>|，。、）)\]】]*|[A-Za-z]:[\\/][^\s"'<>|，。、）)\]】]*|\/(?:[a-z]\/)?(?:Users|home)\/[^\s"'<>|，。、）)\]】]*)/g, "[路径]")
        .replace(/<\/?[A-Za-z][\w:.-]*(?:\s[^<>\n]*)?\/?>/g, " ")
        .replace(/\s+/g, " ")
        .trim();
    if (ts && ts.markers.length > 0 && ts.markers.some((mk) => first.includes(mk))) {
        return "（首行含已撤回内容，已遮罩）";
    }
    return first.length > 96 ? `${safePrefix(first, 94)}……` : first;
}

interface DecompressLeafItem {
    ref: string | null;
    refNum: number | null;
    rawId: string | null;
    text: string;
}

function parseIntArg(v: unknown): number | undefined {
    if (typeof v === "number" && Number.isFinite(v)) return Math.floor(v);
    if (typeof v === "string" && /^\d+$/.test(v.trim())) return Number(v.trim());
    return undefined;
}

/** The messages to read a block's originals from: this request's, preceded by
 *  the ones a dsh archive took off the wire. A block without a snapshot (folded
 *  before a storage migration) has no other copy of those than the index. */
function messagesOfBlock(ctx: ProxyToolCtx, block: CompressionBlock): CoreMessage[] {
    const live = ctx.compressMessages ?? ctx.messages;
    if (ctx.session.metadata?.[DSH_ARCHIVES_KEY] === undefined) return live;
    const onWire = new Set(live.map((m) => m.id));
    const archived = dshArchivedMessages(ctx.session.metadata, ctx.session.state.blocks);
    const gone = block.effectiveMessageIds.filter((id) => archived.has(id) && !onWire.has(id));
    if (gone.length === 0) return live;
    const stored = new Map<string, CoreMessage>();
    for (const row of getStore().unifiedMessageRows(ctx.session.id, gone) ?? []) {
        try {
            stored.set(row.msgId, { ...(JSON.parse(row.content) as CoreMessage), id: row.msgId });
        } catch {
            /* an unreadable row is a missing one */
        }
    }
    return [...gone.flatMap((id) => stored.get(id) ?? []), ...live];
}

function collectDecompressLeafItems(
    block: CompressionBlock,
    ctx: ProxyToolCtx,
    cached: ReturnType<typeof blockContentSnapshot>,
    ts: TombstoneSet | null,
    turnAud: TurnAudience | null,
    ledger: ReadersLedgerIndex | null,
    audOpts: { ownerIds?: readonly string[]; ownerLabels?: readonly string[]; headPatterns?: readonly string[] } | undefined,
): { items: DecompressLeafItem[]; filteredCount: number; complete: boolean } {
    const state = ctx.session.state;
    const byRaw = state.messageRefs?.byRaw ?? {};
    const byRef = state.messageRefs?.byRef ?? {};
    const sourceMsgs = ctx.compressMessages ?? ctx.messages;
    const msgById = new Map<string, CoreMessage>();
    for (const m of sourceMsgs) msgById.set(m.id, m);

    // Optional SQLite row lookup for covered ref span when messages left the live window
    const rowByRefNum = new Map<number, { role: string; contentType: string; text: string; toolName?: string }>();
    let minRef = Infinity;
    let maxRef = -Infinity;
    for (const rawId of block.effectiveMessageIds ?? []) {
        const baseId = rawId.includes("#") ? rawId.slice(0, rawId.indexOf("#")) : rawId;
        const ref = byRaw[rawId] ?? byRaw[baseId];
        const m = ref ? /^m0*(\d+)$/i.exec(ref) : null;
        if (m) {
            const n = Number(m[1]);
            minRef = Math.min(minRef, n);
            maxRef = Math.max(maxRef, n);
        }
    }
    if (Number.isFinite(minRef) && Number.isFinite(maxRef)) {
        const storeRows = fishRowSource.byRefRange(ctx.session.id, minRef, maxRef);
        if (storeRows) {
            for (const r of storeRows) {
                if (r.refNum === null) continue;
                if (r.retired && rowByRefNum.has(r.refNum)) continue;
                try {
                    const parsed = JSON.parse(r.content) as { role?: string; contentType?: string; text?: string; toolName?: string };
                    const role = parsed.role ?? r.role;
                    const kind = parsed.contentType ?? r.kind;
                    if (kind === "reasoning" || role === "system") {
                        // Known non-dialogue row. Keep its kind only, so it isn't mistaken for a missing message.
                        rowByRefNum.set(r.refNum, { role, contentType: kind, text: "" });
                        continue;
                    }
                    const txt = typeof parsed.text === "string" ? parsed.text : "";
                    if (!txt) continue;
                    rowByRefNum.set(r.refNum, { role, contentType: kind, text: txt, toolName: parsed.toolName });
                } catch {
                    /* ignore unparseable row */
                }
            }
        }
    }

    let complete = block.effectiveMessageIds.length > 0;
    const rawCandidates: Array<{ ref: string | null; refNum: number | null; rawId: string | null; role: string; rawText: string; rendered: string }> = [];
    for (const rawId of block.effectiveMessageIds ?? []) {
        const baseId = rawId.includes("#") ? rawId.slice(0, rawId.indexOf("#")) : rawId;
        const ref = byRaw[rawId] ?? byRaw[baseId] ?? null;
        const rm = ref ? /^m0*(\d+)$/i.exec(ref) : null;
        const refNum = rm ? Number(rm[1]) : null;
        const msg = msgById.get(rawId) ?? msgById.get(baseId) ?? (refNum !== null ? rowByRefNum.get(refNum) : undefined);
        if (msg?.contentType === "reasoning" || msg?.role === "system") continue;
        if (!msg?.text) {
            complete = false;
            continue;
        }
        const txt = msg.text;
        const label = msg.contentType === "tool-call"
            ? `[${ref ?? rawId}] assistant tool_call ${msg.toolName ?? ""}: ${txt}`
            : msg.contentType === "tool-result"
                ? `[${ref ?? rawId}] tool_result ${msg.toolName ?? ""}: ${txt}`
                : `[${ref ?? rawId}] ${msg.role}: ${txt}`;
        rawCandidates.push({ ref, refNum, rawId, role: msg.role, rawText: txt, rendered: label });
    }

    // Fallback: parse cached.full.text into message entries if neither liveMsgs nor SQLite rows resolved
    if (rawCandidates.length === 0) {
        const fallbackText = cached?.full.text ?? collectBlockContent(state, block, sourceMsgs, { full: true }).text;
        if (fallbackText) {
            const chunks = fallbackText.split(/\n(?=\[m\d+\]|<acp\b[^>]*>m\d+<\/acp>)/g);
            for (const ch of chunks) {
                const trimmed = ch.trim();
                if (!trimmed) continue;
                const m = /^(?:\[(m0*(\d+))\]|<acp\b[^>]*>(m0*(\d+))<\/acp>)/.exec(trimmed);
                const ref = m ? (m[1] ?? m[3] ?? null) : null;
                const refNum = m ? Number(m[2] ?? m[4]) : null;
                const normRef = refNum !== null ? `m${String(refNum).padStart(5, "0")}` : ref;
                const rawId = normRef ? (byRef[normRef] ?? null) : null;
                const bodyAfterRef = trimmed.replace(/^(?:\[m\d+\]\s*(?:user|assistant|tool)?:\s*|<acp\b[^>]*>m\d+<\/acp>\s*)/i, "");
                rawCandidates.push({ ref: normRef, refNum, rawId, role: "user", rawText: bodyAfterRef, rendered: trimmed });
            }
        }
    }

    // Deduplicate consecutive identical ref renderings from sub-id projections
    const seenKeys = new Set<string>();
    const items: DecompressLeafItem[] = [];
    let filteredCount = 0;

    for (const c of rawCandidates) {
        const dedupKey = `${c.ref ?? c.rawId ?? ""}\u0000${c.rendered}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);

        if (isTombstoneHit(ts, { ref: c.ref, refNum: c.refNum, msgId: c.rawId, text: c.rawText })) {
            filteredCount++;
            continue;
        }
        if (turnAud) {
            const rowReaders = resolveRowReaders(
                { refNum: c.refNum, rawId: c.rawId, rawText: c.rawText },
                ledger,
                audOpts,
            );
            if (!isRowAllowedForAudience(rowReaders, turnAud)) {
                filteredCount++;
                continue;
            }
        }
        items.push({ ref: c.ref, refNum: c.refNum, rawId: c.rawId, text: c.rendered });
    }

    return { items, filteredCount, complete: complete && filteredCount === 0 };
}

type AccessContext = Pick<ProxyToolCtx, "session" | "config" | "messages" | "compressMessages">;

function restoreAccess(ctx: AccessContext, explicitAudience?: unknown) {
    const rt = effectiveFishRuntime(ctx.session, ctx.config);
    const v2 = effectiveSearchV2(ctx.session);
    const ts = loadTombstones(rt.tombstonesDir ?? v2?.tombstonesDir);
    const audOpts = v2 ? { ownerIds: v2.ownerIds, ownerLabels: v2.ownerLabels, headPatterns: v2.headPatterns } : undefined;
    const ledger = loadReadersLedger(rt.readersLedgerDir ?? v2?.readersLedgerDir, audOpts);
    const enforceAud = rt.enforceAudience === true || v2?.enforceAudience === true || ledger !== null || explicitAudience !== undefined;
    const turnAud = enforceAud
        ? resolveCurrentTurnAudience(ctx.session, ctx.compressMessages ?? ctx.messages, { ...audOpts, ledger, explicitAudience })
        : null;
    return { rt, ts, audOpts, ledger, enforceAud, turnAud };
}

// A handle or DSH's offload/text-only replacement may stand alone. It can
// still identify the private attachment or name its local path.
function isImageDescriptor(m: CoreMessage): boolean {
    if (m.role !== "user" || m.contentType !== "text" || !m.text) return false;
    return m.text.startsWith("[image omitted to fit request image limits; ") ||
        m.text.startsWith("[image omitted because this model accepts text only; attachment sha256:") ||
        parseHostImageHandle(m.text) !== undefined;
}

// Image tools run before block restoration. Check the actual turn, never a
// readership supplied in the image tool's arguments. Don't mutate the shared
// index: the next turn may have a different audience.
function imageAccess(ctx: AccessContext) {
    const { ts, audOpts, ledger, turnAud } = restoreAccess(ctx);
    if (!ts && !turnAud) return;

    // DeepSeek can coalesce a tool result and several senders' text into
    // one wire message. Only use headers from that message, and require
    // every preceding sender to permit a shared read when authorship is mixed.
    type Header = { message: CoreMessage; chatKey?: string };
    const sources = new Map<string, { headers: Header[]; handle?: CoreMessage; block?: unknown }>();
    let headers: Header[] = [];
    let wire: number | undefined;
    const original = (ctx.compressMessages ?? ctx.messages) as TrillionMessage[];
    for (const [i, m] of original.entries()) {
        if (m.wireIndex === undefined || m.wireIndex !== wire) headers = [];
        wire = m.wireIndex;
        if (m.role !== "user" || m.contentType !== "text") continue;
        if (m.imagePart) {
            const prev = original[i - 1];
            const handle = prev?.role === "user" && prev.wireIndex === wire && prev.text && parseHostImageHandle(prev.text) ? prev : undefined;
            sources.set(m.id, { headers, handle, block: m.rawAnthropicBlock });
        } else if (isImageDescriptor(m)) {
            sources.set(m.id, { headers, handle: m });
        } else if (m.text) {
            const source = classifyMessageHeaderReaders(m.text, audOpts);
            if (source) headers = [...headers, { message: m, chatKey: source.audience.chatKey }];
        }
    }
    const { byRaw } = ctx.session.state.messageRefs;
    const allowed = (rawId: string | undefined, ref: string | undefined) => {
        const refNum = ref ? Number(ref.slice(1)) : undefined;
        if (isTombstoneHit(ts, { ref, refNum, msgId: rawId })) return false;
        const direct = resolveRowReaders({ refNum, rawId }, ledger);
        const parents = rawId ? sources.get(rawId)?.headers : undefined;
        if (!parents?.length) return !turnAud || isRowAllowedForAudience(direct, turnAud);
        if (turnAud && direct && !isRowAllowedForAudience(direct, turnAud)) return false;
        return parents.every(({ message: header }) => {
            const headerRef = byRaw[header.id];
            if (isTombstoneHit(ts, { ref: headerRef, msgId: header.id, text: header.text })) return false;
            const readers = resolveRowReaders({
                refNum: headerRef ? Number(headerRef.slice(1)) : undefined, rawId: header.id, rawText: header.text,
            }, ledger, audOpts);
            return !turnAud || isRowAllowedForAudience(readers, turnAud);
        });
    };
    return { sources, allowed, turnAud };
}

export function imageRefFilter(ctx: ProxyToolCtx): ((ref: string) => boolean) | undefined {
    const access = imageAccess(ctx);
    if (access) return ref => access.allowed(ctx.session.state.messageRefs.byRef[ref], ref);
}

// A pinned file image can outlive both its sender and its DSH attachment
// descriptor in the folded view. Never send the orphan or a private image
// and its path into another chat. Preserve the unmodified session history.
export function privateImageView(messages: TrillionMessage[], ctx: AccessContext): TrillionMessage[] {
    const original = (ctx.compressMessages ?? ctx.messages) as TrillionMessage[];
    if (!original.some(m => (m.imagePart && m.rawAnthropicBlock) || isImageDescriptor(m))) return messages;
    const access = imageAccess(ctx);
    if (!access?.turnAud) return messages;
    const { chatKey } = access.turnAud;
    const visible = new Set(messages.map(m => m.id));
    const omit = new Set<string>();
    // remintCoveredLiveIds can change an image id after a temporary
    // offload. The shallow copy still carries this exact wire block.
    const omittedBlocks = new Set<unknown>();
    for (const [id, { headers, handle, block }] of access.sources) {
        if (!handle || !headers.some(h => h.chatKey?.startsWith("qq:private:"))) continue;
        const ref = ctx.session.state.messageRefs.byRaw[id];
        if (visible.has(handle.id) && headers.every(h => visible.has(h.message.id) && h.chatKey === chatKey)
            && access.allowed(id, ref === "BLOCKED" ? undefined : ref)) continue;
        omit.add(id);
        omit.add(handle.id);
        if (block) omittedBlocks.add(block);
    }
    return omit.size ? messages.filter(m => !omit.has(m.id) && !omittedBlocks.has(m.rawAnthropicBlock)) : messages;
}

export function resolveDecompress(
    args: Record<string, unknown>,
    ctx: ProxyToolCtx,
): ProxyToolResult {
    const explicitAudience = args.__audience;
    if ("__audience" in args) {
        args = { ...args };
        delete args.__audience;
    }
    // #1995: image recovery is a distinct mode selected by a VALID imageRef — a
    // non-blank string (mNNNNN ref or "list"), independent of blockId/range,
    // intercepted first so an image-ref call never trips the blockId gate below.
    // #2626: key on a NON-BLANK VALUE, not field presence — hosts/models emit
    // ""/whitespace/null for optional fields, and presence-based dispatch hijacked
    // the text path (valid blockId + imageRef:"" returned the image-list receipt
    // instead of restoring the block). Blank/null/undefined ⇒ unspecified → fall
    // through to block/range restore; a non-string non-null value is a loud param
    // error, not a silent default to the image list.
    const ir = args.imageRef;
    if (ir != null && typeof ir !== "string") {
        return toolFail('[decompress FAILED: imageRef must be a string (an mNNNNN ref or "list") — omit it to restore a text block]');
    }
    if (typeof ir === "string" && ir.trim() !== "") {
        return resolveImageRestore(args, ctx);
    }
    const rawBlockId = args.blockId;
    if (typeof rawBlockId !== "string" || rawBlockId.length === 0) {
        return toolFail("[decompress FAILED: blockId is required]");
    }
    const blockId = rawBlockId.trim();
    const block = ctx.core.decompress(blockId, ctx.session.state);
    if (!block) {
        // Removed-from-state blocks (the #2695 reap path, or a future archive
        // that drops blocks) still carry their preCompactionArchive entry: fail
        // with the real reason instead of the misleading "not found" — the
        // model got here by citing a ref from a summary it legitimately saw.
        const selfArchived = preCompactionArchiveOf(ctx.session)[blockId];
        if (selfArchived !== undefined) {
            return toolFail(`[decompress FAILED: block ${blockId} is an archived block (${selfArchived.reason}) — it was removed from live state along with its covered substrate and cannot be restored.]`);
        }
        return resolveDerivedDecompress(args, ctx, blockId);
    }
    const archived = preCompactionArchiveOf(ctx.session);
    if (archived[blockId] !== undefined) {
        return toolFail(`[decompress FAILED: block ${blockId} is a pre-compaction archive — its content was in the history BEFORE the client's native compaction and is no longer reachable (replaced by the client's compaction summary). decompress is unavailable for archived blocks.]`);
    }
    // #1712: blank/whitespace range fields mean "unspecified" — hosts and models
    // emit "" for optional fields, and treating that as a range request produced
    // an unsatisfiable retry loop (fill in a real range → refused in plugin mode).
    if (hasRangeArgs(args)) {
        return resolveDecompressRange(args, ctx, block);
    }

    const full = args.full === true || args.full === "true";
    const cached = blockContentSnapshot(ctx.session.blockContents, block);

    // fork 11-27 (D-02 / D-03): high-tier child-block directory + offset/limit
    // leaf pagination + endogenous `readers <= currentAudience` & tombstones self-filtering.
    const rawOffset = parseIntArg(args.offset);
    const rawLimit = parseIntArg(args.limit);
    const hasPageArgs = args.offset !== undefined || args.limit !== undefined;
    if (args.offset !== undefined && (rawOffset === undefined || rawOffset < 0)) {
        return toolFail("[decompress FAILED: offset must be a non-negative integer]");
    }
    if (args.limit !== undefined && (rawLimit === undefined || rawLimit < 1)) {
        return toolFail("[decompress FAILED: limit must be a positive integer]");
    }
    const { rt, ts, audOpts, ledger, enforceAud, turnAud } = restoreAccess(ctx, explicitAudience);
    const hierOn = rt.decompressHierarchy === true || hasPageArgs;

    const isHighTier = (block.tier ?? 1) >= 2 || (block.directBlockIds?.length ?? 0) > 0;
    if (hierOn && isHighTier && !full && !hasPageArgs) {
        const tz = fishDateNotesTz();
        const occ = openOccLookup(ctx.session.id, ctx.session.state, fishRowSource, fishOccExt);
        const metaStamps = (ctx.session.metadata?.tsStamps && typeof ctx.session.metadata.tsStamps === "object")
            ? (ctx.session.metadata.tsStamps as Record<string, number>)
            : undefined;
        const childRows: Array<{ id: string; line: string }> = [];
        let hiddenChildren = 0;

        for (const childId of block.directBlockIds ?? []) {
            const child = ctx.session.state.blocks.find((b) => b.blockId === childId);
            if (!child) continue;
            if (ts || turnAud) {
                const check = collectDecompressLeafItems(child, ctx, blockContentSnapshot(ctx.session.blockContents, child), ts, turnAud, ledger, audOpts);
                if (check.items.length === 0) {
                    hiddenChildren++;
                    continue;
                }
                // Topic and summary describe the whole child. Dates and counts can be scoped to visible rows.
                const visible = check.complete ? child : { effectiveMessageIds: check.items.flatMap(item => item.rawId ? [item.rawId] : []) };
                const span = blockOccSpanOf(visible, ctx.session.state, occ, tz, metaStamps);
                const dateLabel = span.label ?? "日期未知";
                const preview = check.complete ? sanitizeChildPreviewLine(child, ts) : "（仅部分原话可见，按子块号查看）";
                childRows.push({
                    id: child.blockId,
                    line: `- ${child.blockId}（T${child.tier ?? 1} · ${dateLabel} · ${check.items.length} 条）：${preview}`,
                });
            } else {
                const span = blockOccSpanOf(child, ctx.session.state, occ, tz, metaStamps);
                const dateLabel = span.label ?? "日期未知";
                const preview = sanitizeChildPreviewLine(child, null);
                childRows.push({
                    id: child.blockId,
                    line: `- ${child.blockId}（T${child.tier ?? 1} · ${dateLabel} · ${child.effectiveMessageIds.length} 条）：${preview}`,
                });
            }
        }

        const directLeaves = block.directMessageIds?.length ?? 0;
        if (childRows.length === 0 && directLeaves === 0) {
            return toolOk(
                `[Block ${blockId} 子块目录 — 0 项可见]\n` +
                `（这一轮在场读者的权限拿不到这块旧对话的记录，或相关条目已撤回；没拿到不等于没有。）`,
            );
        }

        const lines: string[] = [
            `[Block ${blockId} content — T${block.tier ?? 2} 子块目录（共 ${childRows.length} 个直接子块${directLeaves > 0 ? `，另有 ${directLeaves} 条直属消息` : ""}）]`,
            ...childRows.map((c) => c.line),
        ];
        if (hiddenChildren > 0) {
            lines.push(`（另有 ${hiddenChildren} 个子块因当前在场读者权限或撤回记录未列出。）`);
        }
        const firstChild = childRows[0]?.id ?? blockId;
        lines.push(
            `\n要查看某个子块：decompress({ blockId: "${firstChild}" })；` +
            `要直接内联分页查看底层原话（不写临时文件）：decompress({ blockId: "${blockId}", offset: 0, limit: 30 })`,
        );
        return toolOk(lines.join("\n"));
    }

    if (hasPageArgs || hierOn || enforceAud || ts !== null) {
        const { items, filteredCount } = collectDecompressLeafItems(block, ctx, cached, ts, turnAud, ledger, audOpts);
        if (items.length === 0 && (enforceAud || ts !== null || hasPageArgs)) {
            return toolOk(
                `[Block ${blockId} — 0 条可见]\n` +
                `（这一轮在场读者的权限拿不到这块记录，或内容已撤回；没拿到不等于没有。）`,
            );
        }
        if (hasPageArgs && items.length > 0) {
            const offset = rawOffset ?? 0;
            const limit = Math.min(100, rawLimit ?? 30);
            const slice = items.slice(offset, offset + limit);
            if (slice.length === 0) {
                return toolOk(`[Block ${blockId} 原话分页 — offset=${offset} 超出范围（共 ${items.length} 条，有效 offset 为 0–${Math.max(0, items.length - 1)}）]`);
            }
            let pageBody = slice.map((x) => x.text).join("\n");
            let pageLegend = "";
            if (fishDateNotesWanted()) {
                const nd = noteDecompress(ctx.session.id, ctx.session.state, block.effectiveMessageIds, pageBody, fishRowSource, fishOccExt, fishRowSource);
                if (nd) {
                    pageBody = nd.body;
                    pageLegend = nd.legend;
                }
            }
            const nextOffset = offset + slice.length;
            const moreFooter = nextOffset < items.length
                ? `\n\n[还有 ${items.length - nextOffset} 条未显示；继续翻页传 decompress({ blockId: "${blockId}", offset: ${nextOffset}, limit: ${limit} })]`
                : "";
            const filterNote = filteredCount > 0 ? `（已按当前权限与撤回记录过滤 ${filteredCount} 条）` : "";
            return toolOk(
                `[Block ${blockId} content — 第 ${offset + 1}–${nextOffset} 条 / 共 ${items.length} 条${filterNote}]\n` +
                pageBody +
                (pageLegend ? `\n\n${pageLegend}` : "") +
                moreFooter,
            );
        }
        if (items.length > 0 && (enforceAud || ts !== null || hierOn)) {
            const joined = items.map((x) => x.text).join("\n");
            // When hierOn is enabled and caller did not explicitly ask for toFile,
            // replace >10,000-char temp-file spill with inline page 1 + offset hint!
            if (hierOn && joined.length > 10_000 && (args.toFile === undefined || args.toFile === null || String(args.toFile).trim() === "")) {
                let accChars = 0;
                let shown = 0;
                const firstPage: string[] = [];
                for (const it of items) {
                    if (shown >= 30 || (shown > 0 && accChars + it.text.length + 1 > 9_000)) break;
                    firstPage.push(it.text);
                    accChars += it.text.length + 1;
                    shown++;
                }
                let pageBody = firstPage.join("\n");
                if (pageBody.length > 9_500) pageBody = `${safePrefix(pageBody, 9_500)}……`;
                let pageLegend = "";
                if (fishDateNotesWanted()) {
                    const nd = noteDecompress(ctx.session.id, ctx.session.state, block.effectiveMessageIds, pageBody, fishRowSource, fishOccExt, fishRowSource);
                    if (nd) {
                        pageBody = nd.body;
                        pageLegend = nd.legend;
                    }
                }
                const rem = items.length - shown;
                const filterNote = filteredCount > 0 ? `（已过滤 ${filteredCount} 条）` : "";
                return toolOk(
                    `[Block ${blockId} content — 第 1–${shown} 条 / 共 ${items.length} 条${filterNote}]\n` +
                    pageBody +
                    (pageLegend ? `\n\n${pageLegend}` : "") +
                    (rem > 0 ? `\n\n[还有 ${rem} 条未显示（不写临时文件）；继续翻页传 decompress({ blockId: "${blockId}", offset: ${shown}, limit: 30 })]` : ""),
                );
            }
            if (filteredCount > 0) {
                let filteredBody = joined;
                let legend = "";
                if (fishDateNotesWanted()) {
                    const nd = noteDecompress(ctx.session.id, ctx.session.state, block.effectiveMessageIds, filteredBody, fishRowSource, fishOccExt, fishRowSource);
                    if (nd) {
                        filteredBody = nd.body;
                        legend = nd.legend;
                    }
                }
                return toolOk(
                    `[Block ${blockId} content — ${items.length} item(s)（已按当前权限与撤回记录过滤 ${filteredCount} 条）]\n` +
                    filteredBody +
                    (legend ? `\n\n${legend}` : ""),
                );
            }
        }
    }
    let body: string;
    let count: number;
    if (cached) {
        // Honor the full flag: `one` = direct msgs + nested child summaries,
        // `full` = all original messages. Returning the cached full text
        // unconditionally would break the default one-level semantics.
        // `one === null` means the two views were byte-identical at cache
        // time and deduped to one copy (#401).
        const view = full ? cached.full : (cached.one ?? cached.full);
        body = view.text;
        count = view.count;
    } else {
        const collected = collectBlockContent(ctx.session.state, block, messagesOfBlock(ctx, block), { full });
        body = collected.text || block.summary;
        count = collected.count;
    }
    // #1336: retrieve-quality proxy — a whole-block restore where a precise
    // path existed (per-message coverage recorded AND CCR armed ⇒ range-restore
    // or targeted acp_retrieve would have sufficed) is the failure shape plan-
    // aware search steering exists to prevent.
    ctx.session.stats.wholeBlockRestores = (ctx.session.stats.wholeBlockRestores ?? 0) + 1;
    if (coveredRefSpan(ctx.session.state, block) !== null && ccrEnabled(ctx.session)) {
        ctx.session.stats.wholeBlockRestoresPreciseAvailable = (ctx.session.stats.wholeBlockRestoresPreciseAvailable ?? 0) + 1;
    }

    const header = `[Block ${blockId} content — ${count} item(s)${full ? ", full" : ""}]`;
    // fork（日期，D5）：fish.dateNotes 开着时，块里的对话逐条用自己的锚点加「（=日期）」注记（工具执行时，
    // 不在内核 render-refs 里，也不改缓存的 blockContents）；关着、或一处都没标时 body 一个字节不变。
    // 走不走临时文件照旧按原文长度判；文件（toFile / 临时文件）开头写图例，inline 写在正文后面。
    const rawLen = body.length;
    let dateLegend = "";
    if (fishDateNotesWanted()) {
        const nd = noteDecompress(ctx.session.id, ctx.session.state, block.effectiveMessageIds, body, fishRowSource, fishOccExt, fishRowSource);
        if (nd) {
            body = nd.body;
            dateLegend = nd.legend;
        }
    }
    const fileBody = dateLegend ? `${dateLegend}\n${body}` : body;
    const toFileOut = toFilePointer(args, ctx, header, fileBody);
    if (toFileOut !== null) return toFileOut;
    const safeBlockId = blockId.replace(/[^a-zA-Z0-9_-]/g, "-");
    const outPath = rawLen > 10000 ? join(tmpdir(), `acp-decompress-${safeBlockId}-${Date.now()}.txt`) : null;
    if (outPath) {
        try {
            mkdirSync(dirname(outPath), { recursive: true });
            writeFileSync(outPath, fileBody, { encoding: "utf8", mode: 0o600 });
            trackedTempFiles.push({ path: outPath, mtimeMs: Date.now() });
            reapTempFiles();
            return toolOk(`${header}\nContent (${fileBody.length} chars) written to: ${outPath}\nUse the read tool to access it.`);
        } catch (e) {
            return exportFailureReceipt(outPath, e, fileBody);
        }
    }
    if (dateLegend) body = `${body}\n\n${dateLegend}`;
    // #398/#403 + #1294 P2 wiring (dedup of #1316 × #1298): a successful INLINE
    // whole-block restore hands the block's re-summarization material back to
    // the model via this tool result, and the client keeps tool results in its
    // re-sent history — flag restoredInline so a later compress refolds the
    // block in place (kernel K2) instead of bouncing off "already
    // compressed". The toFile path above returns BEFORE this point and stays
    // byte-identical to pre-refold behavior (no flag, no hint — the material
    // lives in a temp file, not the conversation). Range restores
    // (startId/endId) return partial content and never reach here; inactive
    // blocks can never refold.
    if (!block.active) return toolOk(`${header}\n${body}`);
    // The kernel result is idempotent — a repeat restore recomputes the same
    // span, so the hint stays byte-identical across repeats (old contract:
    // repeat decompress returns identical content). Only the FIRST restore
    // pays the state write + persist.
    const marked = markBlockRestoredInline(ctx.session.state, blockId);
    if (block.restoredInline !== true) {
        ctx.session.state = marked.state;
        markDirty(ctx.session);
        ctx.log(`[acp-decompress-inline] ${blockId}: flagged restoredInline${marked.result?.restoredStartRef ? ` (${marked.result.restoredStartRef}–${marked.result.restoredEndRef})` : ""}`);
    }
    return toolOk(`${header}\n${body}\n\n${refoldHint(blockId, marked.result)}`);
}

// #1995: restore the original pixels of a stripped/folded image by ref. Delivery
// is file-first — images are spilled under <stateDir>/retrieve/img/ at index time
// and their paths returned for the model to open with its read tool — uniform
// across all four wires (no per-protocol inline-image rendering). "list" enumerates
// what is currently restorable instead of writing anything.
function resolveImageRestore(args: Record<string, unknown>, ctx: ProxyToolCtx): ProxyToolResult {
    let index = ctx.session.incomingImageIndex;
    const canRead = imageRefFilter(ctx);
    const raw = typeof args.imageRef === "string" ? args.imageRef.trim() : "";
    if (raw === "" || raw.toLowerCase() === "list") {
        if (index && canRead) index = new Map([...index].filter(([ref]) => canRead(ref)));
        if (!index || index.size === 0) {
            return toolOk("[No restorable images right now — this request carries no indexed historical images (the client must resend history bytes for them to be indexed).]");
        }
        const lines = describeRestorable(index);
        return toolOk(`[Restorable images (${lines.length}):]\n${lines.join("\n")}\nRestore one with decompress({ imageRef: "<ref>" }); it is written to a file you open with the read tool.`);
    }
    if (!index) {
        return toolFail(`[decompress FAILED: no image history is indexed for this request — cannot restore "${raw}".]`);
    }
    if (canRead && !canRead(raw)) return toolFail("[decompress FAILED: image unavailable in this conversation]");
    const imgs = index.get(raw);
    if (!imgs || imgs.length === 0) {
        // fork: the file-sourced wording only when compress.foldHostFileImages is
        // on — this receipt lands in the model's history (a tool result), so with
        // the switch off it must stay upstream's text byte for byte.
        if ((ctx.config as { foldHostFileImages?: unknown } | undefined)?.foldHostFileImages === true) {
            // fork (compress.foldHostFileImagePaths): the ref names a message in
            // this request's history whose images the HOST keeps a read-only
            // normalized copy of — hand back that copy's `~/…` path for
            // read_image instead of a dead end (old blocks' "restores pixels"
            // refs land here once the lane serves file images).
            if (hostImagePathsOn(ctx.config)) {
                // Ids seen as screenshot / temp / no-tool-name anywhere (this
                // request's history, or recorded by an earlier fold) get no path.
                const rawId = ctx.session.state.messageRefs?.byRef?.[raw];
                const view = ctx.compressMessages ?? ctx.messages;
                const m = rawId !== undefined ? view.find((x) => x.id === rawId) : undefined;
                const env = m !== undefined ? hostImagePathEnv() : undefined;
                const found = m !== undefined && env !== undefined ? hostImagePathsOfMessage(m, env, hostImageNoPathMap(ctx.session, view, env)) : undefined;
                if (found !== undefined && found.paths.length > 0) {
                    noteHostImagePaths(ctx.session, { decompressPaths: 1 });
                    markDirty(ctx.session);
                    ctx.log(`[host-image-paths] decompress imageRef ${raw}: ${found.paths.length} path(s), ${found.withoutPath} without`);
                    return toolFail(hostImageRestoreFailedText(raw, found.paths, found.withoutPath));
                }
                noteHostImagePaths(ctx.session, { decompressNoPath: 1 });
                markDirty(ctx.session);
            }
            return toolFail(`[decompress FAILED: no restorable image for ref "${raw}" (it carries no image, is URL- or file-sourced with no bytes stored here — a file-sourced image's original stays with the host and decompress cannot bring it back — or is not in this request's history). Call decompress({ imageRef: "list" }) to see what is available.]`);
        }
        return toolFail(`[decompress FAILED: no restorable image for ref "${raw}" (it carries no image, is URL-sourced with no stored bytes, or is not in this request's history). Call decompress({ imageRef: "list" }) to see what is available.]`);
    }
    // Files were spilled at index-time, so restoring is a pure lookup: return the
    // stored paths (verifying presence), never re-decoding or re-writing bytes.
    const paths: string[] = [];
    let missing = 0;
    for (const im of imgs) {
        if (existsSync(im.path)) paths.push(im.path);
        else missing++;
    }
    if (paths.length === 0) {
        return toolFail(`[decompress FAILED: the restored image(s) for "${raw}" are no longer on disk (evicted/cleaned since indexing). They will be re-spilled automatically on the next request.]`);
    }
    ctx.log(`[acp-image-restore] ${raw}: located ${paths.length} image(s) at ${paths.join(", ")}${missing ? ` (${missing} missing)` : ""}`);
    return toolOk(`[Restored ${paths.length} image(s) for ${raw}:\n${paths.map((p) => `  ${p}`).join("\n")}\nOpen them with the read tool to view the pixels.${missing ? `\n(${missing} image(s) could not be located on disk.)` : ""}]`);
}

// #1294 P2: close the loop on an inline restore — kernel K2 updates the
// inline-restored block IN PLACE when re-compressed (same id, replaced
// summary) instead of rejecting "already compressed". Degrades to a generic
// hint when the kernel could not derive exact refs (e.g. multi-segment span).
function refoldHint(blockId: string, result: InlineRestoreResult | null): string {
    if (result !== null && result.restoredStartRef && result.restoredEndRef) {
        return `Re-fold: call compress("${result.restoredStartRef}–${result.restoredEndRef}", <fresh summary>) → updates block ${blockId} in place (same id, new summary).`;
    }
    return `Re-fold: call compress over the restored messages with a fresh summary → updates block ${blockId} in place (same id, new summary).`;
}

type CoveredRefs = { raws: Array<{ raw: string; num: number }>; text: string };

function refNum(ref: string): number | null {
    const b = parseBoundary(ref);
    return b && b.kind === "message" ? b.numericId : null;
}

function coveredMessages(state: CompressionState, block: CompressionBlock): CoveredRefs | null {
    const byRaw = state.messageRefs.byRaw;
    const raws: Array<{ raw: string; num: number }> = [];
    for (const raw of block.effectiveMessageIds) {
        const ref = byRaw[raw];
        if (!ref) continue;
        const num = refNum(ref);
        if (num === null) continue;
        raws.push({ raw, num });
    }
    if (raws.length === 0) return null;
    raws.sort((a, z) => a.num - z.num);
    const runs: Array<[number, number]> = [];
    for (const { num } of raws) {
        const last = runs[runs.length - 1];
        if (last && num === last[1] + 1) last[1] = num;
        else runs.push([num, num]);
    }
    const fmtRun = ([a, z]: [number, number]) => (a === z ? `m${String(a).padStart(5, "0")}` : `m${String(a).padStart(5, "0")}–m${String(z).padStart(5, "0")}`);
    const head = runs.slice(0, 5);
    const shownCount = head.reduce((n, [a, z]) => n + (z - a + 1), 0);
    const rest = raws.length - shownCount;
    return { raws, text: head.map(fmtRun).join(", ") + (rest > 0 ? ` …+${rest} more` : "") };
}

/** #1179 CCR v2: the message refs a block covers, as compact span text
 *  ("m00044–m00097") plus count — or null when no individual refs are
 *  resolvable (older blocks whose raw ids left the map). */
export function coveredRefSpan(state: CompressionState, block: CompressionBlock): { text: string; count: number } | null {
    const cov = coveredMessages(state, block);
    return cov ? { text: cov.text, count: cov.raws.length } : null;
}

// #1179 CCR v2: range-level restore — return ONLY the block's messages whose
// refs fall within [startId, endId]. The content rides the ephemeral retrieval
// channel: ack now, full text queued as a request-only injection (same id/role
// shape as acp_retrieve injections, structurally excluded from fold space),
// never cached in blockContents. Gated on CCR being armed for the session.
function resolveDecompressRange(args: Record<string, unknown>, ctx: ProxyToolCtx, block: CompressionBlock): ProxyToolResult {
    const startRaw = typeof args.startId === "string" ? args.startId.trim() : "";
    const endRaw = typeof args.endId === "string" ? args.endId.trim() : "";
    if (!startRaw || !endRaw) return toolFail("[decompress FAILED: startId and endId must be given together — pass both mNNNNN refs, or omit both to restore the whole block]");
    if (!ccrEnabled(ctx.session)) {
        // Range restore needs the CCR content store; a CCR-off session has none.
        // In plugin mode the model cannot enable CCR itself (it lives in the
        // proxy's base config — plugin policy is the base block verbatim,
        // #1345), so pointing it at the setting sends it chasing a config it
        // cannot change (#1207 review F3). Give it the working call instead:
        // whole-block restore with just blockId (#1712).
        if (typeof ctx.session.metadata.pluginAgent === "string") {
            return toolFail(`[decompress FAILED: range restore (startId/endId) requires CCR, which this plugin-mode session does not have — omit startId/endId and restore the whole block: {"blockId":"${block.blockId}"}]`);
        }
        return toolFail("[decompress FAILED: range restore (startId/endId) requires CCR — enable compress.ccr.enabled]");
    }
    const sb = parseBoundary(startRaw);
    const eb = parseBoundary(endRaw);
    if (!sb || sb.kind !== "message" || !eb || eb.kind !== "message") {
        return toolFail(`[decompress FAILED: startId/endId must be mNNNNN message refs (got "${startRaw}", "${endRaw}") — block ids (bN) are not valid here]`);
    }
    if (sb.numericId > eb.numericId) return toolFail(`[decompress FAILED: startId ${startRaw} is after endId ${endRaw} — swap them]`);
    const state = ctx.session.state;
    const cov = coveredMessages(state, block);
    if (!cov) return toolFail(`[decompress FAILED: ${block.blockId} has no per-message coverage recorded (older block) — use plain decompress {blockId} for the whole block]`);
    const pickedSet = new Set(cov.raws.filter(({ num }) => num >= sb.numericId && num <= eb.numericId).map(({ raw }) => raw));
    if (pickedSet.size === 0) return toolFail(`[decompress FAILED: ${block.blockId} covers no messages in ${startRaw}–${endRaw} (its coverage is ${cov.text})]`);
    const parts: string[] = [];
    let restoredFromStore = 0;
    // [#1283] Per-ref source selection supersedes the all-or-nothing fallback
    // ([#1207 review F1]): store entries are immutable originals (append-only,
    // first write wins, refs never reissued), so the store wins whenever it has
    // the ref and the exec-time view is only the fallback (pre-CCR folds have
    // no entries). The old zero-items gate assumed view/store mutual exclusion
    // per ref that nothing enforces — a covered ref left visible in the view
    // contributed its view text, which for arrival-stored refs is the 📦
    // placeholder, not the original, and a partially visible span silently
    // dropped the missing refs. Iterating coverage in num order keeps the span
    // deterministic across both sources.
    const store = contentStoreOf(ctx.session);
    const viewById = new Map<string, CoreMessage>();
    for (const m of messagesOfBlock(ctx, block)) {
        if (pickedSet.has(m.id)) viewById.set(m.id, m);
    }
    for (const { raw, num } of cov.raws) {
        if (!pickedSet.has(raw)) continue;
        const r = retrieveByRef(store, `m${String(num).padStart(5, "0")}`);
        // #4733: a ref whose stored entry belongs to a DIFFERENT raw id is a
        // post-restamp frozen alias — serving it here would silently restore
        // another message's original under this one's citation. Treat as
        // not-found and fall through to the view text.
        if (r.ok && r.entry.rawId === raw) {
            parts.push(r.entry.toolName ? `[${r.entry.toolName} • stored]\n${r.text}` : `[${r.entry.kind} • stored]\n${r.text}`);
            restoredFromStore++;
            continue;
        }
        const m = viewById.get(raw);
        if (!m) continue;
        parts.push(m.toolName && m.contentType !== "text" ? `[${m.role} • ${m.toolName}]\n${m.text ?? ""}` : `[${m.role}]\n${m.text ?? ""}`);
    }
    if (parts.length === 0) {
        return toolFail(`[decompress FAILED: originals for ${startRaw}–${endRaw} are neither in this request's view nor in the content store (pre-CCR fold) — whole-block decompress may still work from cache]`);
    }
    const header = `[Block ${block.blockId} content — ${startRaw}–${endRaw} — ${parts.length} item(s)]`;
    let injText: string;
    const body = parts.join("\n\n");
    const toFileOut = toFilePointer(args, ctx, header, body);
    if (toFileOut !== null) {
        // #2204: a refused or unwritable export is a hard failure — return the
        // receipt directly. Nothing reached the channel, so no injection is
        // queued and no restore is counted; the block stays untouched.
        if (toFileOut.outcome === "failure") return toFileOut;
        injText = toFileOut.text;
    } else if (body.length > 10000) {
        const safeBlockId = block.blockId.replace(/[^a-zA-Z0-9_-]/g, "-");
        // [#1207 review F4] Span in the filename (two spans of one block in the
        // same millisecond must not clobber each other) and 0600 (folded
        // conversation content is not world-readable on multi-user hosts).
        const outPath = join(tmpdir(), `acp-decompress-${safeBlockId}-${startRaw}-${endRaw}-${Date.now()}.txt`);
        try {
            mkdirSync(dirname(outPath), { recursive: true });
            writeFileSync(outPath, body, { encoding: "utf8", mode: 0o600 });
            trackedTempFiles.push({ path: outPath, mtimeMs: Date.now() });
            reapTempFiles();
            injText = `${header}\nContent (${body.length} chars) written to: ${outPath}\nUse the read tool to access it.`;
        } catch (e) {
            return exportFailureReceipt(outPath, e, body);
        }
    } else {
        injText = `${header}\n${body}`;
    }
    // [#1207 review F5] A client retry re-executes this path; the injection id
    // is deterministic, so dedupe on it — retries re-ack without queueing a
    // duplicate full-text message or inflating rangeRestores.
    const injId = retrievedMessageId(`range_${block.blockId}_${startRaw}-${endRaw}`);
    if (!ctx.session.pendingRetrievals.some((p) => p.ref === injId)) {
        ctx.session.pendingRetrievals.push({ ref: injId, tokens: 0, chars: body.length, queuedAt: Date.now(), ccr: false, injection: { id: injId, role: "user", contentType: "text", text: injText } });
        ctx.session.stats.rangeRestores = (ctx.session.stats.rangeRestores ?? 0) + 1;
    }
    markDirty(ctx.session);
    ctx.log(`[acp-decompress-range] ${block.blockId} ${startRaw}–${endRaw}: restored ${parts.length} item(s)${restoredFromStore ? ` (${restoredFromStore} from content store)` : ""} via ephemeral injection`);
    return toolOk(`[decompress ${block.blockId} ${startRaw}–${endRaw}: restored ${parts.length} item(s) — full content follows]`);
}



/** Shared search_context execution for all wire paths. Distinguishes "no active
 *  blocks at all" (searching is pointless until compress runs — an explicit
 *  message stops premature-search retry loops, #714) from "blocks exist but none
 *  matched". */
// #1333: read-only fallback for explicitly derived sessions (pi RLM child:
// the plugin reported its parent at register and the server recorded the
// link in metadata.derivedFromSessionId). Local miss → walk the parent chain
// (depth cap 8, cycle-guarded), resident-or-disk. Ancestor state is never
// mutated: no restoredInline flag, no cache write, no markDirty.
const DERIVED_CHAIN_MAX_DEPTH = 8;

export function derivedAncestorSessions(session: Session): Session[] {
    const out: Session[] = [];
    const seen = new Set<string>([session.id]);
    let cursor: Session = session;
    while (out.length < DERIVED_CHAIN_MAX_DEPTH) {
        const nextId: unknown = cursor.metadata.derivedFromSessionId;
        if (typeof nextId !== "string" || nextId.length === 0 || seen.has(nextId)) break;
        seen.add(nextId);
        const next: Session | undefined = peekSession(nextId) ?? getStore().loadSync(nextId) ?? undefined;
        if (!next) break;
        out.push(next);
        cursor = next;
    }
    return out;
}

// ===================== #1336 planning-aware retrieval =====================
// Policy layer over the kernel's lexical candidate surface: when enabled, the
// full candidate pool is re-ranked against the session's current todo/task
// state (latest protectedLatestTools snapshot in context + most recent user
// turn) and a short steering section is appended. No store/fold/injection
// mechanics are touched. Absent plan state or disabled ⇒ byte-identical
// output (the stable sort degrades to the kernel's lexical order).

const EFFECTIVE_SEARCH_PLAN_KEY = "searchPlanAware";

/** Stamp the last-resolved plan-aware flag onto the session (per-request,
 *  latest wins — same pattern as storeEffectiveCcr/storeEffectiveConfig). */
export function storeEffectiveSearchPlanAware(session: Session, on: boolean): void {
    session.metadata[EFFECTIVE_SEARCH_PLAN_KEY] = on;
}

export function effectiveSearchPlanAware(session: Session | undefined): boolean {
    return session?.metadata[EFFECTIVE_SEARCH_PLAN_KEY] === true;
}

// Conservative built-ins for common agent task tools; user-configured
// protectedLatestTools patterns are added on top at search time.
const PLANNING_TOOL_PATTERNS = ["TodoWrite", "todowrite", "todo_list", "update_plan", "TaskCreate", "TaskUpdate"];
// Bounded scan window + per-snapshot char cap: stale todo state must not
// dominate ranking (risk mitigation from the issue).
const PLAN_WINDOW_MESSAGES = 40;
const PLAN_TEXT_CHAR_CAP = 4000;
// A ref retrieved this many times earns a range-restore hint in steering.
const REPEAT_RETRIEVE_HINT_THRESHOLD = 2;

const PLAN_STOPWORDS = new Set([
    "the", "and", "for", "with", "this", "that", "from", "have", "has", "had",
    "was", "were", "are", "will", "would", "should", "could", "can", "may",
    "into", "onto", "over", "under", "about", "after", "before", "between",
    "each", "all", "any", "some", "not", "but", "then", "than", "when",
    "while", "where", "which", "who", "what", "how", "why", "because",
    "being", "done", "todo", "todos", "task", "tasks", "status", "pending",
    "in_progress", "completed", "cancelled", "progress", "update", "updates",
    "step", "steps", "item", "items", "list", "plan",
]);

type PlanTerms = Map<string, number>;

function planTokenize(text: string): string[] {
    const out: string[] = [];
    // Rendered ref-tag markup () is proxy metadata, not plan content.
    const clean = text.replace(/\x3cacp\b[\s\S]*?\x3c\/acp\x3e/g, " ");
    const re = /[a-z0-9]+|[\u4e00-\u9fff]/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(clean.toLowerCase())) !== null) {
        const t = m[0];
        const cjk = /[\u4e00-\u9fff]/.test(t);
        // Latin tokens need >= 3 chars to carry signal; CJK single chars count.
        if (!cjk && t.length < 3) continue;
        if (!cjk && PLAN_STOPWORDS.has(t)) continue;
        out.push(t);
    }
    return out;
}

function resolveDerivedDecompress(
    args: Record<string, unknown>,
    ctx: ProxyToolCtx,
    blockId: string,
): ProxyToolResult {
    for (const anc of derivedAncestorSessions(ctx.session)) {
        const block = ctx.core.decompress(blockId, anc.state);
        if (!block) {
            const ancArchived = preCompactionArchiveOf(anc)[blockId];
            if (ancArchived !== undefined) {
                return toolFail(`[decompress FAILED: block ${blockId} is an archived block in derived session ${anc.id} (${ancArchived.reason}) — it was removed from live state along with its covered substrate and cannot be restored.]`);
            }
            continue;
        }
        if (preCompactionArchiveOf(anc)[blockId] !== undefined) {
            return toolFail(`[decompress FAILED: block ${blockId} is a pre-compaction archive in derived session ${anc.id} — its content was replaced by the client's compaction summary and is no longer reachable.]`);
        }
        if (hasRangeArgs(args)) {
            return toolFail(`[decompress FAILED: range restore (startId/endId) of derived-parent blocks is not supported — decompress "${blockId}" without range args (#1333)]`);
        }
        const full = args.full === true || args.full === "true";
        const cached = blockContentSnapshot(anc.blockContents, block);
        const view = cached ? (full ? cached.full : (cached.one ?? cached.full)) : undefined;
        const body = view?.text || block.summary;
        const count = view?.count ?? 0;
        const header = `[Block ${blockId} content — ${count} item(s)${full ? ", full" : ""} · read-only from derived session ${anc.id} (#1333)]`;
        return toolOk(`${header}\n${body}`);
    }
    return toolFail(`[Block ${blockId} not found]`);
}

/** Extract the current plan state from the in-context message view: the LAST
 *  tool call matching each planning pattern (mirrors the kernel's
 *  collectLatestProtected latest-wins semantics — per projected path for
 *  slash patterns, so `skill/*` keeps one slot per skill, #1947) plus the
 *  most recent user turn. Returns null when nothing usable is in context. */
export function extractPlanState(messages: CoreMessage[], extraPatterns?: string[]): { terms: PlanTerms } | null {
    const patterns = [...new Set([...PLANNING_TOOL_PATTERNS, ...(extraPatterns ?? [])])];
    const start = Math.max(0, messages.length - PLAN_WINDOW_MESSAGES);
    const latestByPattern = new Map<string, CoreMessage>();
    let lastUserText: string | undefined;
    for (let i = start; i < messages.length; i++) {
        const msg = messages[i];
        if (msg.contentType === "tool-call" && msg.toolName) {
            for (const p of patterns) {
                if (matchToolMessagePattern(msg, p)) {
                    // Slash patterns protect per projected path in the kernel;
                    // keying by pattern would collapse every skill into one
                    // global-latest slot (#1947).
                    latestByPattern.set(p.includes("/") ? toolPathOf(msg) : p, msg);
                    break;
                }
            }
        } else if (msg.role === "user" && msg.contentType === "text" && msg.text) {
            lastUserText = msg.text;
        }
    }
    const sources: Array<{ text: string; weight: number }> = [];
    for (const msg of latestByPattern.values()) if (msg.text) sources.push({ text: msg.text, weight: 2 });
    if (lastUserText) sources.push({ text: lastUserText, weight: 1 });
    if (sources.length === 0) return null;
    const terms: PlanTerms = new Map();
    for (const { text, weight } of sources) {
        const capped = text.length > PLAN_TEXT_CHAR_CAP ? text.slice(0, PLAN_TEXT_CHAR_CAP) : text;
        for (const tok of planTokenize(capped)) {
            terms.set(tok, (terms.get(tok) ?? 0) + weight);
        }
    }
    return terms.size > 0 ? { terms } : null;
}

function planBlockScore(topic: string | undefined, summary: string, terms: PlanTerms): number {
    const hay = `${topic ?? ""}\n${summary}`.toLowerCase();
    let score = 0;
    for (const [term, w] of terms) {
        if (!hay.includes(term)) continue;
        let count = 0;
        let idx = hay.indexOf(term);
        while (idx !== -1) {
            count++;
            idx = hay.indexOf(term, idx + term.length);
        }
        score += w * count;
    }
    return score;
}

function buildSteering(
    scored: Array<{ block: CompressionBlock; score: number }>,
    state: CompressionState,
    session: Session,
): string {
    const parts: string[] = [];
    const boosted = scored.filter((s) => s.score > 0).slice(0, 3);
    if (boosted.length > 0) {
        parts.push(`top fetch targets: ${boosted.map((s) => {
            const span = coveredRefSpan(state, s.block);
            return span ? `${s.block.blockId} [${span.text} · ${span.count} msgs]` : s.block.blockId;
        }).join(", ")}`);
    }
    const counts = session.retrieveCountsByRef;
    if (counts && counts.size > 0) {
        const seen = new Set<string>();
        const hints: string[] = [];
        outer: for (const s of scored.slice(0, 5)) {
            const cov = coveredMessages(state, s.block);
            if (!cov) continue;
            for (const { num } of cov.raws) {
                const ref = `m${String(num).padStart(5, "0")}`;
                const n = counts.get(ref);
                if ((n ?? 0) >= REPEAT_RETRIEVE_HINT_THRESHOLD && !seen.has(ref)) {
                    seen.add(ref);
                    hints.push(`${ref} retrieved ${n} times this session — decompress({blockId:"${s.block.blockId}",startId:"${ref}",endId:"${ref}"}) may be cheaper than repeat acp_retrieve`);
                    if (hints.length >= 2) break outer;
                }
            }
        }
        if (hints.length > 0) parts.push(hints.join("; "));
    }
    return parts.length > 0 ? `\n\n[plan-aware] ${parts.join("\n")}` : "";
}

type SearchPlanOpts = {
    messages: CoreMessage[];
    session: Session;
    log: (msg: string) => void;
    protectedPatterns?: string[];
};

// #2751: preview windowing. The old fixed head-clamp (safePrefix 200) hid a hit
// whose only occurrence sat past char 200, and "Found N" was indistinguishable
// from "N is all that exists". Center the preview on the pool-rarest matched
// term (marking it) so unique-match evidence survives truncation; budget stays
// at the old 200-char total so output never grows unbounded.
const SNIPPET_TOTAL = 200;
const SNIPPET_AHEAD = 80;

// Code-unit-safe middle slice — never leaves a lone surrogate at an edge
// (#816/#828/#1615: hand-sliced model-visible text must reuse this discipline).
function safeMidSlice(text: string, start: number, end: number): string {
    let s = start;
    let e = end;
    if (s > 0 && s < text.length) {
        const c = text.charCodeAt(s);
        if (c >= 0xdc00 && c <= 0xdfff) s += 1;
    }
    if (e > 0 && e < text.length) {
        const c = text.charCodeAt(e - 1);
        if (c >= 0xd800 && c <= 0xdbff) e -= 1;
    }
    return text.slice(s, e);
}

function poolTermFrequency(pool: CompressionBlock[], terms: string[]): Map<string, number> {
    const freq = new Map<string, number>();
    const lower = terms.map((t) => t.toLowerCase()).filter(Boolean);
    for (const t of lower) if (!freq.has(t)) freq.set(t, 0);
    for (const b of pool) {
        const hay = `${b.topic ?? ""}\n${b.summary}`.toLowerCase();
        for (const t of lower) if (hay.includes(t)) freq.set(t, (freq.get(t) ?? 0) + 1);
    }
    return freq;
}

// Most distinctive query term present in this block's summary = fewest
// containing blocks, tie → earliest occurrence. Null when no term is in the
// summary body (hit then lives in the topic, already shown in the header line).
function pickAnchorTerm(summary: string, terms: string[], freq: Map<string, number>): { term: string; index: number } | null {
    const lower = summary.toLowerCase();
    let best: { term: string; index: number; freq: number } | null = null;
    for (const t of terms) {
        const tl = t.toLowerCase();
        if (!tl) continue;
        const i = lower.indexOf(tl);
        if (i === -1) continue;
        const f = freq.get(tl) ?? 0;
        if (!best || f < best.freq || (f === best.freq && i < best.index)) best = { term: tl, index: i, freq: f };
    }
    return best ? { term: best.term, index: best.index } : null;
}

function markFirstMatch(text: string, needle: string): string {
    const idx = text.toLowerCase().indexOf(needle);
    if (idx === -1) return text;
    return text.slice(0, idx) + "\u3010" + text.slice(idx, idx + needle.length) + "\u3011" + text.slice(idx + needle.length);
}

function evidenceSnippet(summary: string, terms: string[], freq: Map<string, number>): string {
    const anchor = pickAnchorTerm(summary, terms, freq);
    if (!anchor) return summary.length > SNIPPET_TOTAL ? safePrefix(summary, SNIPPET_TOTAL) + "..." : summary;
    const start = Math.max(0, anchor.index - SNIPPET_AHEAD);
    const end = Math.min(summary.length, start + SNIPPET_TOTAL);
    const win = markFirstMatch(safeMidSlice(summary, start, end), anchor.term);
    return (start > 0 ? "... " : "") + win + (end < summary.length ? " ..." : "");
}

// #2751: for a long multi-term query, if a term is absent from every returned
// block yet present in lower-ranked candidates, steer the model to narrow to it
// rather than reading "absent from top-N" as "absent from history". At most once.
function narrowingHint(terms: string[], returned: CompressionBlock[], ranked: CompressionBlock[]): string {
    if (terms.length < 3) return "";
    const returnedSet = new Set(returned);
    const lowerCands = ranked.filter((b) => !returnedSet.has(b));
    if (lowerCands.length === 0) return "";
    const contains = (b: CompressionBlock, tl: string): boolean =>
        (b.topic ?? "").toLowerCase().includes(tl) || b.summary.toLowerCase().includes(tl);
    let best: { term: string; count: number } | null = null;
    for (const t of terms) {
        const tl = t.toLowerCase();
        if (!tl) continue;
        if (returned.some((b) => contains(b, tl))) continue;
        const count = lowerCands.filter((b) => contains(b, tl)).length;
        if (count === 0) continue;
        if (!best || count < best.count || (count === best.count && t.length > best.term.length)) best = { term: t, count };
    }
    if (!best) return "";
    return `[tip: none of the top ${returned.length} results contain "${best.term}" but ${best.count} lower-ranked candidate(s) do — try searching "${best.term}" alone to surface its block directly]`;
}

/** Folded-original-text provider: yields the full pre-fold text of every
 *  block the host still has content for (session.blockContents — resident or
 *  lazy-reloaded from the store). Used by search_context to look PAST the
 *  model-written summaries into the verbatim originals (#4154: a consumed
 *  block's content is reachable today only via decompress; search pretended
 *  it did not exist). Providers are an enhancement: failures degrade to
 *  summary-only search, never fail the tool call. */
type OriginalTextProvider = () => Array<{ blockId: string; text: string }>;

// Strip rendered acp ref tags from folded originals before indexing: the
// wrapper (`tokens="506" type="text"`) is protocol chrome, not content —
// left in, every query containing "token" or "type" would false-positive
// against every block. The inner message ref (mNNNNN) is kept: it is the
// anchor the model needs to plan a range decompress.
const ACP_TAG_RE = /\x3cacp\s[^\x3e]*\x3e([^\x3c]*)\x3c\/acp\x3e/g;
function stripAcpTags(text: string): string {
    return text.replace(ACP_TAG_RE, "$1");
}

function originalTextsOf(session: Session): OriginalTextProvider {
    return () => {
        const out: Array<{ blockId: string; text: string }> = [];
        for (const [blockId, content] of session.blockContents) {
            const text = content?.full?.text;
            if (typeof text === "string" && text.length > 0) out.push({ blockId, text: stripAcpTags(text) });
        }
        return out;
    };
}

export function executeSearchContext(
    args: Record<string, unknown>,
    _core: CompressionCore,
    state: CompressionState,
    foreignSessionId?: string,
    plan?: SearchPlanOpts,
    originals?: OriginalTextProvider,
): ProxyToolResult {
    const query = typeof args.query === "string" ? args.query : "";
    if (query.length === 0) return toolFail("[search_context FAILED: query is required]");
    const scope = foreignSessionId ? ` in session ${foreignSessionId}` : "";
    const rawLimit = typeof args.limit === "number" ? args.limit : typeof args.limit === "string" && /^\d+$/.test(args.limit.trim()) ? Number(args.limit.trim()) : NaN;
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 5;
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    // #4154: the pool is EVERY block (active + inactive/consumed), ranked by
    // the kernel's public search surface (blockDocs + searchBlocks) instead
    // of the active-only core.search wrapper. A consumed block's summary is
    // real history the model can still act on — it must stay findable, with
    // the render marking it inactive so decompress is the obvious next step.
    // Algorithm = "substring" with a ~zero floor: the default "hybrid"
    // algorithm's fuzzy n-gram component surfaces blocks for garbage queries
    // (non-matches become weak matches), which would regress the #2751
    // no-match answer; substring + minScore 1e-9 keeps the exact current
    // semantics — one literal occurrence is a positive signal, never
    // silently dropped (#2158), zero occurrences = no match.
    const blockById = new Map(state.blocks.map((b) => [b.blockId, b]));
    const pool = searchBlocks(blockDocs(state), query, { limit: state.blocks.length, algorithm: "substring", minScore: 1e-9 })
        .map((r) => blockById.get(r.ref))
        .filter((b): b is CompressionBlock => b !== undefined);
    const freq = poolTermFrequency(pool, terms);
    let ranked = pool;
    let scored: Array<{ block: CompressionBlock; score: number }> | null = null;
    if (plan && !foreignSessionId && pool.length > limit) {
        const planState = extractPlanState(plan.messages, plan.protectedPatterns);
        if (planState) {
            const withScores = pool.map((b, i) => ({ b, i, score: planBlockScore(b.topic, b.summary, planState.terms) }));
            withScores.sort((x, y) => y.score - x.score || x.i - y.i);
            ranked = withScores.map((s) => s.b);
            scored = withScores.map((s) => ({ block: s.b, score: s.score }));
            plan.log(`[acp-search-plan] "${query}": ${withScores.filter((s) => s.score > 0).length}/${pool.length} candidates plan-relevant → ${scored.slice(0, limit).map((s) => `${s.block.blockId}:${s.score}`).join(", ")}`);
        }
    }
    const blocks = ranked.slice(0, limit);
    // #4154: second corpus — the verbatim pre-fold text of every block the
    // host still holds. Capped at `limit` extra lines; blocks already ranked
    // via their summary are not repeated. Exceptions degrade to nothing:
    // original-text hits are strictly additive.
    const origHits: Array<{ r: SearchResult; spanText: string | null; count: number }> = [];
    if (originals) {
        try {
            const entries = originals().filter((e) => blockById.has(e.blockId) && e.text.length > 0);
            if (entries.length > 0) {
                const docs = entries.map((e): SearchDoc => ({
                    kind: "block",
                    ref: `${e.blockId}!orig`,
                    text: e.text,
                    title: `original content of ${e.blockId}`,
                    blockId: e.blockId,
                    tier: blockById.get(e.blockId)?.tier ?? 1,
                }));
                // #4154: skip blocks whose summary already earned a line above —
                // the original-text corpus only ADDS hits, never repeats them.
                const already = new Set(blocks.map((b) => b.blockId));
                for (const r of searchBlocks(docs, query, { limit: entries.length, algorithm: "substring", minScore: 1e-9 })) {
                    if (!r.blockId || already.has(r.blockId)) continue;
                    const block = blockById.get(r.blockId);
                    if (!block) continue;
                    const span = coveredRefSpan(state, block);
                    origHits.push({ r, spanText: span?.text ?? null, count: span?.count ?? 0 });
                    if (origHits.length >= limit) break;
                }
            }
        } catch {
            // originals are best-effort; never fail the search
        }
    }
    if (blocks.length === 0 && origHits.length === 0) {
        // #1875: an empty result is a valid answer to a query, not a failure.
        if (state.blocks.length === 0) return toolOk(`[No compressed blocks exist yet${scope} — nothing to search.]`);
        const origNote = originals ? " + the folded original text" : "";
        return toolOk(`[No blocks matched "${query}" among ${state.blocks.length} block(s)${scope}. Scope = compressed topics/summaries (active + folded-away)${origNote} — NOT visible messages or other sessions; absence here ≠ never-discussed.]`);
    }
    const lines = blocks.map((b) => {
        const topic = b.topic ?? "(no topic)";
        const preview = evidenceSnippet(b.summary, terms, freq);
        // #1179 CCR v2: covered message-ref span(s) — connect block space to
        // store space so the model can target acp_retrieve / range decompress
        // at individual messages instead of whole blocks.
        const span = coveredRefSpan(state, b);
        const spanNote = span ? ` [${span.text} · ${span.count} msgs]` : "";
        // #4154: inactive = folded away by a later fold; still findable, and
        // decompress is the documented way back to its full summary.
        const inactiveNote = b.active ? "" : ` [inactive — folded away; decompress ${b.blockId} restores it]`;
        return `${b.blockId} (T${b.tier}) "${topic}"${spanNote}${inactiveNote}\n  ${preview}`;
    });
    const origLines = origHits.map(({ r, spanText, count }) =>
        `${r.blockId} (original text, not in any summary)${spanText ? ` [${spanText}${count ? ` · ${count} msgs` : ""}]` : ""}\n  ${r.preview}`
    );
    let steering = "";
    if (scored && plan && !foreignSessionId && blocks.length > 0) {
        const returned = new Set(blocks);
        steering = buildSteering(scored.filter((s) => returned.has(s.block)), state, plan.session);
    }
    const truncNote = ranked.length > blocks.length
        ? `\n\n[truncated: showing ${blocks.length} of ${ranked.length} candidates by relevance — pass limit:${ranked.length} to see the rest]`
        : "";
    const tip = narrowingHint(terms, blocks, ranked);
    const tipNote = tip ? `\n\n${tip}` : "";
    const origSection = origLines.length > 0
        ? `\n\nOriginal-text hit(s) — verbatim folded content that no summary mentions; decompress the block for the full record:\n${origLines.join("\n")}`
        : "";
    const note = foreignSessionId
        ? `\n\n[Read-only search of historical session ${foreignSessionId}. Block ids are per-session namespaces — decompress acts on the current session only. For bulk content use trillion export ${foreignSessionId} [--full].]`
        : "";
    const header = blocks.length === 0
        ? `Found 0 summary block(s) for "${query}"${scope} — but ${origHits.length} folded original(s) match:`
        : `Found ${blocks.length} block(s) for "${query}"${scope}:`;
    return toolOk(`${header}\n\n${lines.join("\n\n")}${truncNote}${steering}${tipNote}${origSection}${note}`);
}

// #841: resolve a requested session id to its compression state without
// touching it — resident memory first (verbatim id or canonical alias), then
// the persisted store. Never creates, reloads or marks anything dirty.
function resolveForeignSessionState(id: string): CompressionState | null {
    const resident = peekSession(id) ?? findSessionByCanonicalId(id);
    if (resident) return resident.state;
    return getStore().loadStateForSearch(id);
}

export function executeSearchContextTarget(
    args: Record<string, unknown>,
    core: CompressionCore,
    sessionId: string,
    state: CompressionState,
    ctx?: { messages: CoreMessage[]; config: Config; session: Session; log: (msg: string) => void },
): ProxyToolResult {
    const requested = typeof args.conversation_id === "string" ? args.conversation_id.trim() : "";
    // #1336: plan-aware re-ranking applies to OWN-session searches only —
    // foreign lookups stay read-only lexical (no other session's plan state).
    const plan: SearchPlanOpts | undefined = ctx && effectiveSearchPlanAware(ctx.session)
        ? { messages: ctx.messages, session: ctx.session, log: ctx.log, protectedPatterns: ctx.config.protectedLatestTools }
        : undefined;
    // #4154: wherever a Session object backs the state being searched, its
    // blockContents (resident or lazy-reloaded from the store) feeds the
    // folded-original-text corpus.
    const ownOriginals = ctx ? originalTextsOf(ctx.session) : undefined;
    // #1125: honor the param description's "Defaults to the current conversation" —
    // the literal "current" (any case) resolves to this session, not the foreign lookup.
    if (!requested || requested === sessionId || requested.toLowerCase() === "current") {
        const local = executeSearchContext(args, core, state, undefined, plan, ownOriginals);
        // #1333: a derived session (pi RLM child) has no blocks of its own —
        // fall back to the recorded parent chain (read-only) instead of a
        // bare "nothing to search".
        if (local.text.startsWith("[No compressed blocks exist yet") || local.text.startsWith('[No blocks matched "')) {
            const self2 = peekSession(sessionId);
            if (self2) {
                for (const anc of derivedAncestorSessions(self2)) {
                    if (!searchBlocks(blockDocs(anc.state), String(args.query ?? ""), { limit: anc.state.blocks.length, algorithm: "substring", minScore: 1e-9 }).length) continue;
                    return executeSearchContext(args, core, anc.state, anc.id, undefined, originalTextsOf(anc));
                }
            }
        }
        return local;
    }
    // A self-reference under an alias form (canonical pfa-* id) keeps plain
    // current-session semantics — no "historical session" framing.
    const self = peekSession(requested) ?? findSessionByCanonicalId(requested);
    if (self?.id === sessionId) return executeSearchContext(args, core, state, undefined, plan, ownOriginals);
    const resident = self ?? undefined;
    const foreign = resolveForeignSessionState(requested);
    if (!foreign) return toolFail(`[search_context FAILED: unknown session "${requested}"]`);
    // Store-only sessions have no Session object in memory — their folded
    // originals are not reachable here; the search degrades to summaries.
    return executeSearchContext(args, core, foreign, requested, undefined, resident ? originalTextsOf(resident) : undefined);
}
