// The outbound judge when the caller tells it what the folds took away
// (foldedInbound). A summary can travel in the compress call that wrote it
// (#4311), so the exit alone does not show where a fold is. The wired half, on
// every wire and through an archive, is in tests/dsh-archive.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createInitialState, type CompressionBlock, type CompressionState, type CoreMessage } from "acp-kernel";
import { _setInvariantJudgeForTest, foldedInbound, judgeInboundOutbound, type FoldedInbound, type JudgeVerdict } from "../src/invariant-judge.ts";

let next = 0;
const say = (role: "user" | "assistant", text: string, more: Partial<CoreMessage> = {}): CoreMessage => ({ id: `h_${String(next++).padStart(16, "0")}`, role, contentType: "text", text, ...more });
const think = (text: string): CoreMessage => say("assistant", text, { contentType: "reasoning" });
const call = (id: string, name = "run"): CoreMessage => say("assistant", `{"call":"${id}"}`, { contentType: "tool-call", toolName: name, toolCallId: id });
const result = (id: string, text = `result of ${id}`): CoreMessage => ({ ...say("user", text), role: "tool", contentType: "tool-result", toolCallId: id });
const tagged = (m: CoreMessage, ref: string): CoreMessage => ({ ...m, text: `\x3cacp tokens="5" type="text">${ref}\x3c/acp>\n${m.text}` });

/** ask/answer pairs: u0 a0 u1 a1 … */
const talk = (n: number): CoreMessage[] => Array.from({ length: n }, (_, i) => [say("user", `question ${i}`), say("assistant", `answer ${i}`)]).flat();
const range = (from: number, to: number): Set<number> => new Set(Array.from({ length: to - from + 1 }, (_, i) => from + i));
const without = (msgs: CoreMessage[], gone: ReadonlySet<number>): CoreMessage[] => msgs.filter((_, i) => !gone.has(i));
const judge = (entry: CoreMessage[], exit: CoreMessage[], folded: ReadonlySet<number>, by: "block" | "absorbed" = "block"): JudgeVerdict =>
    judgeInboundOutbound(entry, exit, { folded: new Map([...folded].map((i) => [i, by])) });
const kinds = (...args: Parameters<typeof judge>): string[] => judge(...args).violations.map((v) => `${v.kind}@${v.index}`);

const block = (over: Partial<CompressionBlock>): CompressionBlock => ({ blockId: "b1", active: true, summary: "s", effectiveMessageIds: [], directMessageIds: [], ...over }) as CompressionBlock;
const stateWith = (blocks: CompressionBlock[], over: Partial<CompressionState> = {}): CompressionState => ({ ...createInitialState(), blocks, ...over });

/** What the session says of `entry` when each fold hides the messages `from` to `to`. */
function hiddenIn(entry: CoreMessage[], folds: (Partial<CompressionBlock> & { from: number; to: number })[]): FoldedInbound {
    _setInvariantJudgeForTest(true);
    try {
        return foldedInbound(entry, stateWith(folds.map(({ from, to, ...over }, i) => block({ blockId: `b${i + 1}`, effectiveMessageIds: entry.slice(from, to + 1).map((m) => m.id), ...over }))))!;
    } finally {
        _setInvariantJudgeForTest(false);
    }
}
/** Everything `folded` leaves in place, with `more` put behind the opening message. */
const sentWith = (entry: CoreMessage[], folded: FoldedInbound, ...more: CoreMessage[]): CoreMessage[] => [entry[0]!, ...more, ...entry.slice(1).filter((_, i) => !folded.has(i + 1))];
const losses = (entry: CoreMessage[], folded: FoldedInbound, ...more: CoreMessage[]): string[] =>
    judgeInboundOutbound(entry, sentWith(entry, folded, ...more), { folded }).violations.map((v) => `${v.kind}@${v.index}: ${/^\d+/.exec(v.detail)?.[0]}`);
