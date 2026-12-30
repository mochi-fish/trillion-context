// #3842 — Outbound-invariant judge (the "attribution layer").
//
// Decides, for ONE request, whether bili rewrote the client's own history on
// the way out. It reconciles the INBOUND core (what the client sent) against
// the OUTBOUND core (what bili forwarded) at the kernel canonical-core level
// (#3658) — wire-neutral, so same-wire and cross-wire share one code path.
//
// Invariants (owner design, #3842):
//   I1 (no fold): every inbound stable message appears at the outbound in
//     order, normalized-equal. Only legal diffs: (a) tail appends, (b) the
//     named, count-bounded exemption list — chain checkpoint / acp_summary
//     carriers (outbound-injected, or inbound-ECHOED by stateful hosts, which
//     match their own twin by identity), policy reasoning drops, crush
//     envelopes, CCR-stored tool results (canonical placeholder substitutes
//     the client's full text, #4186), emergency-truncation twins (kernel
//     prefix+marker+suffix clip of the same message, #4186).
//   I2 (fold): all divergence is confined to [earliest-fold-start, end); the
//     bytes before the fold point stay identical, and the fold carrier stays
//     pinned (anchor drift is a violation too).
//   I3 (egress pairing, #4862): the exit body must be protocol-SOUND on its
//     own — every tool-call answered by a same-id tool-result after it, every
//     tool-result preceded by a same-id tool-call. I1/I2 only reconcile
//     entry↔exit continuity, so a fold that eats ONE half of a pair used to
//     judge clean (the folded region is a free zone) right before the upstream
//     answered 400. I3 is exit-internal, fold-split agnostic, and
//     attribution-scoped (a half-pair the client itself sent broken is the
//     host's defect, not bili's).
//
// Single-request independence: the inbound core IS the client ground truth, so
// the judge needs no cross-request state — structurally avoiding the process-
// local seam pairing's restart blindness (#2773).
//
// What the inbound cannot tell is which messages a fold took off the wire. The
// caller can: prepare hands over the inbound positions the session's folds
// cover (`folded`, see foldedInbound), taken from the same state that built the
// request. With it every other message is checked, also behind the first fold,
// each fold must have its own summary on the exit, and a host's own
// summary-shaped message (an archive checkpoint) is a message like any other.
// Without it the judge falls back to reading the exit: the first summary
// carrier marks the fold and everything after it is unchecked. That reading
// fails when the summary travels in the compress call that wrote it (#4311) —
// there is no carrier to find, and every folded message looked dropped.
//
// Division of labor (kept separate on purpose): this judge = attribution
// ("whose fault"); seamLcp (#2131, consecutive outbound-vs-previous-outbound)
// = miss detection ("money lost"). A client restart/id-change passes I1
// correctly yet still breaks the provider prefix cache — that layer owns it.
//
// normalize-on-compare (renderTags=text-only, #2483/#3842): render tags are
// re-stamped onto historical assistant text EVERY request, so they are stripped
// from BOTH sides before comparison. This closes the exemption list WITHOUT
// changing a single outbound byte (zero behavior change).
//
// Pure: no I/O, no mutation. `judgeInboundOutbound` never throws on well-formed
// input; the runtime wrapper records events only and never blocks traffic.

import { baseIdOf, coveredMessageIds, coveredSeqIntervals, isCovered, isCoveredBySeq, parseStoredPlaceholder, type CompressionState, type CoreMessage } from "acp-kernel";
import { openaiToCore, anthropicToCore, googleToCore, type TrillionMessage } from "acp-kernel/wire";
import { log as loggerLog } from "./logger.js";
import { invariantJudgeEnabled } from "./knobs.js";
import { normalizeEchoArtifacts } from "./loop/tag-echo-filter.js";
import { MISSING_RESULT_TEXT } from "./anthropic-tool-pairs.js";
import { responsesToCoreWithToolImages } from "./responses-tool-output.js";
import { scrubLoneSurrogates } from "./text-safe.js";
import { RESPONSES_TURN_SEPARATOR } from "./turn-separator.js";
import { isNudgeEchoText } from "./marker/anchors.js";

// `<acp tokens="N" type="T">ref</acp>`; angle brackets hex-escaped per KDD#2.
// An optional leading newline is consumed too — the renderer injects the tag on
// its own line, so leaving it behind would false-positive every re-tagged turn.
const RENDER_TAG_RE = /\n?\x3cacp\s[^>]*\x3e[\s\S]*?\x3c\/acp\x3e/g;
// The note of src/egress-shed.ts.
const SHED_IMAGE_RE = /\[image: [^\]\n]* omitted for size limit\]/g;
const CHAIN_TAG_PREFIX = "\x3cbili-chain ";
const SUMMARY_MARKER = "[Compressed conversation section]";
// kernel/src/crush.ts CRUSH_KEY — a tool-result decoding to an object with this
// key was legitimately crushed (lossless, deterministic), not rewritten.
const CRUSH_KEY = "__acp_crush";

type ViolationKind =
  | "mid-history-rewrite"
  | "mid-history-drop"
  | "mid-insertion"
  | "fold-boundary-drift"
  | "carrier-drift"
  | "exemption-overflow"
  | "unpaired-tool-call"
  | "unpaired-tool-result";

interface Violation {
  kind: ViolationKind;
  /** Inbound index implicated (-1 when the finding is positional on the exit side). */
  index: number;
  detail: string;
}

export interface JudgeVerdict {
  ok: boolean;
  folded: boolean;
  foldStart?: number;
  matched: number;
  total: number;
  violations: Violation[];
  /** Named-exemption volume consumed this request (#3842 count-bounded list). */
  exempt?: { carrier: number; reasoning: number; crush: number; ccr: number; truncate: number };
  /** Egress lane the verdict came from — main first-send vs loop round-2+. */
  lane?: "main" | "loop";
  /** #4241: true when judged in render-lane tail-fidelity mode (outbound prefix was server-rendered). */
  renderLane?: boolean;
}

/** Inbound position → what keeps the message off the wire: a fold, whose
 *  summary stands in for it, or the absorb tool, whose call stays in the
 *  history and says it itself. */
export type FoldedInbound = ReadonlyMap<number, "block" | "absorbed"> & {
  /** For the positions marked "block": the folds that hide each one. Two folds
   *  can hide the same message; a block a later fold took over is not named.
   *  Without it only the lack of any summary shows. */
  readonly hiddenBy?: ReadonlyMap<number, readonly HidingFold[]>;
};

/** An active fold and what its summary can be recognised by on the exit. */
interface HidingFold {
  summary: string;
  /** Id of the compress call that wrote it. Absent when no call did. */
  callId?: string;
  startRef?: string;
  endRef?: string;
}

