// The dsh half of archiving (see src/dsh-archive.ts for the why).
//
// When an agent goes idle and its session surface has grown long, ask the proxy
// for a plan and replace the folded prefix with the planned checkpoint. The
// events are the ones dsh's own compaction writes, in the same order, inside
// the same idle-only maintenance window (input that arrives meanwhile waits).
// The plan is fetched before that window opens: right after the first turn of
// a restart the proxy can be busy with a very long session for a good while,
// and a message sent meanwhile must not wait for it. If one was, the plan is
// dropped and the next idle asks again.
// The originals stay in the session log; only the surface gets shorter.
//
// Everything on the host side is duck-typed: a dsh build that lacks a piece of
// this simply never archives.
import { randomUUID } from "node:crypto";
import { logHostEvent } from "./host-log.js";

/** An archive changes the start of the prompt, so the next request rebuilds
 *  the provider's prompt cache once. Archiving at least this many surface
 *  messages at a time keeps that rare: a session that plays a game all day
 *  adds roughly 700 an hour. */
const MIN_ARCHIVED_NODES = 2000;
/** After an attempt found nothing to archive, wait for this many more. */
const RETRY_GROWTH_NODES = 200;
/** Nobody waits for the plan, so this only bounds a proxy that never answers. */
const PLAN_TIMEOUT_MS = 280_000;

/** dsh's own checkpoint framing (dsh-compaction-basic), so the model and every
 *  plugin that recognises a compaction see what they already know. */
const CHECKPOINT_PREAMBLE = "This is an automatically generated checkpoint condensing an earlier span of the conversation to free up context. Treat the captured context as established background and build on it without restating it. Continue the task directly from the messages that follow, without acknowledging this checkpoint.";
const SUMMARY_OPEN_TAG = "\x3ccompacted-summary>";
const SUMMARY_CLOSE_TAG = "\x3c/compacted-summary>";

type SessionEvent = { seq: number; type?: unknown; data?: unknown };
type ArchivableSession = {
    id?: unknown;
    surface?: { nodes?: readonly number[] };
    eventAt?: (seq: number) => SessionEvent | undefined;
    append?: (type: string, data: unknown, options?: unknown) => { seq: number };
};
type ArchivableAgent = {
    session?: ArchivableSession | undefined;
    runMaintenance?: (job: (signal: AbortSignal) => Promise<void>) => Promise<void>;
};
interface ArchiveDeps {
    /** Proxy origin, or undefined while there is none. */
    base: () => string | undefined;
    /** dsh's session durability checkpoint. */
    flush: (session: object) => unknown;
    enabled?: (id: string) => boolean;
    /** Overrides for tests. */
    minNodes?: number;
    retryGrowth?: number;
    planTimeoutMs?: number;
}

function messageOf(event: SessionEvent | undefined): { content?: unknown; toolCallId?: unknown } | undefined {
    const data = event?.data;
    if (data === null || typeof data !== "object") return undefined;
    const message = (data as { message?: unknown }).message ?? data;
    return message !== null && typeof message === "object" ? (message as { content?: unknown; toolCallId?: unknown }) : undefined;
}

function toolCallIds(event: SessionEvent): unknown[] {
    const content = messageOf(event)?.content;
    return Array.isArray(content) ? content.filter((b) => b !== null && typeof b === "object" && (b as { type?: unknown }).type === "tool-call").map((b) => (b as { id?: unknown }).id) : [];
}

/** The surface span from the first message after the system prompt through the
 *  result of `anchorCallId`; null when that result is missing or not unique,
 *  or a tool call would be cut from its result. A call without any result (a
 *  turn that was cut off) can go with the rest. */
export function archiveSpan(session: ArchivableSession, anchorCallId: string): number[] | null {
    const nodes = session.surface?.nodes;
    if (!nodes || nodes.length === 0 || typeof session.eventAt !== "function") return null;
    const first = session.eventAt(nodes[0]!)?.type === "system/message" ? 1 : 0;
    // From the end: which results have been seen, and who asked for them.
    let end = -1;
    const later = new Set<unknown>();
    for (let i = nodes.length - 1; i >= first; i--) {
        const event = session.eventAt(nodes[i]!);
        if (event === undefined) return null;
        if (event.type === "tool/result") {
            const callId = messageOf(event)?.toolCallId;
            if (callId === anchorCallId) {
                if (end !== -1) return null;
                end = i;
            } else if (end === -1) later.add(callId);
        } else if (event.type === "assistant/message") {
            for (const callId of toolCallIds(event)) if (later.delete(callId) && end !== -1) return null;
        }
    }
    return end === -1 ? null : nodes.slice(first, end + 1);
}