const ONE = "The first part was about the garden. " + "They compared \"early\" and late kinds,\nwhat to sow in März, and 什么时候浇水. ".repeat(8);
const TWO = "Later on they planned a journey. " + "By train as far as the coast,\nthen on foot. ".repeat(8);
const rendered = (...summaries: string[]): CoreMessage => say("user", summaries.map((s, i) => `[Compressed conversation section] [b${i + 1}] — topic ${i}\n${s.trim()}`).join("\n\n"));
/** The compress call as it is sent later: each summary cut short, `nested` when the model wrote the list as a string. */
const wrote = (id: string, summaries: string[], nested = false, answer = "[Compressed → 1 block(s)]"): CoreMessage[] => {
    const content = summaries.map((s, i) => ({ startId: `m0000${i}`, endId: `m0001${i}`, summary: `${s.slice(0, 199)}…` }));
    return [{ ...call(id, "compress"), text: JSON.stringify({ topic: "t", content: nested ? JSON.stringify(content) : content }) }, result(id, answer)];
};

test("each fold needs a summary of its own, in a message or in the call that wrote it", () => {
    const entry = talk(20);
    const folded = hiddenIn(entry, [{ from: 2, to: 9, summary: ONE, compressCallId: "fold_1" }, { from: 20, to: 29, summary: TWO, compressCallId: "fold_2" }]);
    const failed = wrote("fold_3", [ONE, TWO], false, "[Compression FAILED — nothing was folded]");
    const [first, second] = ["mid-history-drop@2: 8", "mid-history-drop@20: 10"];
    for (const standIns of [
        [rendered(ONE), rendered(TWO)], [rendered(ONE, TWO)], [rendered(TWO, ONE)],
        [...wrote("fold_1", [ONE]), ...wrote("fold_2", [TWO])], [...wrote("fold_1", [ONE], true), rendered(TWO)],
        [...wrote("renamed_by_the_host", [ONE, TWO])], [...failed, rendered(ONE, TWO)],
    ]) assert.deepEqual(losses(entry, folded, ...standIns), []);
    for (const only of [[rendered(TWO)], wrote("fold_2", [TWO]), wrote("fold_2", [TWO], true), [rendered(TWO), ...failed]]) assert.deepEqual(losses(entry, folded, ...only), [first]);
    for (const only of [[rendered(ONE)], wrote("fold_1", [ONE]), [...failed, rendered(ONE)]]) assert.deepEqual(losses(entry, folded, ...only), [second]);
    for (const none of [[], failed]) assert.deepEqual(losses(entry, folded, ...none), [first, second]);
});

test("where folds lie in one another the outer summary is enough", () => {
    const entry = talk(20);
    const outer = { from: 2, to: 29, summary: TWO };
    const taken = hiddenIn(entry, [{ from: 2, to: 9, summary: ONE, active: false }, outer]);
    assert.deepEqual(losses(entry, taken, rendered(TWO)), []);
    assert.deepEqual(losses(entry, taken, rendered(ONE)), ["mid-history-drop@2: 28"], "the summary of a fold that is no more speaks for nothing");
    const both = hiddenIn(entry, [{ from: 2, to: 9, summary: ONE }, outer]);
    assert.deepEqual(losses(entry, both, rendered(ONE, TWO)), []);
    assert.deepEqual(losses(entry, both, rendered(TWO)), []);
    assert.deepEqual(losses(entry, both, rendered(ONE)), ["mid-history-drop@10: 20"], "the inner one speaks for its own part only");
});

test("a fold whose summary cannot be recognised is no reason for an alarm", () => {
    const entry = talk(20);
    const other = { from: 20, to: 29, summary: TWO, compressCallId: "fold_2" };
    const empty = hiddenIn(entry, [{ from: 2, to: 9, summary: " \n" }, other]);
    assert.deepEqual(losses(entry, empty, rendered(TWO)), []);
    assert.deepEqual(losses(entry, empty), ["mid-history-drop@2: 8", "mid-history-drop@20: 10"], "nothing at all is still a loss");

    // Reworded after the call, which still has the first wording.
    const reworded = hiddenIn(entry, [{ from: 2, to: 9, summary: `Corrected: ${ONE}`, compressCallId: "fold_1" }, other]);
    assert.deepEqual(losses(entry, reworded, ...wrote("fold_1", ["In other words."]), rendered(TWO)), []);
    assert.deepEqual(losses(entry, reworded, ...wrote("fold_9", ["In other words."]), rendered(TWO)), ["mid-history-drop@2: 8"]);

    // The host did not tell the call's id: it is known by the range it names.
    const unnamed = hiddenIn(entry, [{ from: 2, to: 9, summary: `Corrected: ${ONE}`, compressCallId: "plugin_1_b1", startRef: "m00000", endRef: "m00010" }, other]);
    assert.deepEqual(losses(entry, unnamed, ...wrote("fold_9", ["In other words."]), rendered(TWO)), []);
    assert.deepEqual(losses(entry, unnamed, ...wrote("fold_9", ["In other words."]).map((m) => ({ ...m, text: m.text!.replace("m00010", "m00012") })), rendered(TWO)), ["mid-history-drop@2: 8"]);
});

