/**
 * fork 11-27 (D-02 / D-03): Read-only `fish-export` helper module & CLI runner.
 *
 * Exports incremental `m`-cursor slices from an OFFLINE copy of `index.db` or a
 * JSON session envelope for offline memory extraction / dream batch pipelines.
 *
 * MANDATORY SAFETY REDLINE:
 *   Hard-refuses (`FishExportLivePathError` with `code = "REFUSE_LIVE_PATH"` /
 *   CLI exit code `2`) ANY path resolving into live runtime directories:
 *     - `~/.local/state/billion-context` / `~/.local/share/billion-context` / `~/.config/billion-context`
 *     - `~/.dsh` / `~/.dsh-fish` / `~/.dsh-fish-ledger`
 *     - `~/onebot-archive`
 *     - `XDG_STATE_HOME/billion-context`, `XDG_DATA_HOME/billion-context`, `TRILLION_STATE_DIR`, `FISH_LEDGER_DIR`
 *   Checked BEFORE opening SQLite (even read-only SQLite opens can touch `-shm`!).
 */

import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import path from "node:path";
import { loadReadersLedger, resolveRowReaders, type AudienceClassifierOpts } from "./audience-filter.js";
import { isTombstoneHit, loadTombstones, type TombstoneSet } from "./tombstones.js";
import { formatDay, formatDayMinute, readOccShards } from "./occurrence.js";

// Indirection so scripts/check-dist-external.mjs treats node:sqlite like integrity-check.ts
const NODE_SQLITE_SPEC = "node:sqlite";
const require = createRequire(import.meta.url);

export class FishExportLivePathError extends Error {
    readonly code = "REFUSE_LIVE_PATH";
    readonly exitCode = 2;
    constructor(readonly targetPath: string, readonly matchedLiveRoot: string) {
        super(`[fish-export] REFUSED live path "${targetPath}" (falls under live root "${matchedLiveRoot}"). Copy to an offline scratch/experiment directory first.`);
        this.name = "FishExportLivePathError";
    }
}

function stripWinDevicePrefix(p: string): string {
    if (p.startsWith("\\\\?\\UNC\\")) return "\\\\" + p.slice(8);
    if (p.startsWith("\\\\?\\")) return p.slice(4);
    return p;
}

function expandTilde(p: string, home: string): string {
    const t = p.trim();
    if (t === "~") return home;
    if (t.startsWith("~/") || t.startsWith("~\\")) return path.join(home, t.slice(2));
    return t;
}

function resolveWithExistingAncestorRealpath(rawPath: string): string {
    const abs = stripWinDevicePrefix(path.resolve(rawPath));
    let cur = abs;
    const tail: string[] = [];
    for (let depth = 0; depth < 64; depth++) {
        if (existsSync(cur)) {
            try {
                const real = stripWinDevicePrefix(realpathSync.native(cur));
                return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
            } catch {
                return abs;
            }
        }
        const parent = path.dirname(cur);
        if (parent === cur) break;
        tail.push(path.basename(cur));
        cur = parent;
    }
    return abs;
}

