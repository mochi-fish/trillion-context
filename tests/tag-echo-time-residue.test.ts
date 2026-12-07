// Time-echo residue (1.0.2 field report, DeepSeek in dsh plugin mode).
//
// compress.messageTimestamps puts time="YYYY-MM-DD HH:MM:SS" on every render
// tag. Imitating it, the model moved the timestamp into the BODY and closed it
// with a mangled name — a short word (\x3c/ai\x3e) or the ref used as a tag
// name (\x3c/m00902\x3e). The filter dropped the open and handed the user
// "2026-…\x3c/ai\x3e晚安。…": neither close was a known name, and a
// timestamp is no refs run. In streaming, a short reply under SWALLOW_CAP was
// worse: the attrs-bearing open never closed, so the whole reply was dropped
// at EOF.
//
// Gate discipline: every rule is asserted both ways — the unit dies where an
// open, a strong close or an earlier strip attests it, and a date in prose or
// in real HTML stays. Streaming is checked at every split point and in
// assorted chunkings against the whole-push run (chunk-split determinism).
// Timestamps and refs are synthetic.
import test from "node:test";
import assert from "node:assert/strict";
import {
    composeStreamFilters,
    containsEchoResidue,
    createTrillionArtifactFilter,
    createMarkerLineFilter,
    createTagEchoFilter,
    mayStartTrillionInternal,
    mayStartDegenerateRenderTag,
    mayStartMarkerLine,
    mayStartRenderTag,
    stripAcpTags,
} from "../src/loop/tag-echo-filter.ts";

const TS = "2026-01-02 03:04:05";
const OPEN = "\x3cacp tokens=\"64\" type=\"text\" time=\"true\"\x3e";
const PAIR = "\x3cacp tokens=\"2\" type=\"text\"\x3em00123\x3c/acp\x3e";
const REPLY = "晚安。今天先到这里，明天见。";
const LONG_REPLY = "晚安。" + "这是后面真正的回复内容，".repeat(10);

function streamOnce(text: string, splits: number[], warns?: string[]): string {
    const f = createTagEchoFilter(undefined, warns ? (s) => warns.push(s) : undefined);
    let out = "";
    let pos = 0;
    for (const len of splits) {
        out += f.push(text.slice(pos, pos + len));
        pos += len;
    }
    if (pos < text.length) out += f.push(text.slice(pos));
    return out + f.flush();
}