test("folds of one call, and summaries that start alike, are told apart", () => {
    const entry = talk(20);
    const together = (first: string): FoldedInbound => hiddenIn(entry, [{ from: 2, to: 9, summary: first, compressCallId: "fold_1" }, { from: 20, to: 29, summary: TWO, compressCallId: "fold_1" }]);
    assert.deepEqual(losses(entry, together(ONE), ...wrote("fold_1", [ONE, TWO])), []);
    assert.deepEqual(losses(entry, together(`Corrected: ${ONE}`), ...wrote("fold_1", [ONE, TWO])), []);
    assert.deepEqual(losses(entry, together(ONE), ...wrote("fold_1", [TWO])), ["mid-history-drop@2: 8"], "the call lost one of its entries");

    const alike = hiddenIn(entry, [{ from: 2, to: 9, summary: `${ONE} Part one.` }, { from: 20, to: 29, summary: `${ONE} Part two.` }]);
    assert.deepEqual(losses(entry, alike, rendered(`${ONE} Part one.`), rendered(`${ONE} Part two.`)), []);
    assert.deepEqual(losses(entry, alike, rendered(`${ONE} Part two.`)), ["mid-history-drop@2: 8"]);
});

test("a fold whose summary rides in the compress call is not a loss; a loss on either side of it is", () => {
    const entry = [...talk(10), call("fold_1", "compress"), result("fold_1", "[Compressed m00003–m00010 → 1 block(s)]"), ...talk(3)];
    const folded = range(2, 9);
    // As sent: tags added, the call's arguments shortened, the exchange moved to where the fold was.
    const live = without(entry, folded).map((m, i) => (m.contentType === "text" ? tagged(m, `m${i}`) : m));
    const exit = [...live.slice(0, 2), { ...live[12]!, text: "{}" }, live[13]!, ...live.slice(2, 12), ...live.slice(14)];
    const v = judge(entry, exit, folded);
    assert.deepEqual([v.violations, v.folded, v.foldStart, v.matched, v.total], [[], true, 2, 18, 18]);

    exit.forEach((m, at) => {
        if (m.toolCallId === "fold_1") return;
        const index = entry.findIndex((e) => e.id === m.id);
        assert.deepEqual(kinds(entry, exit.filter((_, i) => i !== at), folded), [`mid-history-drop@${index}`], `lost ${m.text}`);
        assert.deepEqual(kinds(entry, exit.map((x, i) => (i === at ? { ...x, text: `${x.text}!` } : x)), folded), [`mid-history-rewrite@${index}`], `changed ${m.text}`);
        const swapped = [...exit];
        const other = exit[at + 1]?.toolCallId === undefined && at + 1 < exit.length ? at + 1 : at - 1;
        if (exit[other]?.toolCallId !== undefined) return;
        [swapped[at], swapped[other]] = [swapped[other]!, swapped[at]!];
        assert.notDeepEqual(kinds(entry, swapped, folded), [], `swapped ${m.text}`);
    });
});

test("one gap is one finding, wherever the next message picks up", () => {
    const entry = talk(200);
    const v = judge(entry, without(entry, range(50, 149)), new Set());
    assert.deepEqual([v.violations.length, v.violations[0]!.kind, v.violations[0]!.index, v.matched, v.total], [1, "mid-history-drop", 50, 300, 400]);
    assert.match(v.violations[0]!.detail, /100 messages in a row/);
    assert.deepEqual(kinds(entry, entry.slice(0, 398), new Set()), ["mid-history-drop@398", "mid-history-drop@399"], "the newest messages count too");
    const extra = [...entry.slice(0, 7), say("user", "nobody said this"), ...entry.slice(7)];
    assert.deepEqual(kinds(entry, extra, new Set()), ["mid-insertion@7"]);
    assert.deepEqual(kinds(entry, [...entry, say("user", "a reminder at the end")], new Set()), []);
});