function isUnderRoot(candidate: string, root: string, win: boolean): boolean {
    const normCand = stripWinDevicePrefix(path.resolve(candidate)).replace(/[\\/]+$/, "");
    const normRoot = stripWinDevicePrefix(path.resolve(root)).replace(/[\\/]+$/, "");
    if (!normRoot) return false;
    const c = win ? normCand.toLowerCase().replace(/\//g, "\\") : normCand;
    const r = win ? normRoot.toLowerCase().replace(/\//g, "\\") : normRoot;
    const sep = win ? "\\" : "/";
    return c === r || c.startsWith(r + sep);
}

export function collectForbiddenLiveRoots(env: NodeJS.ProcessEnv = process.env, customHome?: string): string[] {
    const homes = new Set<string>();
    const addHome = (h: string | undefined): void => {
        if (typeof h === "string" && h.trim().length > 0) homes.add(path.resolve(h.trim()));
    };
    addHome(customHome ?? homedir());
    addHome(env.HOME);
    addHome(env.USERPROFILE);

    const rawRoots: string[] = [];
    for (const h of homes) {
        rawRoots.push(
            path.join(h, ".local", "state", "trillion-context"),
            path.join(h, ".local", "share", "trillion-context"),
            path.join(h, ".config", "trillion-context"),
            path.join(h, ".local", "state", "billion-context"),
            path.join(h, ".local", "share", "billion-context"),
            path.join(h, ".config", "billion-context"),
            path.join(h, ".dsh"),
            path.join(h, ".dsh-fish"),
            path.join(h, ".dsh-fish-ledger"),
            path.join(h, "onebot-archive"),
        );
    }
    for (const name of ["trillion-context", "billion-context"]) {
        if (env.XDG_STATE_HOME?.trim()) rawRoots.push(path.join(env.XDG_STATE_HOME.trim(), name));
        if (env.XDG_DATA_HOME?.trim()) rawRoots.push(path.join(env.XDG_DATA_HOME.trim(), name));
        if (env.XDG_CONFIG_HOME?.trim()) rawRoots.push(path.join(env.XDG_CONFIG_HOME.trim(), name));
    }
    if (env.TRILLION_HOME?.trim()) rawRoots.push(env.TRILLION_HOME.trim());
    if (env.TRILLION_STATE_DIR?.trim()) rawRoots.push(env.TRILLION_STATE_DIR.trim());
    if (env.FISH_LEDGER_DIR?.trim()) rawRoots.push(env.FISH_LEDGER_DIR.trim());

    const out = new Set<string>();
    for (const r of rawRoots) {
        out.add(stripWinDevicePrefix(path.resolve(r)));
        out.add(resolveWithExistingAncestorRealpath(r));
    }
    return [...out];
}

export function assertOfflineExportPath(
    inputPath: string,
    opts?: { env?: NodeJS.ProcessEnv; home?: string; win?: boolean },
): string {
    const win = opts?.win ?? process.platform === "win32";
    const home = opts?.home ?? homedir();
    const expanded = expandTilde(inputPath, home);
    const lexical = stripWinDevicePrefix(path.resolve(expanded));
    const resolved = resolveWithExistingAncestorRealpath(expanded);
    const forbidden = collectForbiddenLiveRoots(opts?.env ?? process.env, home);
    for (const root of forbidden) {
        if (isUnderRoot(lexical, root, win) || isUnderRoot(resolved, root, win)) {
            throw new FishExportLivePathError(inputPath, root);
        }
    }
    return resolved;
}

export interface FishExportEntry {
    ref: string;
    refNum: number;
    role: "user" | "assistant" | "tool";
    speaker: string;
    occurredAtUtc9: string | null;
    dayKey: string | null;
    readers: readonly string[];
    text: string;
    contextOnly?: boolean;
}

export interface FishExportSliceResult {
    sessionId: string;
    afterRefNum: number;
    nextCursorRefNum: number;
    nextCursorRef: string | null;
    dayKey: string | null;
    hasMore: boolean;
    totalChars: number;
    entries: FishExportEntry[];
    stats: {
        scannedRows: number;
        exportedEntries: number;
        skippedReasoning: number;
        skippedTombstoned: number;
        skippedDiaryOrSecret: number;
    };
}

export interface FishExportOptions extends AudienceClassifierOpts {
    /** Offline SQLite `.db` path OR offline session state `.json` path. */
    sourcePath: string;
    sessionId?: string;
    selfName?: string;
    ownerName?: string;
    /** Exclusive lower cursor (`"m00120"` or `120`). Defaults to `0` (`>= 1` or `> -1` when 0 is explicitly `-1`). */
    afterRef?: string | number;
    /** Max characters in primary (non-contextOnly) slice. Default `60000`. */
    limitChars?: number;
    /** TZ offset minutes; defaults to `540` (`UTC+9`). */
    tzOffsetMin?: number;
    /** Natural day Rollover hour; defaults to `3` (`03:00` local). */
    dayBoundaryHour?: number;
    /** Offline bridge readers ledger dir/file. */
    readersLedgerDir?: string;
    /** Offline tombstones dir/file. */
    tombstonesDir?: string;
    env?: NodeJS.ProcessEnv;
    home?: string;
}

const SECRET_SCRUB_RE = /\b(?:sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._~+/=-]{16,})\b/g;
const DIARY_OR_LETTER_TOOL_RE = /^(?:mcp__.*__)?(?:her_diary|her_letter)$/i;
const DIARY_PREFIX_RE = /^(?:diary|letter):/i;
const SKIP_TOOL_RE = /^(?:compress|decompress|search_context|acp_status|acp_cache|acp_retrieve|acp_read_original_image|sts)$/i;

function mref(n: number): string {
    return `m${String(n).padStart(5, "0")}`;
}

function parseCursorRef(afterRef: string | number | undefined): number {
    if (afterRef === undefined) return -1;
    if (typeof afterRef === "number" && Number.isFinite(afterRef)) return Math.floor(afterRef);
    if (typeof afterRef === "string") {
        const t = afterRef.trim();
        if (!t) return -1;
        const m = /^m0*(\d+)$/i.exec(t);
        if (m) return Number(m[1]);
        const n = Number(t);
        if (Number.isFinite(n)) return Math.floor(n);
    }
    return -1;
}

function naturalDayKey(ms: number | null, tzOffsetMin: number, boundaryHour: number): string | null {
    if (ms === null || !Number.isFinite(ms)) return null;
    const shifted = ms - boundaryHour * 3_600_000;
    return formatDay(shifted, tzOffsetMin);
}

interface RawSliceRow {
    seq: number;
    msgId: string;
    refNum: number;
    role: string;
    kind: string;
    ts: number | null;
    occurredAt?: number;
    content: string;
    retired: boolean;
}

function addStamps(target: Record<string, number>, stamps: unknown): void {
    if (!stamps || typeof stamps !== "object" || Array.isArray(stamps)) return;
    for (const [id, ms] of Object.entries(stamps)) {
        if (typeof ms === "number" && Number.isFinite(ms) && ms > 0) target[id] = ms;
    }
}

function readOfflineRowsFromSqlite(dbPath: string, requestedSessionId?: string): {
    sessionId: string;
    rows: RawSliceRow[];
    occMap: Map<string, number>;
    tsStamps: Record<string, number>;
} {
    const sqlite = require(NODE_SQLITE_SPEC) as {
        DatabaseSync: new (p: string, o?: { open?: boolean; readOnly?: boolean }) => {
            prepare(sql: string): { get(...a: unknown[]): unknown; all(...a: unknown[]): unknown[] };
            close(): void;
        };
    };
    const db = new sqlite.DatabaseSync(dbPath, { open: true, readOnly: true });
    try {
        let sessionId = requestedSessionId?.trim() ?? "";
        if (!sessionId) {
            const top = db
                .prepare("SELECT session_id FROM sessions ORDER BY updated_at DESC LIMIT 1")
                .get() as { session_id?: string } | undefined;
            sessionId = top?.session_id ?? "";
        }
        if (!sessionId) throw new Error("[fish-export] no session found in offline database");

        // Kernel stamps live in kstate_json. Older exports can carry them in metadata_json.
        const tsStamps: Record<string, number> = Object.create(null);
        for (const column of ["metadata_json", "kstate_json"]) {
            try {
                const row = db.prepare(`SELECT ${column} AS data FROM sessions WHERE session_id = ?`)
                    .get(sessionId) as { data: string } | undefined;
                if (row?.data) addStamps(tsStamps, JSON.parse(row.data)?.tsStamps);
            } catch {
                /* optional in older offline copies */
            }
        }

        const occMap = new Map<string, number>();
        let occurrences = new Map<string, number>();
        try {
            const occRows = db
                .prepare("SELECT key, value_json AS value, updated_at AS updatedAt FROM session_ext WHERE session_id = ? AND key LIKE 'fish:occ:%'")
                .all(sessionId) as Array<{ key: string; value: string; updatedAt: number }>;
            occurrences = readOccShards(sessionId, { list: () => occRows });
            // Legacy per-ref entries are a separate namespace from the monthly message IDs.
            for (const r of occRows) {
                if (!r.key.startsWith("fish:occ:m")) continue;
                const parsed = JSON.parse(r.value) as { ms?: unknown };
                if (typeof parsed?.ms === "number" && Number.isFinite(parsed.ms)) occMap.set(r.key.slice("fish:occ:".length), parsed.ms);
            }
        } catch {
            /* session_ext optional */
        }

        const sqlRows = db
            .prepare(
                `SELECT m.seq, m.msg_id, COALESCE(r.ref_num, m.ref_num) AS ref_num, m.role, m.kind, m.ts, m.retired_at, c.bytes
                 FROM messages m
                 LEFT JOIN refs r ON r.session_id = m.session_id AND r.raw_id = m.msg_id
                 LEFT JOIN content c ON c.hash = m.content_hash
                 WHERE m.session_id = ? AND COALESCE(r.ref_num, m.ref_num) IS NOT NULL
                 ORDER BY m.seq ASC`,
            )
            .all(sessionId) as Array<Record<string, unknown>>;

        const rows: RawSliceRow[] = sqlRows.map((r) => ({
            seq: Number(r.seq),
            msgId: String(r.msg_id ?? ""),
            occurredAt: occurrences.get(String(r.msg_id)),
            refNum: Number(r.ref_num),
            role: String(r.role ?? ""),
            kind: String(r.kind ?? ""),
            ts: typeof r.ts === "number" ? r.ts : null,
            retired: r.retired_at !== null && r.retired_at !== undefined,
            content: r.bytes ? Buffer.from(r.bytes as Uint8Array).toString("utf8") : "",
        }));

        return { sessionId, rows, occMap, tsStamps };
    } finally {
        db.close();
    }
}

function readOfflineRowsFromJson(jsonPath: string, requestedSessionId?: string): {
    sessionId: string;
    rows: RawSliceRow[];
    occMap: Map<string, number>;
    tsStamps: Record<string, number>;
} {
    const raw = JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, unknown>;
    const sessionId = requestedSessionId?.trim() || (typeof raw.id === "string" ? raw.id : typeof raw.sessionId === "string" ? raw.sessionId : "offline-json");
    const state = (raw.state ?? {}) as { tsStamps?: unknown; messageRefs?: { byRaw?: Record<string, string> } };
    const byRaw = state.messageRefs?.byRaw ?? {};
    const meta = (raw.metadata ?? {}) as { tsStamps?: unknown; occ?: Record<string, number> };
    const tsStamps: Record<string, number> = Object.create(null);
    addStamps(tsStamps, meta.tsStamps);
    addStamps(tsStamps, state.tsStamps);
    const occMap = new Map<string, number>();
    if (meta.occ && typeof meta.occ === "object") {
        for (const [k, v] of Object.entries(meta.occ)) if (typeof v === "number") occMap.set(k, v);
    }
    const pm = (raw.transient as { pluginMessages?: { original?: unknown; processed?: unknown } | unknown[] } | undefined)?.pluginMessages;
    const msgs = Array.isArray(raw.messages)
        ? (raw.messages as Array<Record<string, unknown>>)
        : Array.isArray(pm)
            ? (pm as Array<Record<string, unknown>>)
            : pm && typeof pm === "object" && Array.isArray((pm as { original?: unknown }).original)
                ? ((pm as { original: Array<Record<string, unknown>> }).original)
                : [];
    const rows: RawSliceRow[] = [];
    msgs.forEach((m, idx) => {
        const id = typeof m.id === "string" ? m.id : `m_${idx}`;
        const baseId = id.includes("#") ? id.slice(0, id.indexOf("#")) : id;
        const refStr = byRaw[id] ?? byRaw[baseId] ?? (typeof m.ref === "string" ? m.ref : undefined);
        const rm = refStr ? /^m0*(\d+)$/i.exec(refStr) : null;
        const refNum = rm ? Number(rm[1]) : typeof m.refNum === "number" ? m.refNum : idx + 1;
        rows.push({
            seq: idx,
            msgId: id,
            refNum,
            role: typeof m.role === "string" ? m.role : "user",
            kind: typeof m.contentType === "string" ? m.contentType : "text",
            ts: typeof m.ts === "number" ? m.ts : null,
            retired: false,
            content: JSON.stringify(m),
        });
    });
    return { sessionId, rows, occMap, tsStamps };
}

function cleanSpeakerAndText(
    row: RawSliceRow,
    opts: FishExportOptions,
): { role: "user" | "assistant" | "tool"; speaker: string; text: string; rawText: string; skipReason?: "reasoning" | "diary" | "other" } | null {
    if (row.kind === "reasoning" || row.role === "system") {
        return row.kind === "reasoning" ? { role: "assistant", speaker: "", text: "", rawText: "", skipReason: "reasoning" } : null;
    }
    let parsed: Record<string, unknown>;
    try {
        parsed = JSON.parse(row.content) as Record<string, unknown>;
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== "object") return null;
    const role = (typeof parsed.role === "string" ? parsed.role : row.role) as string;
    const kind = (typeof parsed.contentType === "string" ? parsed.contentType : row.kind) as string;
    const text = typeof parsed.text === "string" ? parsed.text : "";
    const toolName = typeof parsed.toolName === "string" ? parsed.toolName : "";
    if (kind === "reasoning") return { role: "assistant", speaker: "", text: "", rawText: "", skipReason: "reasoning" };
    if (role === "system") return null;
    if (DIARY_OR_LETTER_TOOL_RE.test(toolName) || DIARY_PREFIX_RE.test(text.trim())) {
        return { role: "tool", speaker: "", text: "", rawText: "", skipReason: "diary" };
    }
    if (SKIP_TOOL_RE.test(toolName)) return null;

    const selfName = opts.selfName?.trim() || "她";
    const ownerName = opts.ownerName?.trim() || "主人";

    if (role === "assistant" && kind === "tool-call") {
        if (toolName === "im_send" || toolName === "her_note" || toolName === "her_leave") {
            try {
                const args = JSON.parse(text) as Record<string, unknown>;
                const body = String(args.text_zh_cn ?? args.text ?? "").trim();
                if (!body) return null;
                return { role: "assistant", speaker: selfName, text: body.replace(SECRET_SCRUB_RE, "[REDACTED]"), rawText: text };
            } catch {
                return null;
            }
        }
        return null;
    }
    if (role === "tool" && kind === "tool-result") {
        const body = text.replace(SECRET_SCRUB_RE, "[REDACTED]").trim();
        if (!body) return null;
        return { role: "tool", speaker: `工具:${toolName || "tool"}`, text: body.slice(0, 1200), rawText: text };
    }
    if (role === "assistant" && kind === "text") {
        const body = text.replace(/^<acp\b[^>]*>m\d+<\/acp>\s*/, "").replace(SECRET_SCRUB_RE, "[REDACTED]").trim();
        if (!body || body.startsWith("[Compressed conversation section]")) return null;
        return { role: "assistant", speaker: selfName, text: body, rawText: text };
    }
    if (role === "user" && kind === "text") {
        const stripped = text.replace(/^<acp\b[^>]*>m\d+<\/acp>\s*/, "").trim();
        if (!stripped || stripped.startsWith("[Compressed conversation section]")) return null;
        let speaker = ownerName;
        const envMatch = /\bnickname="([^"]{1,40})"/.exec(stripped);
        const idMatch = /\bid="([^"]{1,40})"/.exec(stripped);
        if (envMatch) {
            const uid = idMatch?.[1] ?? "";
            const isOwner = (opts.ownerIds ?? []).includes(uid);
            speaker = isOwner ? ownerName : envMatch[1]!.trim() || "群友";
        }
        const cleaned = stripped.replace(SECRET_SCRUB_RE, "[REDACTED]");
        return { role: "user", speaker, text: cleaned, rawText: text };
    }
    return null;
}

