// The cjk engine on whole questions: English words by stem, English function
// words that weigh nothing, part matches of a question (marked as such), and
// 「现在…」 listing the latest saying first. Synthetic data only.
import test from "node:test";
import assert from "node:assert/strict";
import type { CompressionState } from "acp-kernel";
import { cutWindows, type Corpus, type CorpusMessage } from "../src/search-cjk/corpus.ts";
import { GramIndex } from "../src/search-cjk/gram-index.ts";
import { resolveSearchV2Settings } from "../src/search-cjk/settings.ts";
import { wordForms } from "../src/search-cjk/en-forms.ts";
import { rankWindows, renderSearch } from "../src/search-v2.ts";

const settings = resolveSearchV2Settings({ engine: "cjk" }, undefined);

/** One message per block, so one per window. */
function corpusOf(lines: string[]): Corpus {
    let id = 0;
    const windows = lines.flatMap((text, i) => {
        const msg: CorpusMessage = { ref: i + 1, seq: i, lane: "x", laneLabel: "私聊", kind: "talk", weight: 1, live: true, lines: [{ ref: i + 1, speaker: "兔", text }] };
        return cutWindows(`b${i + 1}`, [msg], () => id++);
    });
    const index = new GramIndex();
    for (const w of windows) index.add(w.lower);
    return { windows, index, summary: { sig: "", index: new GramIndex(), blockIds: [], texts: [], lowers: [] } } as unknown as Corpus;
}
const FILLER = ["今天天气不错", "晚饭吃了面", "刚睡醒", "楼上在装修", "快递到了", "明天要早起", "写了一天文档", "去散步了", "手机没电了", "周末想看海", "猫在睡觉", "电梯又坏了", "耳机找不到了", "刚跑完步", "早餐店关门了", "又忘带伞", "这关好难", "下雪了", "腰有点酸", "晚安", "表情包好笑", "空调太冷", "在等公交", "牙疼"];
const search = (lines: string[], q: string) => {
    const c = corpusOf(lines);
    return { out: renderSearch(q, 5, c, { blocks: [] } as unknown as CompressionState, settings).out, ranked: rankWindows(q, settings, c.index, c.windows, true).listed.map((x) => lines[x.doc]!) };
};

test("word forms: a word leads to its own forms, not to words spelled like it", () => {
    for (const [a, b] of [["paint", "painted"], ["paints", "painting"], ["study", "studies"], ["hiking", "hike"], ["planned", "plan"], ["use", "used"], ["added", "add"], ["bought", "buy"], ["feeds", "fed"], ["fed", "feed"], ["dying", "die"], ["boxes", "box"]]) assert.ok(wordForms(a!).includes(b!), `${a} ${b}`);
    for (const [a, b] of [["car", "care"], ["caring", "car"], ["comment", "come"], ["notes", "not"], ["news", "new"], ["cors", "core"], ["stats", "state"], ["plane", "plan"], ["app", "apply"], ["evening", "even"], ["paint", "painter"]]) assert.ok(!wordForms(a!).includes(b!), `${a} ${b}`);
});

test("an English question: other word forms match, function words weigh nothing", () => {
    const lines = [...FILLER, "Mel: I painted a lake sunrise last year", "Jo: what did you do when the shop was closed?", "Jo: the kids love swimming"];
    const r = search(lines, "When did Mel paint a sunrise?");
    assert.equal(r.ranked[0], lines[FILLER.length]);
    assert.ok(!r.ranked.includes(lines[FILLER.length + 1]!), "what / did / when alone are no evidence");
    assert.match(r.out, /找到 \d 处原话/);
    // words that are each all over the place are evidence when they meet
    const daily = [...FILLER.slice(0, 5), "the garden needs water", "my sister called", "sister is here", "garden work again", "the garden is quiet", "my sister left", "my sister asked about the garden"];
    assert.equal(search(daily, "What did your sister say about the garden?").ranked[0], daily.at(-1));
});

test("keywords are taken as typed, and titles made of function words too", () => {
    const lines = [...FILLER, "I left my notes on the desk", "CORS 报错了", "core.ts 里那个函数太长", ...Array.from({ length: 16 }, (_, i) => `not today ${i}`), "I finished The Last of Us yesterday", ...Array.from({ length: 6 }, (_, i) => `last night ${i} was fun`), "we saw the who live"];
    assert.deepEqual(search(lines, "notes").ranked, ["I left my notes on the desk"]);
    assert.deepEqual(search(lines, "CORS").ranked, ["CORS 报错了"]);
    assert.equal(search(lines, "the last of us").ranked[0], "I finished The Last of Us yesterday");
    assert.deepEqual(search(lines, "the who").ranked, ["we saw the who live"]);
    assert.match(search([...FILLER, "买了个手办，好贵"], "哪吒 手办 限量版").out, /没找到/);
});

test("the mark goes on a whole word, in the form the text has", () => {
    const happy = [...FILLER, "Nora: I was so happy with the garden, I will apply for the visa in March"];
    assert.match(search(happy, "apply").out, /the garden, I will 【apply】 for the visa/);
    const cried = [...FILLER, `Nora: ${"we walked for an hour and talked about nothing much. ".repeat(8)}In the end she cried at the gate.`];
    assert.match(search(cried, "When did she cry at the airport?").out, /she 【cried】 at the gate/);
});