test("a folded range with nothing standing in for it is a loss", () => {
    const entry = talk(6);
    const exit = without(entry, range(2, 5));
    assert.deepEqual(kinds(entry, exit, range(2, 5)), ["mid-history-drop@2"]);
    assert.deepEqual(kinds(entry, exit, range(2, 5), "absorbed"), [], "the absorb call says it and stays in the history");
    const summary = say("user", "[Compressed conversation section] — early\nwhat was said");
    assert.deepEqual(kinds(entry, [...exit.slice(0, 2), summary, ...exit.slice(2)], range(2, 5)), []);
});

test("half of a tool pair leaves with the half a fold took, a whole pair does not", () => {
    const entry = [say("user", "go"), call("a"), call("b"), result("a"), result("b"), say("assistant", "done"), say("user", "more")];
    const summary = say("user", "[Compressed conversation section]\nran a");
    // The fold covers the calls only; the results cannot be sent alone.
    assert.deepEqual(kinds(entry, [entry[0]!, summary, entry[5]!, entry[6]!], new Set([1, 2])), []);
    // It covers one pair; the other one is gone as well.
    assert.deepEqual(kinds(entry, [entry[0]!, summary, entry[5]!, entry[6]!], new Set([1, 3])), ["mid-history-drop@2"]);
    // What did not have to be sent and was sent anyway is not an insertion.
    assert.deepEqual(kinds(entry, [entry[0]!, summary, entry[1]!, entry[3]!, entry[2]!, entry[4]!, entry[5]!, entry[6]!], new Set([1, 3])), []);
});

test("a system message may go out in the user's voice or behind the tool results it sat between, not get lost", () => {
    const sys = (text: string): CoreMessage => ({ ...say("user", text), role: "system" });
    const entry = [say("user", "go"), call("a"), sys("the prompt changed\n[tool_addition]"), result("a"), say("assistant", "done"), sys("answer in German\nand briefly"), say("user", "more")];
    const [go, a, moved, ra, done, prompt, more] = entry as [CoreMessage, CoreMessage, CoreMessage, CoreMessage, CoreMessage, CoreMessage, CoreMessage];
    const voiced = [say("user", "answer in German"), say("user", "and briefly")];
    assert.deepEqual(kinds(entry, entry, new Set()), []);
    assert.deepEqual(kinds(entry, [go, a, ra, moved, done, ...voiced, more], new Set()), []);
    assert.deepEqual(kinds(entry, [go, a, ra, say("user", "the prompt changed"), done, ...voiced, more], new Set()), []);
    assert.deepEqual(kinds(entry, [go, a, ra, done, ...voiced, more], new Set()), ["mid-history-drop@2"]);
    assert.deepEqual(kinds(entry, [go, a, ra, moved, done, more], new Set()), ["mid-history-drop@5"]);
    assert.notDeepEqual(kinds(entry, [go, a, ra, moved, done, voiced[0]!, more], new Set()), [], "half of its text");
    assert.notDeepEqual(kinds(entry, [go, a, ra, moved, done, say("user", "answer in French"), voiced[1]!, more], new Set()), []);
    assert.notDeepEqual(kinds(entry, [go, a, ra, moved, ...voiced, done, more], new Set()), [], "in front of a message it followed");
    // An effort setting has no content; the next one replaces it.
    const effort = { ...sys("[system]"), rawAnthropicMessage: { role: "system", content: [], output_config: { effort: "low" } } };
    assert.deepEqual(kinds([go, effort, a, ra, effort, more], [go, a, ra, effort, more], new Set()), []);
    assert.deepEqual(kinds([go, effort, more], [go, effort], new Set()), ["mid-history-drop@2"]);
});

