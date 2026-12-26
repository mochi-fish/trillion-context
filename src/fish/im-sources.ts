import type { CompressionState, CoreMessage } from "acp-kernel";
import { isTombstoneHit, type TombstoneSet } from "./tombstones.js";

type ImSendEvidence = { text: string; ack: CoreMessage; status: "sent" | "queued" };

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
        const prefix = `${delivery}。`;
        let status: ImSendEvidence["status"];
        if (legacy || ack.text.startsWith(prefix)) {
            // A replier can send different words after this prefix.
            const suffix = legacy ? "" : ack.text.slice(prefix.length).replace(/^分成 \d+ 条发的。/u, "");
            // Older bridge releases appended one of these fixed stop hints.
            if (suffix && suffix !== "想配张表情包就接着发；没别的要发就停，不用再写什么。" && suffix !== "说完了就直接停，不用再写什么。") continue;
            status = "sent";
        } else if (/^交给.+看了，还没发出去（教学模式开着，这条是 t-[\w-]+）。/u.test(ack.text)
            && ack.text.includes(`放行了就照你写的发到 ${args.chat}；`)) {
            // A teaching receipt says nothing about a later approval.
            status = "queued";
        } else continue;
        if ([m, ack].some(row => {
            const ref = refs.byRaw[row.id];
            return !ref || refs.byRef[ref] !== row.id || isTombstoneHit(tombstones, { ref, msgId: row.id, text: row.text });
        })) continue;
        evidence.set(refs.byRaw[m.id]!, { text, ack, status });
    }
    return evidence;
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