function mulberry32(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/** Whole push, every single split point, fixed sizes 1/2/3/5/8, 30 seeded
 *  random chunkings: all must match the whole-push run. Returns it. */
function streamAllSplits(text: string, label: string): string {
    const reference = streamOnce(text, [text.length]);
    for (let k = 1; k < text.length; k++) {
        assert.equal(streamOnce(text, [k, text.length - k]), reference, `${label}: split at ${k} diverges from whole-push`);
    }
    for (const size of [1, 2, 3, 5, 8]) {
        const splits: number[] = [];
        for (let left = text.length; left > 0; left -= size) splits.push(Math.min(size, left));
        assert.equal(streamOnce(text, splits), reference, `${label}: chunk size ${size} diverges from whole-push`);
    }
    for (let seed = 0; seed < 30; seed++) {
        const rnd = mulberry32(seed);
        const splits: number[] = [];
        for (let left = text.length; left > 0;) {
            const n = Math.min(left, 1 + Math.floor(rnd() * 12));
            splits.push(n);
            left -= n;
        }
        assert.equal(streamOnce(text, splits), reference, `${label}: random seed ${seed} diverges from whole-push`);
    }
    return reference;
}

/** Both modes must give `want`, streaming in every chunking. */
function assertBoth(text: string, want: string, label: string): void {
    assert.equal(stripAcpTags(text), want, `${label}: whole-text stripAcpTags`);
    assert.equal(streamAllSplits(text, label), want, `${label}: streaming`);
}

test("shape 1: open + timestamp + short-word close — the reply starts at the real text", () => {
    assertBoth(OPEN + TS + "\x3c/ai\x3e" + REPLY, REPLY, "short reply");
    assertBoth(OPEN + TS + "\x3c/ai\x3e" + LONG_REPLY, LONG_REPLY, "long reply (past SWALLOW_CAP)");
});

test("shape 2: open + timestamp + ref-named close — the tool-call fragment after it is left alone (#1039)", () => {
    const frag = "\x3cparameter name=\"text\"\x3e";
    assertBoth(OPEN + TS + "\x3c/m00902\x3e" + frag + REPLY, frag + REPLY, "ref close");
});

test("time-echo pair variants: time attribute kept, T separator, no seconds, spaces, bare and case-drifted opens", () => {
    assertBoth("\x3cacp tokens=\"64\" type=\"text\" time=\"" + TS + "\"\x3e" + TS + "\x3c/ai\x3e" + REPLY, REPLY, "time attr + body");
    assertBoth(OPEN + "2026-01-02T03:04\x3c/ai\x3e" + REPLY, REPLY, "T separator, no seconds");
    assertBoth(OPEN + "\n" + TS + " \x3c/ai \x3e" + REPLY, REPLY, "whitespace in the body and the close");
    assertBoth("\x3cacp\x3e" + TS + "\x3c/ai\x3e" + REPLY, REPLY, "bare open");
    assertBoth("\x3cACP tokens=\"1\"\x3e" + TS + "\x3c/acp\x3e" + REPLY, REPLY, "case drift, acplike close");
    assertBoth("前文" + OPEN + TS + "\x3c/ai\x3e" + REPLY, "前文" + REPLY, "mid-text pair");
});

test("bare time pair followed by more structure in the same chunk dies whole", () => {
    assertBoth("\x3cacp\x3e" + TS + "\x3c/ai\x3e" + PAIR + "x", "x", "bare time pair then a pair");
    assertBoth("\x3cacp\x3e" + TS + "\x3c/ai\x3e m00124\x3c/acp\x3e tail", "  tail", "bare time pair then an orphan unit");
});

test("strong close: a timestamp against an acplike or ref-named close is dead markup once the field had a strip", () => {
    assertBoth(PAIR + "今天 " + TS + "\x3c/acp\x3e 继续", "今天  继续", "acplike close mid-text");
    assertBoth(PAIR + "今天 " + TS + "\x3c/m00902\x3e 继续", "今天  继续", "ref close mid-text");
    assertBoth(PAIR + "今天\n" + TS + " \x3c/m00902 \x3e", "今天\n", "ref close at the end");
});

test("strong close in a field with nothing stripped: whole text strips it, the stream is left exactly as before", () => {
    // Streaming would have to hold every digit run at a chunk tail to decide
    // this unit deterministically; in a clean field that would delay and
    // re-frame every number (#3926). The audit still flags the bytes.
    const cases: Array<[string, string, string, string]> = [
        ["今天 " + TS + "\x3c/acp\x3e 继续", "今天  继续", "今天 " + TS + " 继续", "acplike close (LONE_CLOSE still drops the close)"],
        ["今天 " + TS + "\x3c/m00902\x3e 继续", "今天  继续", "今天 " + TS + "\x3c/m00902\x3e 继续", "ref close"],
        [TS + "\x3c/m00902\x3e" + REPLY, REPLY, TS + "\x3c/m00902\x3e" + REPLY, "ref close at field start"],
    ];
    for (const [text, whole, streamed, label] of cases) {
        assert.equal(stripAcpTags(text), whole, `${label}: whole-text stripAcpTags`);
        assert.equal(streamAllSplits(text, label), streamed, `${label}: streaming`);
        assert.equal(containsEchoResidue(text), true, `${label}: the audit flags it`);
    }
});

test("no hold in a clean field: a chunk ending in digits streams through at once; after a strip it is held", () => {
    const clean = createTagEchoFilter();
    assert.equal(clean.push("答案是 9"), "答案是 9");
    assert.equal(clean.pending(), false);
    assert.equal(clean.push("-AFTER-5220"), "-AFTER-5220");
    assert.equal(clean.flush(), "");

    const struck = createTagEchoFilter();
    assert.equal(struck.push(PAIR + "答案是 2026"), "答案是 ");
    assert.equal(struck.pending(), true, "a timestamp prefix after a strip waits for its close");
    assert.equal(struck.push("-01-02 03:04:05\x3c/acp\x3e 好"), " 好");
    assert.equal(struck.flush(), "");
});

test("field start: a unit exposed by an earlier strip goes; the field's leading whitespace stays", () => {
    assertBoth(PAIR + TS + "\x3c/ai\x3e" + REPLY, REPLY, "after a stripped pair");
    assertBoth("\n" + PAIR + " " + TS + "\x3c/b\x3e" + REPLY, "\n " + REPLY, "whitespace around");
    assertBoth("\x3c/acp\x3e" + TS + "\x3c/ai\x3e" + REPLY, REPLY, "after a stripped lone close");
    assertBoth(PAIR + TS + "\x3c/ai\x3e" + TS + "\x3c/p\x3e" + REPLY, REPLY, "two units in a row");
});

test("negative: dates in prose and in real HTML stay, in both modes", () => {
    const cases: Array<[string, string]> = [
        ["2026-12-08 00:29:10 我们去吃饭", "plain prose date at field start"],
        ["\x3cb\x3e2026-12-08\x3c/b\x3e", "HTML date snippet"],
        ["会议在 \x3cb\x3e2026-12-08 10:00\x3c/b\x3e 开始", "HTML timestamp snippet mid-text"],
        ["\x3ctd\x3e" + TS + "\x3c/td\x3e", "table cell"],
        [TS + "\x3c/b\x3e 早", "field starts with a weak-close unit, nothing stripped"],
        ["回复：" + TS + "\x3c/ai\x3e 好", "weak close mid-text, nothing stripped"],
        ["x" + TS + "\x3c/m00902\x3e", "word-glued timestamp"],
        ["\x3cb\x3e" + TS + "\x3c/m00902\x3e", "timestamp right after a real tag"],
        ["日期 2026-12-08 和 " + TS + " 都对", "two dates, no close"],
        ["2026", "a bare year"],
        ["2026-12-08 00:2", "a truncated timestamp at EOF"],
    ];
    for (const [text, label] of cases) assertBoth(text, text, label);
});

test("negative: only the unit's own shape goes — near-misses stay", () => {
    // A strip exposed the timestamp, but no close follows it.
    assertBoth(PAIR + " " + TS + " 之后", " " + TS + " 之后", "timestamp without close after a strip");
    // A strip exposed the unit, but not at the field start.
    assertBoth("好的" + PAIR + TS + "\x3c/b\x3e", "好的" + TS + "\x3c/b\x3e", "weak-close unit mid-text after a strip");
    // A prose-wearing pair keeps its content (#1720), timestamp included.
    assertBoth("\x3cacp\x3e看 " + TS + "\x3c/acp\x3e", "看 " + TS, "prose-wearing pair");
    // The close name must be a short word (1-8 letters) or a ref.
    assertBoth(OPEN + TS + "\x3c/parameter\x3e" + LONG_REPLY, TS + "\x3c/parameter\x3e" + LONG_REPLY, "long close name");
    // Word-glued timestamp: its acplike close still goes (LONE_CLOSE), the timestamp stays.
    assertBoth("x" + TS + "\x3c/acp\x3e y", "x" + TS + " y", "word-glued, acplike close");
    // A self-closing open is SELF_CLOSE's unit; the timestamp after it is prose mid-text.
    assertBoth("x\x3cacp tokens=\"1\"/\x3e" + TS + "\x3c/ai\x3ey", "x" + TS + "\x3c/ai\x3ey", "self-closing open");
});

test("whole-text strip stays a fixed point on time-echo shapes", () => {
    const texts = [
        OPEN + TS + "\x3c/ai\x3e" + REPLY,
        OPEN + TS + "\x3c/m00902\x3e\x3cparameter name=\"text\"\x3e" + REPLY,
        PAIR + TS + "\x3c/ai\x3e" + TS + "\x3c/p\x3e" + REPLY,
        PAIR + " " + TS + " 之后",
        "今天 " + TS + "\x3c/acp\x3e 继续",
        TS + "\x3c/b\x3e 早",
    ];
    for (const t of texts) {
        const once = stripAcpTags(t);
        assert.equal(stripAcpTags(once), once, `not idempotent: ${JSON.stringify(t)}`);
    }
});

test("residue warn: a field whose first visible text after a strip starts with a timestamp warns once", () => {
    const warns: string[] = [];
    const out = streamOnce(PAIR + TS + " 之后的话。", [3, 7, 11, 5, 40], warns);
    assert.equal(out, TS + " 之后的话。");
    assert.equal(warns.filter((w) => w.startsWith(TS)).length, 1, "exactly one timestamp-head warn");

    const quiet: string[] = [];
    assert.equal(streamOnce("2026-12-08 00:29:10 我们去吃饭", [4, 6, 100], quiet), "2026-12-08 00:29:10 我们去吃饭");
    assert.deepEqual(quiet, [], "nothing stripped: a reply that starts with a date is not residue");

    const clean: string[] = [];
    assert.equal(streamOnce(OPEN + TS + "\x3c/ai\x3e" + REPLY, [5, 30, 100], clean), REPLY);
    assert.deepEqual(clean, [], "the unit was stripped: nothing left to warn about");
});

test("containsEchoResidue: a timestamp against an acplike or ref close is residue, against other closes it is not", () => {
    assert.equal(containsEchoResidue(TS + "\x3c/acp\x3e"), true);
    assert.equal(containsEchoResidue(TS + " \x3c/m00902\x3e"), true);
    assert.equal(containsEchoResidue(TS + "\x3c/ai\x3e"), false);
    assert.equal(containsEchoResidue("\x3cb\x3e2026-12-08\x3c/b\x3e"), false);
    assert.equal(containsEchoResidue(TS + " 我们去吃饭"), false);
});

test("plugin passthrough gating: field-shaped chunks of shape 1 and 2 reach the user clean", () => {
    // Mirrors the plugin's fast path (src/plugin.ts): a chunk skips the filters
    // unless it may start a tag or a filter is pending. The open makes the
    // filter pending, so the timestamp and its close reach it.
    function streamThrough(chunks: string[]): string {
        const f = composeStreamFilters(composeStreamFilters(createTagEchoFilter(), createMarkerLineFilter()), createTrillionArtifactFilter());
        let out = "";
        for (const delta of chunks) {
            if (!mayStartRenderTag(delta) && !mayStartMarkerLine(delta) && !mayStartTrillionInternal(delta) && !mayStartDegenerateRenderTag(delta) && !f.pending()) {
                out += delta;
                continue;
            }
            out += f.push(delta);
        }
        return out + f.flush();
    }
    const head = ["\x3c", "ac", "p", " tokens", "=\"", "64", "\"", " type", "=\"", "text", "\"", " time", "=\"", "true", "\"", "\x3e"];
    assert.equal(streamThrough([...head, "2026", "-01-02", " 03:04", ":05", "\x3c/", "ai", "\x3e", "晚安。", "今天先到这里。"]), "晚安。今天先到这里。");
    assert.equal(
        streamThrough([...head, "2026-01-02 03:04:05", "\x3c/m00902\x3e", "\x3cparameter name=\"text\"\x3e", "晚安。"]),
        "\x3cparameter name=\"text\"\x3e晚安。",
    );
});