test("what a strict wire makes us write is explained, only where it belongs", () => {
    const entry = [say("user", "go"), call("a"), say("user", "wait, also this"), result("a"), say("assistant", "ok"), call("b"), say("user", "never mind"), result("lost", "an answer to nothing"), say("assistant", "done"), say("assistant", "really")];
    const [go, a, wedged, ra, ok, b, never, , done, really] = entry as CoreMessage[];
    const filled = result("b", "[tool result unavailable]");
    const between = say("user", "[The exchange between these two assistant turns was compressed.]");
    const sent = [go!, a!, ra!, wedged!, ok!, b!, filled, never!, say("user", "an answer to nothing"), done!, between, really!];
    assert.deepEqual(kinds(entry, sent, new Set()), []);
    for (const gone of [go, ra, wedged, ok, never, done, really]) assert.notDeepEqual(kinds(entry, sent.filter((m) => m !== gone), new Set()), [], `lost ${gone!.text}`);
    assert.notDeepEqual(kinds(entry, sent.map((m) => (m === ra ? { ...m, text: "[tool result unavailable]" } : m)), new Set()), [], "a result that was there");
    assert.notDeepEqual(kinds(entry, [go!, a!, wedged!, ok!, ra!, b!, ...sent.slice(6)], new Set()), [], "a result behind a message it preceded");

    // A result with nothing in it and no call goes out as a placeholder.
    const empty = [say("user", "go"), say("assistant", "ok"), result("lost", ""), say("assistant", "done")];
    const placeholder = say("user", "[tool result unavailable]");
    assert.deepEqual(kinds(empty, [empty[0]!, empty[1]!, placeholder, empty[3]!], new Set()), []);
    assert.deepEqual(kinds(empty, [empty[0]!, say("user", ""), empty[1]!, placeholder, empty[3]!], new Set()), ["mid-insertion@1"], "an empty message nobody wrote");
});

test("two texts of one speaker that a fold leaves side by side may travel as one message", () => {
    const entry = talk(6);
    const folded = range(4, 6); // answer 1 (3) and answer 3 (7) are neighbours now
    const summary = call("fold_1", "compress");
    const join = (a: string, b: string): CoreMessage[] => [...entry.slice(0, 3), say("assistant", `\x3cacp tokens="5" type="text">m00004\x3c/acp>\n${a}\n\n\x3cacp tokens="5" type="text">m00008\x3c/acp>\n${b}`), ...entry.slice(8), summary];
    const v = judge(entry, join("answer 1", "answer 3"), folded);
    assert.deepEqual([v.violations.filter((x) => x.kind.startsWith("mid")), v.matched, v.total], [[], 9, 9]);
    for (const [a, b] of [["answer 1", "answer 33"], ["answer 1", ""], ["answer 3", "answer 1"], ["", "answer 3"]]) {
        assert.notDeepEqual(kinds(entry, join(a!, b!), folded).filter((k) => k.startsWith("mid")), [], `${a} + ${b}`);
    }

    // An empty message can be in a join, but one text alone is none: there the empty one was lost.
    const [first, second] = [say("user", "one"), say("user", "two")];
    const around = (...msgs: CoreMessage[]): CoreMessage[] => [entry[0]!, entry[1]!, ...msgs, entry[3]!];
    assert.deepEqual(kinds(around(first, say("user", ""), second), around(say("user", "one\n\ntwo")), new Set()), []);
    assert.deepEqual(kinds(around(say("user", ""), first), around(first), new Set()), ["mid-history-drop@2"]);
});

test("a checkpoint the host wrote is one of its messages, a summary of ours it echoes is not", () => {
    const checkpoint = say("user", "This is a checkpoint.\n[Compressed conversation section] — early\nwhat was said");
    const entry = [checkpoint, ...talk(5)];
    assert.deepEqual(kinds(entry, entry, new Set()), []);
    assert.deepEqual(kinds(entry, entry.slice(1), new Set()), ["mid-history-drop@0"]);
    assert.deepEqual(kinds(entry, [...entry.slice(0, 4), ...entry.slice(5)], new Set()), ["mid-history-drop@4"], "behind it nothing is exempt");
    const echoed = [...talk(2), say("user", "[Compressed conversation section] — early\nold wording"), ...talk(2)];
    assert.deepEqual(kinds(echoed, echoed.map((m, i) => (i === 4 ? { ...m, text: "[Compressed conversation section] — early\nnew wording" } : m)), new Set()), []);
});

test("thinking the client resends is its own, however much; thinking it never sent is not", () => {
    const entry = talk(400).flatMap((m) => (m.role === "assistant" ? [think(`before ${m.text}`), m] : [m]));
    for (const opts of [{}, { folded: new Map() as FoldedInbound }]) {
        assert.deepEqual(judgeInboundOutbound(entry, entry, opts).violations, []);
        const flooded = [...entry, ...Array.from({ length: 200 }, (_, i) => think(`made up ${i}`))];
        assert.deepEqual(judgeInboundOutbound(entry, flooded, opts).violations.map((v) => v.kind), ["exemption-overflow"]);
    }
});