export function exportOfflineFishSlice(opts: FishExportOptions): FishExportSliceResult {
    const checkOpts = { env: opts.env, home: opts.home };
    const safeSource = assertOfflineExportPath(opts.sourcePath, checkOpts);
    const safeLedger = opts.readersLedgerDir ? assertOfflineExportPath(opts.readersLedgerDir, checkOpts) : undefined;
    const safeTombstones = opts.tombstonesDir ? assertOfflineExportPath(opts.tombstonesDir, checkOpts) : undefined;

    const tzOffsetMin = opts.tzOffsetMin ?? 540;
    const boundaryHour = opts.dayBoundaryHour ?? 3;
    const limitChars = Math.max(500, opts.limitChars ?? 60_000);
    const afterRefNum = parseCursorRef(opts.afterRef);

    const isJson = safeSource.toLowerCase().endsWith(".json");
    const { sessionId, rows, occMap, tsStamps } = isJson
        ? readOfflineRowsFromJson(safeSource, opts.sessionId)
        : readOfflineRowsFromSqlite(safeSource, opts.sessionId);

    const ledger = loadReadersLedger(safeLedger, opts);
    const ts: TombstoneSet | null = loadTombstones(safeTombstones);

    // Prefer live rows over retired rows when both exist for the same refNum
    const liveRefs = new Set<number>();
    for (const r of rows) if (!r.retired) liveRefs.add(r.refNum);

    let scannedRows = 0;
    let skippedReasoning = 0;
    let skippedTombstoned = 0;
    let skippedDiaryOrSecret = 0;

    interface CandidateEntry {
        entry: FishExportEntry;
        ms: number | null;
    }
    const priorTail: CandidateEntry[] = [];
    const postCursor: CandidateEntry[] = [];

    for (const row of rows) {
        if (row.retired && liveRefs.has(row.refNum)) continue;
        scannedRows++;
        const ref = mref(row.refNum);
        if (isTombstoneHit(ts, { ref, refNum: row.refNum, msgId: row.msgId, text: row.content })) {
            if (row.refNum > afterRefNum) skippedTombstoned++;
            continue;
        }
        const cleaned = cleanSpeakerAndText(row, opts);
        if (!cleaned) continue;
        if (cleaned.skipReason === "reasoning") {
            if (row.refNum > afterRefNum) skippedReasoning++;
            continue;
        }
        if (cleaned.skipReason === "diary") {
            if (row.refNum > afterRefNum) skippedDiaryOrSecret++;
            continue;
        }
        if (isTombstoneHit(ts, { ref, refNum: row.refNum, msgId: row.msgId, text: cleaned.rawText })) {
            if (row.refNum > afterRefNum) skippedTombstoned++;
            continue;
        }

        const baseId = row.msgId.includes("#") ? row.msgId.slice(0, row.msgId.indexOf("#")) : row.msgId;
        const ms = row.occurredAt ?? occMap.get(ref) ?? tsStamps[row.msgId] ?? tsStamps[baseId] ?? row.ts ?? null;
        const occurredAtUtc9 = ms !== null ? formatDayMinute(ms, tzOffsetMin) : null;
        const dayKey = naturalDayKey(ms, tzOffsetMin, boundaryHour);
        const resolvedReaders = resolveRowReaders({ refNum: row.refNum, rawId: row.msgId, rawText: cleaned.rawText }, ledger, opts);
        const readers = resolvedReaders && resolvedReaders.length > 0 ? resolvedReaders : ["unknown"];

        const cand: CandidateEntry = {
            ms,
            entry: {
                ref,
                refNum: row.refNum,
                role: cleaned.role,
                speaker: cleaned.speaker,
                occurredAtUtc9,
                dayKey,
                readers,
                text: cleaned.text,
            },
        };

        if (row.refNum <= afterRefNum) {
            priorTail.push(cand);
            if (priorTail.length > 24) priorTail.shift();
        } else {
            postCursor.push(cand);
        }
    }

    if (postCursor.length === 0) {
        return {
            sessionId,
            afterRefNum,
            nextCursorRefNum: afterRefNum,
            nextCursorRef: afterRefNum >= 0 ? mref(afterRefNum) : null,
            dayKey: null,
            hasMore: false,
            totalChars: 0,
            entries: [],
            stats: { scannedRows, exportedEntries: 0, skippedReasoning, skippedTombstoned, skippedDiaryOrSecret },
        };
    }

    const activeDayKey = postCursor[0]!.entry.dayKey;
    const primary: CandidateEntry[] = [];
    let totalChars = 0;
    let hasMore = false;

    for (let i = 0; i < postCursor.length; i++) {
        const cur = postCursor[i]!;
        if (primary.length > 0 && activeDayKey !== null && cur.entry.dayKey !== null && cur.entry.dayKey !== activeDayKey) {
            hasMore = true;
            break;
        }
        const cost = cur.entry.text.length + cur.entry.speaker.length + 24;
        if (primary.length > 0 && totalChars + cost > limitChars) {
            hasMore = true;
            break;
        }
        primary.push(cur);
        totalChars += cost;
    }

    // Optional 30-min preceding context overlap (`contextOnly: true`) when starting a new slice
    const firstMs = primary[0]!.ms;
    const contextOverlap: FishExportEntry[] = [];
    if (priorTail.length > 0 && firstMs !== null) {
        for (const p of priorTail) {
            if (p.ms !== null && firstMs - p.ms >= 0 && firstMs - p.ms <= 30 * 60_000) {
                contextOverlap.push({ ...p.entry, contextOnly: true });
            }
        }
    }

    const lastPrimary = primary[primary.length - 1]!.entry;
    const entries = [...contextOverlap, ...primary.map((x) => x.entry)];
    return {
        sessionId,
        afterRefNum,
        nextCursorRefNum: lastPrimary.refNum,
        nextCursorRef: lastPrimary.ref,
        dayKey: activeDayKey,
        hasMore,
        totalChars,
        entries,
        stats: {
            scannedRows,
            exportedEntries: primary.length,
            skippedReasoning,
            skippedTombstoned,
            skippedDiaryOrSecret,
        },
    };
}

