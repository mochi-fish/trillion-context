import type { CompressionState, CoreMessage } from "acp-kernel";
import { isTombstoneHit, type TombstoneSet } from "./tombstones.js";

type ImSendEvidence = { text: string; ack: CoreMessage } & (
    { status: "sent" } | { status: "queued"; chat: string; ticket: string }
);

function canCite(row: CoreMessage, refs: CompressionState["messageRefs"], tombstones: TombstoneSet | null) {
    const ref = refs.byRaw[row.id];
    return !!ref && refs.byRef[ref] === row.id && !isTombstoneHit(tombstones, { ref, msgId: row.id, text: row.text });
}

// An im_send call is a draft until its own bridge receipt. Cite the call
// (where the words are), never infer the author of a decision from it.
export function imSendEvidence(
    messages: Iterable<CoreMessage>, refs: CompressionState["messageRefs"], tombstones: TombstoneSet | null,
): Map<string, ImSendEvidence> {
    const calls = new Map<string, CoreMessage>();
    const receipts = new Map<string, CoreMessage>();
    const ambiguous = new Set<string>();
    for (const m of messages) {
        if (!m.toolCallId) continue;
        const lane = m.role === "assistant" && m.contentType === "tool-call" ? calls
            : m.role === "tool" && m.contentType === "tool-result" ? receipts : null;
        if (!lane) continue;
        if (lane.has(m.toolCallId) || (lane === receipts && !calls.has(m.toolCallId))) ambiguous.add(m.toolCallId);
        lane.set(m.toolCallId, m);
    }
    const evidence = new Map<string, ImSendEvidence>();
    for (const [callId, m] of calls) {
        if (m.toolName !== "im_send" || !m.text || ambiguous.has(callId)) continue;
        const ack = receipts.get(callId);
        if (!ack?.text || (ack.toolName && ack.toolName !== "im_send")) continue;
        let args;
        try {
            args = JSON.parse(m.text);
        } catch {
            continue;
        }
        const input = args?.text_zh_cn ?? args?.text;
        if (typeof input !== "string" || typeof args.chat !== "string" || !args.chat || args.forward) continue;
        if (args.text && args.text_zh_cn && args.text !== args.text_zh_cn) continue;
        // The first bridge accepted only chat/text, trimmed the body and stopped at the address.
        const delivery = `已发到 ${args.chat}`;
        const legacy = ack.text === delivery && Object.keys(args).every(key => key === "chat" || key === "text");
        const text = legacy ? input.trim() : input;
        if (!text || isTombstoneHit(tombstones, { text })) continue;
        if (!canCite(m, refs, tombstones) || !canCite(ack, refs, tombstones)) continue;
        const ref = refs.byRaw[m.id]!;
        const prefix = `${delivery}。`;
        if (legacy || ack.text.startsWith(prefix)) {
            // A replier can send different words after this prefix.
            const suffix = legacy ? "" : ack.text.slice(prefix.length).replace(/^分成 \d+ 条发的。/u, "");
            // Older bridge releases appended one of these fixed stop hints.
            if (suffix && suffix !== "想配张表情包就接着发；没别的要发就停，不用再写什么。" && suffix !== "说完了就直接停，不用再写什么。") continue;
            evidence.set(ref, { text, ack, status: "sent" });
        } else {
            const ticket = /^交给.+看了，还没发出去（教学模式开着，这条是 (t-[\w-]+)）。/u.exec(ack.text)?.[1];
            if (ticket && ack.text.includes(`放行了就照你写的发到 ${args.chat}；`)) {
                evidence.set(ref, { text, ack, status: "queued", chat: args.chat, ticket });
            }
        }
    }
    return evidence;
}

// A review records a choice about the draft, not proof that the draft
// itself was sent. Never expose the replacement text or private rationale.
export function reviewedDraft(
    tools: CoreMessage[], draft: Extract<ImSendEvidence, { status: "queued" }>,
    refs: CompressionState["messageRefs"], tombstones: TombstoneSet | null,
) {
    let review: CoreMessage | undefined;
    let label: string | undefined;
    for (const call of tools) {
        if (call === draft.ack) continue;
        if (call.role === "tool" && call.text?.includes("教学模式开着，这条是 " + draft.ticket + "）")) return;
        if (call.role !== "assistant" || call.contentType !== "tool-call" || call.toolName !== "im_review" || !call.text) continue;
        let args;
        try { args = JSON.parse(call.text); } catch { continue; }
        if (args?.id !== draft.ticket) continue;
        if (review || tools.indexOf(call) < tools.indexOf(draft.ack)) return;
        if (args.pick === "rewrite" && typeof args.text_zh_cn === "string" && args.text_zh_cn.trim()) {
            if (isTombstoneHit(tombstones, { text: args.text_zh_cn })) return;
            label = "自己重写";
        } else if (args.pick === "owner" || args.pick === "cat") label = "采用主人的建议";
        else if (args.pick === "mine") label = "保留原稿";
        else return;
        review = call;
    }
    if (!review || !label) return;
    const pair = tools.filter(m => m.toolCallId === review.toolCallId);
    const ack = pair[1];
    if (pair.length !== 2 || pair[0] !== review || ack?.role !== "tool" || ack.contentType !== "tool-result" || ack.toolName !== "im_review") return;
    const prefix = "已发到 " + draft.chat + "。";
    if (!ack.text?.startsWith(prefix) || !/^(?:分成 [1-9]\d* 条发的。)?$/u.test(ack.text.slice(prefix.length))) return;
    if (!pair.every(row => canCite(row, refs, tombstones))) return;
    return { review, ack, label };
}

export function anchorImQuotes(
    summary: string, covered: string[], messages: ReadonlyMap<string, CoreMessage>,
    refs: CompressionState["messageRefs"], tombstones: TombstoneSet | null,
): string {
    const rows = covered.map(id => messages.get(id)).filter((m): m is CoreMessage => !!m);
    const evidence = imSendEvidence(rows, refs, tombstones);
    if (!evidence.size) return summary;
    const spoken = rows.filter(m => m.contentType === "text" && (m.role === "user" || m.role === "assistant"));
    // Only an exact quote the summarizer already chose. Don't duplicate
    // citations, reproduce new private text, or guess between speakers.
    const cited = new Set(summary.match(/m\d{5,}/g));
    return summary.replace(/(?:「([^」\n]{4,96})」|“([^”\n]{4,96})”)/gu, (quote, a, b) => {
        const literal = a ?? b;
        const hits = [...evidence].filter(([, row]) => row.text.includes(literal));
        if (hits.length !== 1) return quote;
        const [ref, hit] = hits[0]!;
        if (hit.status !== "sent" || cited.has(ref)) return quote;
        const repeats = spoken.filter(m => m.text?.includes(literal));
        if (repeats.length) {
            // The very next assistant text can repeat what she just sent.
            // Cite corroboration only, without choosing which occurrence she meant.
            if (repeats.length !== 1 || repeats[0]!.role !== "assistant") return quote;
            const next = covered.slice(covered.indexOf(hit.ack.id) + 1).find(id => messages.get(id)?.contentType !== "reasoning");
            if (next !== repeats[0]!.id) return quote;
        }
        cited.add(ref);
        return `${quote}（${repeats.length ? "亦见已发 " : ""}${ref}）`;
    });
}