test("seeded histories full of repeats: quiet as sent, red with any one fault", () => {
    let seed = 7;
    const rnd = (n: number): number => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n; };
    const words = ["ok", "good night", "again", "yes"];
    for (let round = 0; round < 400; round++) {
        const entry: CoreMessage[] = [say("user", "start")];
        for (let i = 0, n = 8 + rnd(40); i < n; i++) {
            const text = rnd(3) === 0 ? words[rnd(words.length)]! : `message ${i}`;
            if (rnd(5) === 0) entry.push(call(`c${i}`), result(`c${i}`, text));
            else entry.push(say(i % 2 ? "user" : "assistant", text));
        }
        const folded = new Set<number>();
        for (let f = rnd(3); f > 0; f--) {
            const from = 1 + rnd(entry.length - 2);
            for (let i = from; i < Math.min(entry.length - 1, from + rnd(12)); i++) folded.add(i);
        }
        // A pair is folded whole, as the kernel does.
        entry.forEach((m, i) => { if (m.toolCallId && folded.has(i)) entry.forEach((o, k) => { if (o.toolCallId === m.toolCallId) folded.add(k); }); });
        const exit = [...without(entry, folded), call("fold", "compress"), result("fold", "[Compressed]")];
        assert.deepEqual(kinds(entry, exit, folded), [], `round ${round}`);
        const at = rnd(exit.length - 2);
        const next = at + 1 < exit.length - 2 ? at + 1 : at - 1;
        const same = (a: CoreMessage, b: CoreMessage): boolean => a.role === b.role && a.contentType === b.contentType && a.text === b.text;
        assert.notDeepEqual(kinds(entry, exit.filter((_, i) => i !== at), folded), [], `round ${round}: ${exit[at]!.text} lost`);
        assert.notDeepEqual(kinds(entry, exit.map((m, i) => (i === at ? { ...m, text: "something else" } : m)), folded), [], `round ${round}: ${exit[at]!.text} changed`);
        if (next >= 0 && !same(exit[at]!, exit[next]!)) {
            const swapped = [...exit];
            [swapped[at], swapped[next]] = [swapped[next]!, swapped[at]!];
            assert.notDeepEqual(kinds(entry, swapped, folded), [], `round ${round}: ${exit[at]!.text} swapped`);
        }
    }
});

test("foldedInbound names what prune and the absorb view leave out", () => {
    const msgs = [
        { ...say("user", "hello"), wireIndex: 0 }, { ...say("user", "and this"), wireIndex: 0 }, // one opening message, two parts
        ...talk(4),
        { ...say("user", "renamed by the host"), ledgerSeq: 42 },
        call("x"), result("x"),
    ] as CoreMessage[];
    const ids = msgs.map((m) => m.id);
    const at = (state: CompressionState): number[] => [...foldedInbound(msgs, state)!.keys()];
    _setInvariantJudgeForTest(true);
    try {
        assert.deepEqual(at(stateWith([])), []);
        assert.deepEqual(at(stateWith([block({ effectiveMessageIds: [...ids.slice(0, 5), "h_gone"] })])), [2, 3, 4], "the opening message stays, with all its parts");
        assert.deepEqual(at(stateWith([block({ effectiveMessageIds: ids.slice(2, 5), active: false })])), [], "an archived or reopened block hides nothing");
        assert.deepEqual(at(stateWith([block({ startSeq: 40, endSeq: 45 })])), [10], "covered by its place in the ledger");
        assert.deepEqual(at(stateWith([block({ startSeq: -1, endSeq: -1 })])), []);
        assert.deepEqual(at(stateWith([], { absorbed: [{ callMessageId: ids[11], resultMessageId: ids[12] }] as CompressionState["absorbed"] })), [11, 12]);
        assert.deepEqual([...foldedInbound(msgs, stateWith([block({ effectiveMessageIds: [ids[12]!] })], { absorbed: [{ callMessageId: ids[11], resultMessageId: ids[12] }] as CompressionState["absorbed"] }))!.values()], ["absorbed", "block"]);
        _setInvariantJudgeForTest(false);
        assert.equal(foldedInbound(msgs, stateWith([])), undefined, "nothing to work out when the judge is off");
    } finally {
        _setInvariantJudgeForTest(false);
    }
});