test("a question that no line covers by half: part matches, said to be such", () => {
    const lines = [...FILLER, "调去札幌，今晚第一次睡新家"];
    const q = "柏舟去年冬天调去札幌以后都跟谁一起住过？";
    const r = search(lines, q);
    assert.deepEqual(r.ranked, [lines.at(-1)]);
    assert.match(r.out, /没有原样对上的；下面 1 处只对上了一部分，可能是别的事，看清楚再用/);
    assert.match(r.out, /调去札幌/);
    // the same words without a question: still nothing
    assert.match(search(lines, "柏舟去年冬天调去札幌以后跟别人一起住的合租房").out, /没找到/);
});

test("a question about something never said stays unanswered", () => {
    const lines = [...FILLER, "我高中最好的朋友叫林夕", "下次去老码头吃火锅吧", "我养的那盆多肉蔫了"];
    for (const q of ["兔的前男友叫什么", "兔上次去埃及看金字塔是什么时候", "兔养的鹦鹉会说什么话"]) {
        const r = search(lines, q);
        assert.deepEqual(r.ranked, [], q);
        assert.match(r.out, /没找到/, q);
    }
});

test("a question the lines only half answer: the common half is not called found", () => {
    const lines = [...FILLER, "Ben: I like tea", "Ben: we should go now, buy some milk"];
    for (const q of ["Did she like the yacht?", "What did the doctor say about my milk allergy?"]) assert.doesNotMatch(search(lines, q).out, /：找到/, q);
});

test("「最近」 is looked for when nothing else is left, and in 最近的 / 最新款 it is part of the thing", () => {
    const lines = [...FILLER, "兔：最近失眠，两点才睡", "兔：最近在学做饭", "兔：最近的地铁站要走二十分钟", "兔：最新款的耳机要两千八，没买"];
    assert.equal(search(lines, "你最近怎么样？").ranked.length, 3);
    assert.equal(search(lines, "最近的地铁站在哪？").ranked[0], "兔：最近的地铁站要走二十分钟");
    assert.equal(search(lines, "最新款耳机多少钱？").ranked[0], "兔：最新款的耳机要两千八，没买");
});

test("「现在」 asks for the latest saying: it comes first, older ones after it", () => {
    const lines = ["小林：我搬到杭州了，箱子还没拆", ...FILLER.slice(0, 6), "小林：现在好困", "小林：我搬到厦门了", ...FILLER.slice(6), "小林：我搬到昆明了，楼下就有菜市场"];
    const now = search(lines, "小林现在搬到哪里了？").ranked;
    assert.deepEqual(now.slice(0, 3), [lines.at(-1), "小林：我搬到厦门了", lines[0]]);
    assert.ok(!now.includes("小林：现在好困"), "a line that only says 现在 is no answer");
    // without 「现在」 the order is by relevance, as before
    assert.notEqual(search(lines, "小林搬到哪里了？").ranked[0], lines.at(-1));
});

test("「现在」: the time of the saying itself, own words before what was read, and the header says so", () => {
    let id = 0;
    const say = (ref: number, text: string, weight = 1, lane = "x"): CorpusMessage => ({ ref, seq: ref, lane, laneLabel: lane, kind: weight === 1 ? "talk" : "exp", weight, live: true, lines: [{ ref, speaker: "兔", text }] });
    const make = (blocks: CorpusMessage[][]): Corpus => {
        const windows = [...FILLER.map((t, i) => [say(i + 1, t)]), ...blocks].flatMap((ms, i) => cutWindows(`b${i + 1}`, ms, () => id++));
        const index = new GramIndex();
        for (const w of windows) index.add(w.lower);
        return { windows, index, summary: { sig: "", index: new GramIndex(), blockIds: [], texts: [], lowers: [] } } as unknown as Corpus;
    };
    const out = (c: Corpus, q: string): string => renderSearch(q, 5, c, { blocks: [] } as unknown as CompressionState, settings).out;
    // one window runs on to m35 after its saying at m31; the other lane's is later
    const chat = make([[say(31, "我搬到杭州了"), say(32, "好累"), say(35, "先睡了")], [say(33, "我搬到厦门了", 1, "y")]]);
    assert.match(out(chat, "兔现在搬到哪里了？"), /晚说的在前[\s\S]*厦门[\s\S]*杭州/);
    // both in one window: the excerpt is cut around the later one
    assert.match(out(make([[say(31, `我搬到杭州了，${"今天整理了一天箱子。".repeat(12)}`), say(35, "我搬到昆明了")]]), "兔现在搬到哪里了？"), /【搬到】昆明/);
    const read = make([[say(31, "我现在养的猫叫麻薯")], [say(40, "小说里主角养的猫叫黑炭", 0.5)]]);
    assert.match(out(read, "兔现在养的猫叫什么"), /麻薯[\s\S]*黑炭/);
});