const UNNAMED_FOLD: HidingFold = { summary: "" };

interface JudgeOptions {
  // Carriers are few per request; a wider gap than this before the next stable
  // match reads as a rewrite, not an injection. Default 4.
  maxCarrierGap?: number;
  // #3842 named exemptions are COUNT-BOUNDED: carrier/reasoning/crush volume
  // beyond this per request is itself a violation signal (a defect dressing up
  // as exemptions), even when every stable message matched. Default 128 — a
  // steady folded session stays far under it (≈ one carrier per live block +
  // one reasoning item per reasoning turn).
  maxExempt?: number;
  // #4241: when set (a finite number >= 0), THIS turn's outbound prefix was
  // server-rendered (snapshot-render lane) — the raw inbound prefix is NOT a
  // valid baseline (the engine intentionally replaced the covered region with
  // transcript rows + summary carriers). Validate only the client tail
  // entry[renderTailStart..] against the outbound; the rendered prefix is exempt
  // from the frozen-prefix requirement. Absent ⇒ legacy full inbound-vs-outbound.
  renderTailStart?: number;
  // Inbound indexes that folds took off the wire this turn (foldedInbound).
  // Present — even empty — means the caller knows, so everything else must be
  // on the exit. Ignored on a render-lane turn, whose baseline is the rendered
  // view, not the inbound.
  folded?: FoldedInbound;
}

function normText(m: CoreMessage): string {
  // #3938 PR-D closure: normalize by the SAME artifact set the outbound
  // stream filters strip (case-drift #1731, typo drift #673, bare #1881,
  // degen/self-close #2190/#2348, mangled #2066, markers #717, chain carriers
  // #1634, dead ref-close #2862 …) so an echo shape one side legitimately
  // removed can never read as a mid-history rewrite. RENDER_TAG_RE stays as
  // a belt for the kernel's canonical render form.
  // An image left out for the size limit has a note in its place, and half a
  // character is sent as U+FFFD (text-safe.ts): neither is a rewrite.
  const text = (m.text ?? "").replace(RENDER_TAG_RE, "").replace(SHED_IMAGE_RE, "[image]");
  return normalizeEchoArtifacts(scrubLoneSurrogates(text)).trim();
}

function isReasoning(m: CoreMessage): boolean {
  return m.contentType === "reasoning";
}

function isCarrier(m: CoreMessage): boolean {
  if (m.summaryOfBlockId !== undefined) return true;
  const t = m.text ?? "";
  return t.startsWith(CHAIN_TAG_PREFIX) || t.includes(SUMMARY_MARKER);
}

function isSummaryCarrier(m: CoreMessage): boolean {
  if (m.summaryOfBlockId !== undefined) return true;
  const t = m.text ?? "";
  return t.includes(SUMMARY_MARKER) || m.id.startsWith("acp_summary");
}

function isCrushedToolResult(m: CoreMessage): boolean {
  if (m.contentType !== "tool-result") return false;
  const t = (m.text ?? "").trim();
  if (!t.startsWith("{")) return false;
  try {
    const o = JSON.parse(t) as unknown;
    return !!o && typeof o === "object" && Object.hasOwn(o as Record<string, unknown>, CRUSH_KEY);
  } catch {
    return false;
  }
}

// #4186 G2: CCR-stored tool results ride outbound as canonical placeholders
// while the inbound twin is still the client's full text. Recognized via the
// kernel's STRICT whole-body parser (#1456 discipline) — never a substring scan.
function isCcrStoredResult(m: CoreMessage): boolean {
  return m.contentType === "tool-result" && parseStoredPlaceholder(m.text ?? "") !== null;
}

// #4186 G3: emergency truncation (kernel truncateLargeToolOutputs) clips an old
// message to prefix + marker line + suffix. Marker line shape mirrors
// kernel/src/truncate-tools.ts:109 — the token blurb after the marker may drift,
// the "...[truncated for context space]..." line does not. Non-global on purpose:
// at most one marker per message (the kernel skips already-truncated text).
const TRUNCATION_LINE_RE = /\n\.\.\.\[truncated for context space\][^\n]*\n/;

function isTruncationExit(m: CoreMessage): boolean {
  return TRUNCATION_LINE_RE.test(m.text ?? "");
}

// Directional structural proof that b is the sanctioned clip of a: b must be
// prefix(a) + marker + suffix(a), strictly shorter. A fabricated or rewritten
// body containing the marker fails the containment check and stays flagged.
function isTruncatedTwin(a: CoreMessage, b: CoreMessage): boolean {
  const bt = b.text ?? "";
  const m = TRUNCATION_LINE_RE.exec(bt);
  if (!m) return false;
  const strip = (s: string): string => s.replace(RENDER_TAG_RE, "").trim();
  const pre = strip(bt.slice(0, m.index));
  const post = strip(bt.slice(m.index + m[0].length));
  const na = strip(a.text ?? "");
  // The clip can save fewer characters than the number tag adds.
  if (na.length <= strip(bt).length) return false;
  return pre.length > 0 && post.length > 0 && na.startsWith(pre) && na.endsWith(post);
}

function fp(m: CoreMessage): string {
  const id = m.toolCallId ? `#${m.toolCallId}` : "";
  const name = m.contentType === "tool-call" && m.toolName ? `:${m.toolName}` : "";
  const t = normText(m).replace(/\s+/g, " ").trim().slice(0, 80);
  return `${m.role}/${m.contentType}${name}${id}|${t}`;
}

// Identity is content-primary: tool-call ids are re-minted on re-projection
// (#2821) while bytes stay identical, so a differing toolCallId never vetoes a
// content-equal pair (order-centric, KDD#11). toolName stays a hard gate.
function stableEqual(a: CoreMessage, b: CoreMessage): boolean {
  if (a.role !== b.role || a.contentType !== b.contentType) return false;
  if (a.contentType === "tool-call" && a.toolName && b.toolName && a.toolName !== b.toolName) return false;
  if (isCrushedToolResult(b)) return true;
  if (a.contentType === "tool-result" && isCcrStoredResult(b)) return true; // #4186 G2
  if (isTruncatedTwin(a, b)) return true; // #4186 G3
  return a.text === b.text || normText(a) === normText(b);
}

// Lockstep with isMcpTrillionCompress (src/config.ts, #2970/#3222): canonical bare
// form + MCP dialect form only. Inlined (not imported) so the judge stays a
// leaf — pure, no I/O, no config dependency.
function isCompressToolName(toolName: string | undefined): boolean {
  return toolName === "compress" || toolName === "mcp__bili__compress" || toolName === "mcp__trillion__compress";
}

