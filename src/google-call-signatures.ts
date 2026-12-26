// Gemini 3 and later answer 400 when the first functionCall of a step has no
// thoughtSignature. A history that another model wrote (the user switched
// models mid-conversation) has none, so the switch fails on every retry.
// Google documents a placeholder for exactly this case:
// https://ai.google.dev/gemini-api/docs/generate-content/thought-signatures
// Outbound copies only, and never on a call that already carries a signature.

import type { GoogleContent } from "acp-kernel/wire";

export const FOREIGN_CALL_SIGNATURE = "skip_thought_signature_validator";

/** Gemini models that check signatures: 3 and later, and unversioned aliases
 *  such as gemini-flash-latest. Other models behind this wire get nothing. */
export function checksCallSignatures(model: string | undefined): boolean {
    const id = (model ?? "").toLowerCase();
    const at = id.lastIndexOf("gemini");
    if (at < 0) return false;
    const major = /^gemini-(\d+)/.exec(id.slice(at));
    return major === null || Number(major[1]) >= 3;
}

export function signForeignCalls(contents: GoogleContent[], model: string | undefined): GoogleContent[] {
    if (!checksCallSignatures(model)) return contents;
    let changed = false;
    const out = contents.map((content) => {
        if (content.role !== "model" || !Array.isArray(content.parts)) return content;
        const first = content.parts.findIndex((p) => p?.functionCall !== undefined);
        if (first < 0 || content.parts[first]!.thoughtSignature) return content;
        changed = true;
        return { ...content, parts: content.parts.map((p, i) => i === first ? { ...p, thoughtSignature: FOREIGN_CALL_SIGNATURE } : p) };
    });
    return changed ? out : contents;
}