export function runFishExportCli(argv: readonly string[]): { code: number; stdout: string; stderr: string } {
    let sourcePath = "";
    let sessionId: string | undefined;
    let afterRef: string | undefined;
    let limitChars: number | undefined;
    let readersLedgerDir: string | undefined;
    let tombstonesDir: string | undefined;
    let outputPath: string | undefined;

    for (let i = 0; i < argv.length; i++) {
        const a = argv[i]!;
        if (a === "--db" || a === "--source") sourcePath = argv[++i] ?? "";
        else if (a === "--session") sessionId = argv[++i];
        else if (a === "--after-ref") afterRef = argv[++i];
        else if (a === "--limit-chars") limitChars = Number(argv[++i] ?? "60000");
        else if (a === "--ledger-dir") readersLedgerDir = argv[++i];
        else if (a === "--tombstones") tombstonesDir = argv[++i];
        else if (a === "--output") outputPath = argv[++i];
        else if (!a.startsWith("-") && !sourcePath) sourcePath = a;
    }

    if (!sourcePath) {
        return {
            code: 2,
            stdout: "",
            stderr: "trillion fish-export: --db <offline-db-or-json> is required\n",
        };
    }

    try {
        if (outputPath) assertOfflineExportPath(outputPath);
        const res = exportOfflineFishSlice({
            sourcePath,
            sessionId,
            afterRef,
            limitChars,
            readersLedgerDir,
            tombstonesDir,
        });
        const json = JSON.stringify(res, null, 2) + "\n";
        if (outputPath) {
            writeFileSync(outputPath, json, "utf8");
        }
        return { code: 0, stdout: json, stderr: "" };
    } catch (err) {
        if (err instanceof FishExportLivePathError) {
            return { code: 2, stdout: "", stderr: `${err.message}\n` };
        }
        return { code: 1, stdout: "", stderr: `trillion fish-export: ${err instanceof Error ? err.message : String(err)}\n` };
    }
}