interface PairingState {
  /** ids declared by a tool-call but never answered by a later same-id result. */
  unansweredCallIds: Set<string>;
  /** ids carried by a tool-result but never declared by an earlier same-id call. */
  unopenedResultIds: Set<string>;
}

// Directional pairing walk, kernel-parity (kernel/src/prune.ts
// stripOrphanedToolResults / stripOrphanedToolCalls, #3046): a result is valid
// iff some call with the same id sits EARLIER; a call is valid iff some result
// with the same id sits LATER. Precedence-only — one call answers any number of
// same-id results and vice versa (Agent Teams `name:index` id reuse).
function pairingState(msgs: readonly CoreMessage[]): PairingState {
  const opened = new Set<string>();
  const unopenedResultIds = new Set<string>();
  for (const m of msgs) {
    if (m.contentType === "tool-call" && m.toolCallId) opened.add(m.toolCallId);
    else if (m.contentType === "tool-result" && m.toolCallId && !opened.has(m.toolCallId)) unopenedResultIds.add(m.toolCallId);
  }
  const answered = new Set<string>();
  const unansweredCallIds = new Set<string>();
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i]!;
    if (m.contentType === "tool-result" && m.toolCallId) answered.add(m.toolCallId);
    else if (m.contentType === "tool-call" && m.toolCallId && !answered.has(m.toolCallId)) unansweredCallIds.add(m.toolCallId);
  }
  return { unansweredCallIds, unopenedResultIds };
}

// #4862 I3: egress pairing — see header. Exit-internal, so it applies to every
// mode (legacy full-inbound, render-lane tail) and every lane (main first-send,
// loop rounds 2+): no prefix, rendered or frozen, is exempt from protocol
// soundness. Attribution scoping via the entry pairing state keeps the judge's
// "whose fault" charter: ids the client held paired (or never sent — id
// re-minting renames BOTH halves, #2821, so a re-minted half-pair still fires)
// become bili's the moment the exit ships one side of them alone.
function egressPairingViolations(entry: readonly CoreMessage[], exit: readonly CoreMessage[]): Violation[] {
  const client = pairingState(entry);
  const egress = pairingState(exit);
  const out: Violation[] = [];
  const countUnanswered = (msgs: readonly CoreMessage[], st: PairingState): number =>
    msgs.filter((m) => m.contentType === "tool-call" && m.toolCallId && st.unansweredCallIds.has(m.toolCallId) && !isCompressToolName(m.toolName)).length;
  // Volume guard (#2821): a host that itself ships a half-pair and then has
  // the id re-minted on projection produces exit-unpaired ids the entry never
  // named — per-id indistinguishable from a re-minted pair bili broke. Volume
  // arbitrates: bili can only be at fault for the EXCESS of unanswered calls it
  // ships over the ones the client sent.
  if (countUnanswered(exit, egress) > countUnanswered(entry, client)) {
    exit.forEach((m, i) => {
      if (m.contentType !== "tool-call" || !m.toolCallId || !egress.unansweredCallIds.has(m.toolCallId)) return;
      if (isCompressToolName(m.toolName)) return; // kernel parity: hideConsumedCompressCalls owns these results
      if (client.unansweredCallIds.has(m.toolCallId)) return; // host-sent broken, not ours to flag
      out.push({ kind: "unpaired-tool-call", index: i, detail: `outbound[${i}] tool-call #${m.toolCallId}${m.toolName ? ` (${m.toolName})` : ""} has no same-id tool-result after it — upstream rejects half-pairs with a 400 (#4862)` });
    });
  }
  const countUnopened = (msgs: readonly CoreMessage[], st: PairingState): number =>
    msgs.filter((m) => m.contentType === "tool-result" && m.toolCallId && st.unopenedResultIds.has(m.toolCallId)).length;
  if (countUnopened(exit, egress) > countUnopened(entry, client)) {
    exit.forEach((m, i) => {
      if (m.contentType !== "tool-result" || !m.toolCallId || !egress.unopenedResultIds.has(m.toolCallId)) return;
      if (client.unopenedResultIds.has(m.toolCallId)) return; // host-sent broken, not ours to flag
      out.push({ kind: "unpaired-tool-result", index: i, detail: `outbound[${i}] tool-result #${m.toolCallId} has no same-id tool-call before it — upstream rejects half-pairs with a 400 (#4862)` });
    });
  }
  return out;
}

/** Ids of the compress exchanges in a history. Calls carry the tool's name on
 *  every wire, results only on some. */
function compressCallIds(msgs: readonly CoreMessage[]): Set<string> {
  const ids = new Set<string>();
  for (const m of msgs) {
    if (m.contentType === "tool-call" && m.toolCallId && isCompressToolName(m.toolName)) ids.add(m.toolCallId);
  }
  return ids;
}

function isCompressExchange(m: CoreMessage, callIds: ReadonlySet<string>): boolean {
  if (m.contentType !== "tool-call" && m.contentType !== "tool-result") return false;
  return isCompressToolName(m.toolName) || (m.toolCallId !== undefined && callIds.has(m.toolCallId));
}

/** A host setting without content (an effort level). Of two that a fold leaves
 *  side by side only the last is sent (#5688). */
function isDirective(m: CoreMessage): boolean {
  const raw = (m as TrillionMessage).rawAnthropicMessage as { role?: unknown; content?: unknown } | undefined;
  return raw?.role === "system" && Array.isArray(raw.content) && raw.content.length === 0;
}

/** A summary or chain checkpoint of ours that the host stored and sends back. */
function isEchoedCarrier(m: CoreMessage): boolean {
  if (m.summaryOfBlockId !== undefined || m.id.startsWith("acp_summary")) return true;
  const t = normText(m);
  return t.startsWith(CHAIN_TAG_PREFIX) || t.startsWith(SUMMARY_MARKER);
}

/** Lowest position foldedInbound collected (in ascending order); -1 for none. */
function firstOf(folded: FoldedInbound): number {
  for (const i of folded.keys()) return i;
  return -1;
}

/** Where a fold leaves two of a speaker's texts next to each other, a wire that
 *  allows one text per message carries them as one. Returns the inbound indexes
 *  `x` holds, in full and in order, starting at `i`; empty when it does not.
 *  One text next to empty messages is no join: those have to be sent themselves. */
function joinedTexts(entry: readonly CoreMessage[], due: readonly boolean[], i: number, x: CoreMessage): number[] {
  const held: number[] = [];
  let worded = 0;
  let rest = normText(x);
  for (let at = i; at < entry.length && rest !== ""; at++) {
    if (!due[at]) continue;
    const m = entry[at]!;
    const text = normText(m);
    if (m.role !== x.role || m.contentType !== x.contentType || x.contentType !== "text" || !rest.startsWith(text)) return [];
    held.push(at);
    if (text !== "") worded++;
    rest = rest.slice(text.length).trimStart();
  }
  return rest === "" && worded > 1 ? held : [];
}