/** The proxy's plan, or why there is none. */
async function requestPlan(base: string, conversationId: string, timeoutMs: number): Promise<{ anchorCallId: string; text: string; tokens: number } | string> {
    const res = await fetch(`${base}/__bili/plugin/archive`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ conversationId }),
        signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return `HTTP ${res.status}`;
    const plan = (await res.json()) as { ok?: unknown; reason?: unknown; at?: unknown; anchorCallId?: unknown; text?: unknown; tokens?: unknown } | null;
    if (plan?.ok !== true || typeof plan.anchorCallId !== "string" || typeof plan.text !== "string") return `${String(plan?.reason ?? "bad plan")}${typeof plan?.at === "string" ? ` at ${plan.at}` : ""}`;
    return { anchorCallId: plan.anchorCallId, text: plan.text, tokens: typeof plan.tokens === "number" && Number.isFinite(plan.tokens) ? Math.max(0, Math.round(plan.tokens)) : 0 };
}

/** Write the checkpoint. No await between the first and the last append: dsh
 *  reads an opened compaction as a lock, so it must always be closed. */
function commitArchive(session: ArchivableSession, append: NonNullable<ArchivableSession["append"]>, span: number[], plan: { text: string; tokens: number }): void {
    const compactionId = randomUUID();
    const lifecycle = { compactionId, turn: null };
    const start = append.call(session, "compaction/start", lifecycle);
    try {
        const range = { start: span[0]!, end: span.at(-1)! };
        const summary = append.call(session, "compaction/summary", {
            compactionId,
            summary: [{ type: "text", text: plan.text }],
            shadowedRange: range,
            shadowedSeqs: span,
            shadowedTokenCount: plan.tokens,
            // No model was called: the text is assembled from existing folds.
            provider: "trillion-context",
            model: "fold-archive",
        });
        append.call(session, "user/message", {
            id: randomUUID(),
            role: "user",
            // One block: the proxy reads every text block as its own message.
            content: [{ type: "text", text: `${CHECKPOINT_PREAMBLE}\n\n${SUMMARY_OPEN_TAG}\n${plan.text}\n${SUMMARY_CLOSE_TAG}` }],
            source: { kind: "compact-checkpoint", compactionId },
        }, {
            surfaceOp: { op: "replace", startSeq: range.start, endSeq: range.end },
            sourceEventSeqs: [start.seq, summary.seq, ...span],
        });
    } catch (err) {
        append.call(session, "compaction/end", { ...lifecycle, error: String(err) });
        throw err;
    }
    append.call(session, "compaction/end", lifecycle);
}

/** Returns the `agent/status` listener. */
export function createDshArchiver(deps: ArchiveDeps): (event: { agent?: unknown; status?: unknown }) => Promise<void> {
    const minNodes = deps.minNodes ?? MIN_ARCHIVED_NODES;
    const retryGrowth = deps.retryGrowth ?? RETRY_GROWTH_NODES;
    const planTimeoutMs = deps.planTimeoutMs ?? PLAN_TIMEOUT_MS;
    const triedAt = new WeakMap<object, number>();
    const asking = new WeakSet<object>();
    return async (event) => {
        if (event?.status !== "idle") return;
        const agent = event.agent as ArchivableAgent | undefined;
        const session = agent?.session;
        const id = session?.id;
        const size = session?.surface?.nodes?.length ?? 0;
        if (!session || typeof id !== "string" || typeof session.append !== "function" || typeof agent?.runMaintenance !== "function" || size < minNodes || asking.has(session)) return;
        if (deps.enabled?.(id) === false) return;
        const last = triedAt.get(session);
        if (last !== undefined && size >= last && size - last < retryGrowth) return;
        const base = deps.base();
        if (base === undefined) return;
        const append = session.append;
        const tail = session.surface?.nodes?.at(-1);
        const nothing = (why: string): void => {
            triedAt.set(session, size);
            logHostEvent("info", "[native-client]", `dsh archive: nothing to do for ${id} (${size} messages; ${why})`);
        };
        const askedAt = Date.now();
        asking.add(session);
        // Every way out that is not `nothing` leaves the next idle free to try again.
        try {
            const plan = await requestPlan(base, id, planTimeoutMs);
            const waited = Date.now() - askedAt;
            if (typeof plan === "string") return nothing(plan);
            await agent.runMaintenance(async (signal) => {
                if (signal.aborted || deps.enabled?.(id) === false) return;
                const nodes = session.surface?.nodes;
                if (nodes?.length !== size || nodes.at(-1) !== tail) {
                    logHostEvent("info", "[native-client]", `dsh archive: ${id} moved on during the ${waited} ms the plan took; the next idle asks again`);
                    return;
                }
                const span = archiveSpan(session, plan.anchorCallId);
                if (!span || span.length < minNodes) return nothing(`could take ${span?.length ?? 0}, waiting for ${minNodes}`);
                triedAt.set(session, size);
                commitArchive(session, append, span, plan);
                await deps.flush(session);
                logHostEvent("info", "[native-client]", `dsh archive: ${span.length} folded message(s) of ${id} left the session surface (${size} before, ${session.surface?.nodes?.length ?? 0} after; plan took ${waited} ms)`);
            });
        } catch (err) {
            // Also the ordinary case of a turn that started first.
            logHostEvent("warn", "[native-client]", `dsh archive skipped for ${id} after ${Date.now() - askedAt} ms: ${String(err)}`);
        } finally {
            asking.delete(session);
        }
    };
}
