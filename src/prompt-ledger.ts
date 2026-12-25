// dsh prompt ledger: which in-history system-prompt updates still carry
// instructions in force.
//
// Since DSH 0.2.3-alpha.1 a changed system prompt is appended as ONLY the
// sections that changed (packages/core/system-prompt/src/admission.ts); a
// complete replacement is flagged `source.reset`. An update is therefore dead
// only once every section it names was sent again later, or a later message
// replaced the whole prompt. Section names live in `message.source`, which the
// wire body does not carry, and the text alone cannot answer the question (a
// section added next to a changed one has no notice of its own). So dsh-native,
// which sees the structured messages on `llm/stream`, computes the verdict and
// ships it to the proxy as short text digests in one loopback header.
//
// The verdict only ever RELEASES a message for folding: a digest the ledger
// does not name (another plugin rewrote the text, the list was capped) stays
// pinned. Imported by both the host bundle and the proxy — keep it leaf-level.

import { createHash } from "node:crypto";

export const PROMPT_LEDGER_HEADER = "x-bili-plugin-prompt-ledger";
export const PROMPT_LEDGER_CAPABILITY = "prompt-ledger-header";

const DIGEST_CHARS = 6;
/** Newest superseded updates listed; older ones stay pinned. Keeps the header
 *  near 6 KB, inside Node's 16 KB limit for a whole header block. */
const MAX_SUPERSEDED = 1000;
const LEDGER_RE = /^1\.((?:[A-Za-z0-9_-]{6})*)\.((?:[A-Za-z0-9_-]{6})*)$/;
const LEDGER_MAX_LENGTH = 12_000;

export interface PromptLedger {
    live: ReadonlySet<string>;
    superseded: ReadonlySet<string>;
}

/** Digest of one update's text. Whitespace-insensitive: adapters join and trim
 *  the section blocks differently. */
export function promptDigest(text: string): string {
    return createHash("sha256").update(text.replace(/\s+/g, " ").trim()).digest("base64url").slice(0, DIGEST_CHARS);
}

function textOf(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((b: { type?: unknown; text?: unknown } | null) => (b?.type === "text" && typeof b.text === "string" ? b.text : ""))
        .filter((t) => t.trim().length > 0)
        .join("\n\n");
}

/** Header value for the `llm/stream` message list, or undefined when it holds
 *  no system prompt (side calls) — the proxy then keeps what it last learned. */
export function promptLedgerHeaderOf(messages: unknown): string | undefined {
    if (!Array.isArray(messages)) return undefined;
    const live = new Set<string>();
    const superseded = new Set<string>();
    const resent = new Set<string>();
    let replaced = false;
    for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i] as { role?: unknown; content?: unknown; source?: { kind?: unknown; reset?: unknown; sections?: unknown } } | null;
        if (m?.role !== "system" || m.source?.kind !== "system-prompt") continue;
        const text = textOf(m.content);
        if (text.length === 0) continue;
        // Hosts before 0.2.3 write no sections: every message is a whole prompt.
        const sections = Array.isArray(m.source.sections) ? (m.source.sections as Array<{ name?: unknown } | null>) : undefined;
        const names = sections?.map((s) => s?.name) ?? [];
        const dead = replaced || (names.length > 0 && names.every((n) => typeof n === "string" && resent.has(n)));
        (dead ? superseded : live).add(promptDigest(text));
        for (const n of names) if (typeof n === "string") resent.add(n);
        if (sections === undefined || m.source.reset === true) replaced = true;
    }
    if (live.size === 0 && superseded.size === 0) return undefined;
    // A text that was superseded and later sent again is in force.
    const dead = [...superseded].filter((d) => !live.has(d)).slice(0, MAX_SUPERSEDED);
    return `1.${[...live].join("")}.${dead.join("")}`;
}

export function parsePromptLedger(value: unknown): PromptLedger | undefined {
    if (typeof value !== "string" || value.length > LEDGER_MAX_LENGTH) return undefined;
    const m = LEDGER_RE.exec(value);
    if (m === null) return undefined;
    const split = (s: string) => new Set(s.match(/.{6}/g) ?? []);
    return { live: split(m[1]!), superseded: split(m[2]!) };
}