const TOOL_UPDATE_LINE_RE = /^\[tool_(?:addition|removal)\]$/gm;

/** A system message in mid-history is legal only in some places. Where a fold,
 *  or a strict server, makes its place illegal, it goes out in the user's voice
 *  with its text blocks intact (healIllegalSystemPositions in the kernel,
 *  systemToUser). Returns how many messages of the exit, from `at`, carry `e`;
 *  0 when they do not. */
function systemCarriedBy(e: CoreMessage, exit: readonly CoreMessage[], at: number): number {
  if (at < exit.length && stableEqual(e, exit[at]!)) return 1;
  let rest = normText(e).replace(TOOL_UPDATE_LINE_RE, "").trim();
  let k = at;
  for (; k < exit.length && rest !== ""; k++) {
    const x = exit[k]!;
    const text = normText(x);
    if (x.role !== "user" || x.contentType !== "text" || text === "" || !rest.startsWith(text)) return 0;
    rest = rest.slice(text.length).trimStart();
  }
  return rest === "" ? k - at : 0;
}

/** Text cut down to its letters and digits, so that a summary compares equal in
 *  a message, in a call's JSON arguments and in JSON inside that JSON. */
function gist(text: string): string {
  return text
    .replace(/\\+u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\+[bfnrt]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

// A call keeps about 200 characters of each summary it wrote
// (hideConsumedCompressCalls in the kernel); this much of the gist fits in.
const SUMMARY_HEAD_LETTERS = 100;
// Our own answers to a compress call that folded nothing.
const NOTHING_FOLDED_RE = /\[Compression (?:FAILED|REFUSED|no-op)\b/i;
// plugin.ts PLUGIN_FOLD_CALLID_PREFIX: an id we made up for a fold whose real
// call id the host did not tell. Its call is known by the range it names.
const MADE_UP_CALL_ID_PREFIX = "plugin_";

/** The entries of a compress call that carry a summary; undefined when the
 *  arguments have another shape. */
function summaryEntries(call: CoreMessage): unknown[] | undefined {
  const text = call.text ?? "";
  try {
    const args = JSON.parse(text.slice(text.indexOf("{"))) as { content?: unknown };
    const content: unknown = typeof args.content === "string" ? JSON.parse(args.content) : args.content;
    if (!Array.isArray(content)) return undefined;
    return content.filter((entry) => typeof (entry as { summary?: unknown } | null)?.summary === "string");
  } catch {
    return undefined;
  }
}

/**
 * Tells for each of `folds` whether something on the exit stands in for it: a
 * rendered summary, or the compress call that wrote it. Where that cannot be
 * told (a summary without text, or one reworded after the call) the answer is
 * yes: a wrong alarm on every turn costs more than a miss.
 */
function standInsOn(exit: readonly CoreMessage[], folds: ReadonlySet<HidingFold>): (fold: HidingFold) => boolean {
  const allCalls = exit.filter((m) => m.contentType === "tool-call" && isCompressToolName(m.toolName));
  const nothingFolded = new Map<string, boolean>(); // ids get reused: every answer has to say so
  for (const m of exit) {
    if (m.contentType !== "tool-result" || !m.toolCallId) continue;
    const says = NOTHING_FOLDED_RE.test((m.text ?? "").replace(RENDER_TAG_RE, "").slice(0, 40));
    nothingFolded.set(m.toolCallId, says && nothingFolded.get(m.toolCallId) !== false);
  }
  const calls = allCalls.filter((m) => nothingFolded.get(m.toolCallId ?? "") !== true);
  const inCalls = calls.map((m) => gist(m.text ?? ""));
  const inTexts = exit.filter((m) => isCarrier(m) && !allCalls.includes(m)).map((m) => gist(m.text ?? ""));
  const headOf = (fold: HidingFold): string => gist(fold.summary.trim().slice(0, 4 * SUMMARY_HEAD_LETTERS)).slice(0, SUMMARY_HEAD_LETTERS);
  const heads = new Map<string, number>();
  for (const fold of folds) heads.set(headOf(fold), (heads.get(headOf(fold)) ?? 0) + 1);

  return (fold) => {
    const head = headOf(fold);
    if (head === "") return inTexts.length > 0 || calls.length > 0;
    // Summaries written to one pattern can start alike. A message holds all of
    // its summary, so there the whole of it tells them apart.
    const own = heads.get(head) === 1 ? head : gist(fold.summary);
    if (inTexts.some((text) => text.includes(own)) || inCalls.some((text) => text.includes(head))) return true;
    if (fold.callId === undefined) return false;
    if (fold.callId.startsWith(MADE_UP_CALL_ID_PREFIX)) {
      const { startRef, endRef } = fold;
      return calls.some(({ text }) => !startRef || !endRef || (text?.includes(startRef) === true && text.includes(endRef)));
    }
    // One call can write several folds and lose the entry of one of them.
    const siblings = [...folds].filter((other) => other.callId === fold.callId).length;
    return allCalls.some((call) => {
      if (call.toolCallId !== fold.callId) return false;
      const entries = summaryEntries(call);
      return entries === undefined || entries.length >= siblings;
    });
  };
}

interface Alignment {
  matched: number;
  total: number;
  violations: Violation[];
}

/**
 * Walk both histories when the caller knows what the folds took away: every
 * other inbound message must reach the exit, in order and normalized-equal, on
 * either side of a fold. Loss and reordering are reported where they happen and
 * the walk picks up again right after, so one bad message is one finding.
 */
function alignKnownFolds(entry: readonly CoreMessage[], exit: readonly CoreMessage[], folded: FoldedInbound): Alignment {
  const violations: Violation[] = [];
  const entryCompress = compressCallIds(entry);
  const exitCompress = compressCallIds(exit);
  // Half of a tool pair is unsendable: once a fold takes one half, or the host
  // never sent it, the other half leaves too. A pair we broke is I3's finding.
  const halves = pairingState(entry.filter((_, i) => !folded.has(i)));
  const due = entry.map((m, i) => {
    if (folded.has(i) || isReasoning(m) || isCompressExchange(m, entryCompress) || isDirective(m)) return false;
    if (m.toolCallId && m.contentType === "tool-call" && halves.unansweredCallIds.has(m.toolCallId)) return false;
    if (m.toolCallId && m.contentType === "tool-result" && halves.unopenedResultIds.has(m.toolCallId)) return false;
    return !isEchoedCarrier(m);
  });
  const orphans = new Set(entry.filter((m, i) => !due[i] && m.contentType === "tool-result" && m.toolCallId && halves.unopenedResultIds.has(m.toolCallId)).map((m) => normText(m) || MISSING_RESULT_TEXT));
  // What we write into a history to keep a strict wire happy: an answer to a
  // call that never got one, a user turn between two assistant turns, a result
  // without its call as plain text (a placeholder when it was empty).
  const ours = (x: CoreMessage): boolean => {
    if (isReasoning(x) || isCarrier(x) || isCompressExchange(x, exitCompress)) return true;
    if (x.contentType === "tool-result") return normText(x) === MISSING_RESULT_TEXT && x.toolCallId !== undefined && halves.unansweredCallIds.has(x.toolCallId);
    return x.role === "user" && x.contentType === "text" && (normText(x) === RESPONSES_TURN_SEPARATOR || orphans.has(normText(x)));
  };
  // Results are sent directly behind their call, in front of whatever the host
  // has between the two (repairAnthropicToolPairs).
  const pulledUp = (k: number, after: number): number | undefined => {
    const id = exit[k]!.toolCallId;
    if (exit[k]!.contentType !== "tool-result" || id === undefined) return undefined;
    let call = k - 1;
    while (call >= 0 && exit[call]!.toolCallId !== undefined && !(exit[call]!.contentType === "tool-call" && exit[call]!.toolCallId === id)) call--;
    if (call < 0 || exit[call]!.toolCallId !== id) return undefined;
    const at = entry.findIndex((m, i) => i > after && due[i] === true && m.toolCallId === id && stableEqual(m, exit[k]!));
    return at < 0 ? undefined : at;
  };

  // Only a mismatch needs to look further than the next message.
  const keyOf = (m: CoreMessage): string => `${m.role}\u0000${m.contentType}\u0000${m.contentType === "tool-call" ? m.toolName ?? "" : ""}\u0000${normText(m)}`;
  const positions = (msgs: readonly CoreMessage[], counts: (i: number) => boolean): Map<string, number[]> => {
    const out = new Map<string, number[]>();
    msgs.forEach((m, i) => {
      if (!counts(i)) return;
      const key = keyOf(m);
      const at = out.get(key);
      if (at) at.push(i);
      else out.set(key, [i]);
    });
    return out;
  };
  let dueAt: Map<string, number[]> | undefined;
  let spareAt: Map<string, number[]> | undefined;
  let exitAt: Map<string, number[]> | undefined;

  let matched = 0;
  let total = 0;
  let j = 0;
  let last = -1; // inbound index of the last match
  for (let i = 0; i < entry.length; i++) {
    if (!due[i]) continue;
    const e = entry[i]!;
    total++;
    let k = j;
    let carriedBy = 0; // messages of the exit that hold e
    for (; k < exit.length; k++) {
      const x = exit[k]!;
      carriedBy = e.role === "system" ? systemCarriedBy(e, exit, k) : Number(stableEqual(e, x));
      if (carriedBy > 0) break;
      if (ours(x)) continue;
      const answer = pulledUp(k, i);
      if (answer !== undefined) {
        due[answer] = false;
        matched++;
        total++;
        j = k + 1;
        continue;
      }
      // What did not have to be sent may still have been, in its place.
      spareAt ??= positions(entry, (at) => !due[at]);
      if (!spareAt.get(keyOf(x))?.some((at) => at > last)) break;
    }
    if (carriedBy > 0) {
      matched++;
      last = i;
      j = k + carriedBy;
      continue;
    }
    if (k === exit.length) {
      violations.push({ kind: "mid-history-drop", index: i, detail: `inbound[${i}] ${fp(e)} absent from outbound` });
      continue;
    }
    const x = exit[k]!;
    const joined = joinedTexts(entry, due, i, x);
    if (joined.length > 0) {
      matched += joined.length;
      total += joined.length - 1;
      i = last = joined.at(-1)!;
      j = k + 1;
      continue;
    }
    dueAt ??= positions(entry, (at) => due[at]!);
    exitAt ??= positions(exit, () => true);
    // Short messages repeat ("ok"), so a twin further on proves little: when the
    // histories agree again right after, this one message was replaced.
    let nextDue = i + 1;
    while (nextDue < entry.length && !due[nextDue]) nextDue++;
    let nextExit = k + 1;
    while (nextExit < exit.length && ours(exit[nextExit]!)) nextExit++;
    const replaced = nextDue === entry.length || nextExit === exit.length
      ? nextDue === entry.length && nextExit === exit.length
      : stableEqual(entry[nextDue]!, exit[nextExit]!);
    const again = replaced ? undefined : exitAt.get(keyOf(e))?.find((at) => at > k);
    const xInbound = dueAt.get(keyOf(x));
    const resume = replaced ? undefined : xInbound?.find((at) => at > i && due[at]);
    if (resume !== undefined && (again === undefined || resume - i <= again - k)) {
      let lost = 0;
      for (let at = i; at < resume; at++) if (due[at]) lost++;
      violations.push({ kind: "mid-history-drop", index: i, detail: `inbound[${i}] ${fp(e)} absent from outbound${lost > 1 ? ` (${lost} messages in a row)` : ""}` });
      total += lost - 1;
      i = resume - 1;
      j = k;
    } else if (again !== undefined) {
      violations.push({ kind: "mid-insertion", index: i, detail: `${xInbound ? "inbound message out of order" : "unexplained outbound element"} before inbound[${i}]: ${fp(x)}` });
      total--;
      i--;
      j = again;
    } else {
      const twin = x.role === e.role && x.contentType === e.contentType;
      violations.push({ kind: twin ? "mid-history-rewrite" : "mid-history-drop", index: i, detail: `inbound[${i}] ${fp(e)} ${twin ? `became ${fp(x)}` : "absent from outbound"}` });
      j = twin || replaced ? k + 1 : k;
    }
  }
  const hiddenBy = folded.hiddenBy ?? new Map([...folded].filter(([, by]) => by === "block").map(([i]) => [i, [UNNAMED_FOLD]]));
  // Of the folds that hide a message one has to speak for it: where a fold lies
  // in another one, the outer summary covers the inner one as well.
  const folds = new Set([...hiddenBy.values()].flat());
  const standsIn = standInsOn(exit, folds);
  const missing = new Set([...folds].filter((fold) => !standsIn(fold)));
  const losses = new Map<HidingFold, { index: number; count: number }>();
  for (const [index, by] of missing.size > 0 ? hiddenBy : []) {
    if (!by.every((fold) => missing.has(fold))) continue;
    const loss = losses.get(by.at(-1)!);
    if (loss) loss.count++;
    else losses.set(by.at(-1)!, { index, count: 1 });
  }
  for (const { index, count } of losses.values()) {
    violations.push({ kind: "mid-history-drop", index, detail: `${count} folded message(s) left the wire and no summary stands in for them` });
  }
  return { matched, total, violations };
}

/**
 * The inbound positions this session's folds keep off the wire: what prune and
 * the absorb view remove, read from the state they work with. Take it in the
 * same turn that builds the request — a later compress would name messages this
 * request still carries. Undefined when the judge is off.
 */
export function foldedInbound(msgs: readonly CoreMessage[], state: CompressionState): FoldedInbound | undefined {
  if (!armed()) return undefined;
  const foldsOf = new Map<string, HidingFold[]>(); // by message id
  const spans: { fold: HidingFold; intervals: ReturnType<typeof coveredSeqIntervals> }[] = [];
  for (const block of state.blocks) {
    if (!block.active) continue;
    const alone = { ...state, blocks: [block] };
    const fold: HidingFold = { summary: block.summary ?? "", callId: block.compressCallId, startRef: block.startRef, endRef: block.endRef };
    const only = [fold];
    for (const id of new Set([...coveredMessageIds(alone)].map(baseIdOf))) {
      const others = foldsOf.get(id);
      foldsOf.set(id, others ? [...others, fold] : only);
    }
    const intervals = coveredSeqIntervals(alone);
    if (intervals.length > 0) spans.push({ fold, intervals });
  }
  const absorbed = new Set<string>();
  for (const { callMessageId, resultMessageId } of state.absorbed ?? []) {
    if (callMessageId) absorbed.add(baseIdOf(callMessageId));
    if (resultMessageId) absorbed.add(baseIdOf(resultMessageId));
  }
  const hiddenBy = new Map<number, readonly HidingFold[]>();
  const out = Object.assign(new Map<number, "block" | "absorbed">(), { hiddenBy });
  if (foldsOf.size === 0 && spans.length === 0 && absorbed.size === 0) return out;
  // The opening user message is sent even when a fold covers it (#3642: all of
  // its parts).
  const opening = msgs.findIndex((m) => m.role === "user");
  const openingWire = opening < 0 ? undefined : wireIndexOf(msgs[opening]!);
  msgs.forEach((m, i) => {
    if (i === opening || (m.role === "user" && openingWire !== undefined && wireIndexOf(m) === openingWire)) return;
    let by = foldsOf.get(baseIdOf(m.id)) ?? [];
    for (const { fold, intervals } of spans) {
      if (isCoveredBySeq(m.ledgerSeq, intervals) && !by.includes(fold)) by = [...by, fold];
    }
    if (by.length > 0) {
      out.set(i, "block");
      hiddenBy.set(i, by);
    } else if (isCovered(m.id, absorbed)) out.set(i, "absorbed");
  });
  return out;
}

const wireIndexOf = (m: CoreMessage): number | undefined => (m as TrillionMessage).wireIndex;

/**
 * Reconcile one request's inbound core against its outbound core. Returns a
 * structured verdict; never throws on well-formed input. On a corrupted stream
 * it may report several related violations — `ok` is authoritative, details aid triage.
 */
export function judgeInboundOutbound(
  entry: readonly CoreMessage[],
  exit: readonly CoreMessage[],
  opts: JudgeOptions = {},
): JudgeVerdict {
  const maxGap = opts.maxCarrierGap ?? 4;
  const maxExempt = opts.maxExempt ?? 128;
  const violations: Violation[] = [];
  let matched = 0;
  let total = 0;

  // The fold point is the first summary carrier; everything before it is the
  // frozen prefix (must match), everything from it on is the fold/tail (free).
  const sumIdx = exit.findIndex(isSummaryCarrier);
  let foldStart = -1;

  // #4241 render-lane tail-fidelity: when THIS turn's outbound prefix was
  // server-rendered (snapshot render active), the raw inbound prefix is NOT a
  // valid baseline — the engine intentionally replaced the covered region with
  // transcript rows + summary carriers (defined behavior, not a rewrite). Only
  // the client tail (entry[rts..]) is promised byte-intact, so validate exactly
  // that, in order; the rendered prefix is exempt from the frozen-prefix rule.
  // A real tail corruption/drop/reorder still goes red — I2 stays armed on the
  // part the render owns verbatim. Cross-turn prefix stability is seamLcp's /
  // shadow's job (outbound-vs-previous-outbound), not this inbound-vs-outbound.
  const rts = opts.renderTailStart;
  const renderLane = typeof rts === "number" && Number.isFinite(rts) && rts >= 0;
  const known = renderLane ? undefined : opts.folded;
  const folded = known !== undefined ? known.size > 0 : sumIdx !== -1;
  const freezeEnd = folded ? sumIdx : exit.length;

  let j = 0;
  if (known !== undefined) {
    const aligned = alignKnownFolds(entry, exit, known);
    ({ matched, total } = aligned);
    violations.push(...aligned.violations);
    foldStart = firstOf(known);
  } else if (renderLane) {
    let located = false; // have we matched at least one tail message yet?
    for (let i = rts!; i < entry.length; i++) {
      const e = entry[i];
      if (isReasoning(e)) continue;
      total++;
      const eCarrier = isCarrier(e);
      let found = -1;
      let nearTwin = false;
      let scanned = 0;
      // Until the tail is located, the scan spans the whole outbound (it must
      // cross the entire server-rendered prefix); once located, tail messages
      // are contiguous and the normal carrier-gap budget applies again.
      const cap = located ? maxGap : Number.POSITIVE_INFINITY;
      for (let k = j; k < exit.length; k++) {
        const x = exit[k];
        if (isReasoning(x)) continue;
        if (!eCarrier && isCarrier(x)) continue;
        scanned++;
        if (scanned > cap) break;
        if (stableEqual(e, x)) { found = k; break; }
        if (x.role === e.role && x.contentType === e.contentType && (!e.toolCallId || !x.toolCallId || x.toolCallId === e.toolCallId)) nearTwin = true;
      }
      if (found < 0) {
        violations.push({ kind: nearTwin ? "mid-history-rewrite" : "mid-history-drop", index: i, detail: `tail inbound[${i}] ${fp(e)} absent from outbound` });
        j++; // soft resync: one bad cell must not cascade into a total unfold (#2821)
        continue;
      }
      // Insertions count only AFTER the tail is located — the server prefix
      // before the first match is legitimately present, never an insertion.
      if (located) {
        for (let k = j; k < found; k++) {
          const x = exit[k];
          if (!isCarrier(x) && !isReasoning(x)) {
            violations.push({ kind: "mid-insertion", index: i, detail: `unexplained outbound element before tail inbound[${i}]: ${fp(x)}` });
          }
        }
      }
      matched++;
      j = found + 1;
      located = true;
    }
    foldStart = rts! > 0 ? 0 : -1;
  } else {
    for (let i = 0; i < entry.length; i++) {
      const e = entry[i];
      if (isReasoning(e)) continue;
      if (folded && j >= freezeEnd) { foldStart = i; break; } // remainder is the folded region
      total++;

      // Stateful hosts re-send previously-injected carriers in their inbound
      // history; such an entry must match its own twin by identity — skipping
      // exit carriers for it would false-positive every steady-state post-fold
      // turn. The gap budget counts NON-carrier elements only: a stack of
      // injected carriers between stable messages is exempt volume, not drift.
      const eCarrier = isCarrier(e);
      let found = -1;
      let nearTwin = false;
      let scanned = 0;
      for (let k = j; k < freezeEnd; k++) {
        const x = exit[k];
        if (isReasoning(x)) continue;
        if (!eCarrier && isCarrier(x)) continue;
        scanned++;
        if (scanned > maxGap) break;
        if (stableEqual(e, x)) { found = k; break; }
        if (x.role === e.role && x.contentType === e.contentType && (!e.toolCallId || !x.toolCallId || x.toolCallId === e.toolCallId)) nearTwin = true;
      }

      if (found < 0) {
        violations.push({
          kind: nearTwin ? "mid-history-rewrite" : "mid-history-drop",
          index: i,
          detail: `inbound[${i}] ${fp(e)} absent from outbound frozen prefix`,
        });
        j++; // soft resync: one bad cell must not cascade into a total unfold (#2821)
        continue;
      }

      for (let k = j; k < found; k++) {
        const x = exit[k];
        if (!isCarrier(x) && !isReasoning(x)) {
          violations.push({ kind: "mid-insertion", index: i, detail: `unexplained outbound element before inbound[${i}]: ${fp(x)}` });
        }
      }
      matched++;
      j = found + 1;
    }

    // Carrier pinning (I2): a non-carrier element sitting before the fold carrier
    // that exceeds the matched frozen prefix means the anchor drifted.
    // Counted from where the walk stopped: `matched` leaves out the reasoning it
    // passed, and pointed at elements that had matched.
    if (folded) {
      for (let k = j; k < sumIdx; k++) {
        const x = exit[k];
        if (!isCarrier(x) && !isReasoning(x)) {
          violations.push({ kind: "carrier-drift", index: -1, detail: `element before fold carrier at outbound[${k}]: ${fp(x)}` });
          break;
        }
      }
    }
  }

  // The named exemptions are COUNT-BOUNDED (#3842): the ledger is the whole
  // outbound exempt volume (carriers + policy reasoning drops + crush
  // envelopes), independent of matching — a defect mass-producing exempt-
  // looking elements surfaces even when every stable message matched. What the
  // client sent itself is not something we produced: a long thinking session
  // resends hundreds of reasoning items every turn.
  const carrierExempt = exit.filter(isCarrier).length;
  const reasoningExempt = exit.filter(isReasoning).length;
  const crushExempt = exit.filter(isCrushedToolResult).length;
  const ccrExempt = exit.filter(isCcrStoredResult).length;
  const truncateExempt = exit.filter(isTruncationExit).length;
  const produced = (now: number, is: (m: CoreMessage) => boolean): number => (now === 0 ? 0 : Math.max(0, now - entry.filter(is).length));
  const exemptTotal = produced(carrierExempt, isCarrier) + produced(reasoningExempt, isReasoning) + produced(crushExempt, isCrushedToolResult)
    + produced(ccrExempt, isCcrStoredResult) + produced(truncateExempt, isTruncationExit);
  if (exemptTotal > maxExempt) {
    violations.push({
      kind: "exemption-overflow",
      index: -1,
      detail: `named-exemption volume ${exemptTotal} exceeds cap ${maxExempt} (carrier=${carrierExempt} reasoning=${reasoningExempt} crush=${crushExempt} ccr=${ccrExempt} truncate=${truncateExempt})`,
    });
  }

  // #4862 I3: egress pairing is exit-internal and fold-split agnostic — the
  // folded region stops being a free zone for protocol structure.
  violations.push(...egressPairingViolations(entry, exit));

  return {
    ok: violations.length === 0,
    folded,
    ...(folded && foldStart >= 0 ? { foldStart } : {}),
    matched,
    total,
    violations,
    exempt: { carrier: carrierExempt, reasoning: reasoningExempt, crush: crushExempt, ccr: ccrExempt, truncate: truncateExempt },
    ...(renderLane ? { renderLane: true } : {}),
  };
}

// --- Runtime wiring (advisory, armed by default — #3938 decision ②) --------
// L1 advisory: armed by default (invariantJudgeEnabled knob: env
// TRILLION_INVARIANT_JUDGE=0/false or config diagnostics.invariantJudge=false to
// disarm). It reconciles every request through the real path, reports verdicts
// to the sink (default: violations at warn, clean verdicts at debug), and
// never mutates the body or throws out. Owner design: #3842, enablement
// decision recorded in #3938.
interface InvariantJudgeInput {
  /** fork (M8): the alias fields prepare read as reasoning_content — the exit
   *  body is re-parsed with the same aliases (absent = upstream parse). */
  openaiReasoningAliases?: readonly string[];
  /** Inbound cores (what the client sent) — already computed by prepare. */
  originalMessages?: readonly CoreMessage[];
  /** Outbound request body (the exact bytes forwarded) — re-parsed to core here. */
  body?: string | Buffer;
  /** #2078 handoff: the caller's pre-parsed form of `body` (same bytes —
   *  projecting it is identical to re-parsing the string). null means the
   *  caller's parse already failed (skip, exactly like an unparseable body);
   *  undefined means parse `body` here (legacy callers). */
  parsed?: Record<string, unknown> | null;
  protocol?: string;
  sessionId?: string;
  /** #4241: set when prepare's snapshot render served this turn's outbound prefix —
   *  the first client index of the live tail; the judge then validates only that
   *  suffix against the outbound (the rendered prefix is exempt). Absent ⇒ legacy. */
  renderTailStart?: number;
  /** foldedInbound of the turn that built this body. */
  folded?: FoldedInbound;
}

// Re-parse the ACTUAL outbound body through its own wire codec so the exit side
// reflects exactly what crossed the wire. prepare builds the body from
// rebuiltMessages, NOT from processedMessages — comparing those internal
// snapshots diverges for reasons unrelated to the invariant (token estimation,
// ref re-minting, ordering repairs). Same codec on both sides ⇒ directly
// comparable and wire-neutral, which is also what makes cross-wire work.
function parseExitCores(body: string | Buffer | undefined, protocol: string | undefined, parsed?: Record<string, unknown> | null, reasoningAliases?: readonly string[]): CoreMessage[] | null {
  if (!body || !protocol) return null;
  let value: unknown = parsed;
  if (value === undefined) {
    const text = typeof body === "string" ? body : body.toString("utf8");
    try { value = JSON.parse(text); } catch { return null; }
  }
  try {
    switch (protocol) {
      case "openai": return (reasoningAliases !== undefined ? openaiToCore(value as Parameters<typeof openaiToCore>[0], { reasoningAliases }) : openaiToCore(value as Parameters<typeof openaiToCore>[0])).msgs;
      case "anthropic": return anthropicToCore(value as Parameters<typeof anthropicToCore>[0]).msgs;
      case "responses": return responsesToCoreWithToolImages(value as Parameters<typeof responsesToCoreWithToolImages>[0]).msgs;
      case "google": {
        // A CloudCode loop round goes out in its envelope (#3280).
        const { contents, request } = (value ?? {}) as { contents?: unknown; request?: unknown };
        return googleToCore((contents === undefined && request ? request : value) as Parameters<typeof googleToCore>[0]).msgs;
      }
      default: return null;
    }
  } catch { return null; }
}

type Sink = (v: JudgeVerdict) => void;
// Test-only fault injector: simulates a bili defect in the exit core so the
// wired path can be proven to detect it without depending on an unfixed bug.
// It operates on a throwaway copy — the relayed body is never touched.
type Fault = (exitCores: CoreMessage[]) => CoreMessage[];
let armedOverride: boolean | null = null;
let sink: Sink | null = null;
let fault: Fault | null = null;

function defaultSink(sessionId: string | undefined, lane: "main" | "loop"): Sink {
  return (v) => {
    const where = `[${sessionId ?? "unknown"}] [invariant-judge${v.lane ? `/${v.lane}` : ``}]`;
    if (!v.ok) {
      const head = v.violations[0];
      // #4862: label by the invariant that actually fired — an I3 pairing
      // violation on a non-folded request must not read as "I1".
      const inv = head.kind === "unpaired-tool-call" || head.kind === "unpaired-tool-result" ? 3 : v.folded ? 2 : 1;
      loggerLog("warn", `${where} I${inv} violation: ${head.kind} @${head.index} — ${head.detail} (${v.violations.length} finding(s), matched ${v.matched}/${v.total}${v.exempt ? `, exempt carrier=${v.exempt.carrier} reasoning=${v.exempt.reasoning} crush=${v.exempt.crush} ccr=${v.exempt.ccr} truncate=${v.exempt.truncate}` : ``})`);
    } else {
      loggerLog("debug", `${where} clean ${v.folded ? "fold" : "growth"} verdict: matched ${v.matched}/${v.total}${v.exempt ? `, exempt carrier=${v.exempt.carrier} reasoning=${v.exempt.reasoning} crush=${v.exempt.crush} ccr=${v.exempt.ccr} truncate=${v.exempt.truncate}` : ``}`);
    }
  };
}

export function _setInvariantJudgeForTest(enabled: boolean, s?: Sink): void {
  armedOverride = enabled ? true : false;
  sink = enabled ? (s ?? null) : null;
}

export function _setInvariantJudgeFaultForTest(fn?: Fault | null): void {
  fault = fn ?? null;
}

function armed(): boolean {
  if (armedOverride !== null) return armedOverride;
  return invariantJudgeEnabled();
}

// The verdict is advisory and the caller runs it just before the send, so on a
// large body its full reconciliation (~0.3s at 2 MB out / 30K messages in) is
// pure added latency. Past this size it waits until the bytes are on their way
// and the upstream is busy with the prompt; both arrays it reads are settled by
// the time the caller hands them over.
const JUDGE_DEFER_BODY_CHARS = 1024 * 1024;
const JUDGE_DEFER_MS = 1_000;

export function maybeRunInvariantJudge(input: InvariantJudgeInput): void {
  if (!armed()) return;
  if ((input.body?.length ?? 0) >= JUDGE_DEFER_BODY_CHARS) {
    setTimeout(() => runInvariantJudge(input), JUDGE_DEFER_MS).unref();
    return;
  }
  runInvariantJudge(input);
}

function runInvariantJudge(input: InvariantJudgeInput): void {
  try {
    const entry = input.originalMessages ?? [];
    const exitCores0 = parseExitCores(input.body, input.protocol, input.parsed, input.openaiReasoningAliases);
    if (!exitCores0) return; // unparseable/unknown wire → skip, never false-positive
    const exitCores = fault ? fault([...exitCores0]) : exitCores0;
    const v = judgeInboundOutbound(entry, exitCores, { renderTailStart: input.renderTailStart, folded: input.folded });
    // Every judged request reports its verdict (ok or not): consumers must be
    // able to see folded-but-clean traffic too, not just violations — that is
    // how the live I2 path proves a real fold stayed green (#3842).
    (sink ?? defaultSink(input.sessionId, "main"))({ ...v, lane: "main" });
  } catch {
    // advisory layer: a judge failure must never disturb the request
  }
}

// Loop rounds 2+ rebuild the body from bili's OWN accumulated state, not from
// the client's inbound — the entry ground truth for them is the PREVIOUS
// outbound (I1: only tail appends + named exemptions may differ). `prev` is
// the last sent body's retained full copy (clipped/oversized bodies are
// absent and the check silently skips — no false positives from partial
// forensics). Same-wire by construction; a mid-session wire switch fails the
// parse/pair loudly, which is exactly the #3849 signal.
export function maybeJudgeContinuity(
  prev: string | Buffer | null | undefined,
  body: string | Buffer,
  protocol: string | undefined,
  sessionId?: string,
): void {
  if (!armed() || !prev) return;
  try {
    // The nudge at the end of a request is ours and meant for that one only.
    const entry = parseExitCores(prev, protocol)?.filter((m) => m.role !== "user" || !isNudgeEchoText(m.text ?? ""));
    const exitCores0 = parseExitCores(body, protocol);
    if (!entry || !exitCores0) return;
    const exitCores = fault ? fault([...exitCores0]) : exitCores0;
    const v = judgeInboundOutbound(entry, exitCores);
    (sink ?? defaultSink(sessionId, "loop"))({ ...v, lane: "loop" });
  } catch {
    // advisory layer: a judge failure must never disturb the request
  }
}
