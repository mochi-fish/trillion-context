// 一条越聊越长的会话，从头走到尾：聊、折叠、再聊、查旧事、重启、归档。
// 每一步都经过真代理，量用户真能感觉到的那几段时间，同时核对没丢东西。
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { countMessageTokens } from "acp-kernel";
import { sessionsDir, stateDir } from "../src/paths.ts";
import { SessionStore } from "../src/persist.ts";
import { DSH_CHECKPOINT_OPEN_TAG } from "../src/server/dsh-compaction-guard.ts";
import { FakeModel, Proxy, dshClient, plainClient, postJson, type Format } from "./host.ts";
import { emit } from "./job.ts";
import { fakeImage, Story, type Item } from "./synth.ts";
import { render } from "./wire.ts";

export interface ConversationParams {
    lane: "dsh" | "proxy";
    format: Format;
    engine: "substring" | "cjk";
    messages: number;
    folds: number;
    images: number;
    /** 稳态量几轮。 */
    turns: number;
    needles: number;
}

const { turns, needles, ...params } = JSON.parse(process.argv[2]!) as ConversationParams;
const { lane, format, engine, messages, folds, images } = params;
const CONVERSATION = "bench-conversation";
/** 折叠后留在外面的最近几个来回。 */
const KEEP_TURNS = Math.min(100, Math.floor(messages / 40));
/** 代理不肯折第一句话和最近几条；折叠范围避开它们，才知道谁该在、谁该不在。 */
const OPENING_ITEMS = 3;
const RECENT_TURNS = 8;

const model = new FakeModel();
await model.listen();
const proxy = new Proxy(model, engine);
await proxy.start();
const client = lane === "dsh" ? await dshClient(proxy, model, CONVERSATION) : plainClient(proxy, model, CONVERSATION);

const story = new Story(20260101);
let items: Item[] = story.items;
/** 从开头那几条往后、到这里为止，都已经折叠。 */
let foldedTo = OPENING_ITEMS;
const body = (): string => render(format, items, client.tools);
const upstream = (): string => model.last.body.toString("utf8");

/** 发一轮，返回「从客户端交出请求到模型收全」的毫秒数。 */
async function send(text = body()): Promise<number> {
    const t = performance.now();
    await client.send(format, text);
    return model.last.at - t;
}

/** 发给模型的请求里，正文前面紧跟着代理挂的编号。只认带编号的，因为折叠工具的回答里会引用几句原话。 */
const tagged = (x: Item): string => `</acp>\\n${x.mark}`;
function refOf(sent: string, x: Item): string {
    const at = sent.indexOf(tagged(x));
    if (at < 0) throw new Error(`发给模型的请求里没有 ${x.mark}`);
    return /m\d{5,}$/.exec(sent.slice(0, at))![0];
}
/** 一条消息里的字：正文，加上工具结果。 */
const textsOf = (x: Item): string[] => (x.kind === "call" ? [x.text, x.result] : [x.text]);
/** 这条消息的每一部分在请求里各出现几次：字、图片、工具参数，还有思考（带签名，改了模型会拒收）。
 *  归档时抄进检查点的几条不带思考，正式代码就是这样，不查。 */
function copies(sent: string, x: Item): number[] {
    const more = x.kind === "user" ? [x.image] : x.kind === "call" ? [(x.args as { cmd: string }).cmd, format === "anthropic" && items.includes(x) ? x.think : undefined] : [];
    const parts = [...textsOf(x), ...more.filter((part) => part !== undefined)];
    return parts.map((part) => sent.split(JSON.stringify(part).slice(1, -1)).length - 1);
}

const blocks: Item[][] = [];
async function fold(): Promise<{ ms: number; kept: number }> {
    const to = items.findLastIndex((x, i) => i < items.length - 3 * RECENT_TURNS && x.kind === "say");
    const block = items.slice(foldedTo, to + 1).filter((x) => x.mark !== "");
    const sent = upstream();
    const args = { content: [{ startId: refOf(sent, block[0]!), endId: refOf(sent, block.at(-1)!), topic: `第 ${blocks.length + 1} 段`, summary: `这一段的摘要：${story.text(1200)}` }] };
    const { text, ms } = await client.tool("compress", args, format, body);
    if (text.includes("Excluded")) throw new Error(`折叠范围碰到了受保护的消息：${text.slice(0, 300)}`);
    // DSH 会把这次工具调用记进会话；没有插件时客户端不知道有过折叠
    if (lane === "dsh") items.push({ kind: "call", id: `fold_${blocks.length}`, name: "compress", args, mark: "", text: "", result: text });
    blocks.push(block);
    foldedTo = to + 1;
    // 折叠只该改到折的那一段，前面的一个字都不该动
    const before = cacheOrder(sent);
    story.turn();
    await send();
    const start = before.lastIndexOf("\n", before.indexOf(tagged(block[0]!)));
    const untouched = before.lastIndexOf("\n", start - 1); // 上一行是这条消息的角色
    return { ms, kept: (100 * Math.min(samePrefix(before, cacheOrder(upstream())), untouched)) / untouched };
}

/** 按提供方读请求的次序排成一行一样：工具、系统提示，再到每条消息的角色、每段内容、工具调用。
 *  这样比出来的相同开头就是能命中缓存的部分；cache_control 只是记号，不算内容。 */
function cacheOrder(sent: string): string {
    const { tools, system, messages: list } = JSON.parse(sent, (key, value: unknown) => (key === "cache_control" ? undefined : value)) as { tools: unknown; system: unknown; messages: Array<{ role: string; content: unknown }> };
    const parts = list.flatMap(({ role, content, ...rest }): unknown[] => [role, ...[content].flat(), ...Object.entries(rest)]);
    return [tools, system, ...parts].map((x) => JSON.stringify(x)).join("\n");
}
function samePrefix(before: string, after: string): number {
    let n = 0;
    while (n < before.length && before.charCodeAt(n) === after.charCodeAt(n)) n++;
    return n;
}
const keptPercent = (before: string, after: string): number => (100 * samePrefix(before, after)) / before.length;

// ---- 聊到要测的长度，沿途折叠
const perFold = Math.floor((messages / 4 - KEEP_TURNS) / folds);
/** 每段开头连着几张图：折掉的几段里有，留在外面的最后一段里也有。
 *  头一轮不放，折叠从那一句的正文折起，图片在正文前面，会落在外面。 */
function turnMaybeWithImage(seed: number, i: number): void {
    story.turn(i > 0 && i <= images / (folds + 1) ? fakeImage(seed + i, 300_000) : undefined);
}
const foldMs: number[] = [];
const foldKept: number[] = [];
for (let f = 0; f < folds; f++) {
    for (let i = 0; i < perFold; i++) {
        turnMaybeWithImage(f * perFold, i);
        // 每段最后几轮折不进去，要查的事均匀埋在它们前面
        const room = perFold - RECENT_TURNS;
        if (i < room && story.needles.length * folds * room < needles * (f * room + i)) story.plant();
    }
    await send();
    const { ms, kept } = await fold();
    foldMs.push(ms);
    foldKept.push(kept);
}
for (let i = 0; i < KEEP_TURNS; i++) turnMaybeWithImage(messages, i);
await send();
story.turn();
await send();
emit("fold.run", params, { samples: foldMs });
emit("cache.fold", params, { value: Math.min(...foldKept), n: folds });

// ---- 稳态：每轮多 4 条消息
async function steady(count: number): Promise<{ ms: number[]; cpu: number[]; writtenMb: number; kept: number[] }> {
    const out = { ms: [] as number[], cpu: [] as number[], writtenMb: 0, kept: [] as number[] };
    let before = await proxy.settle();
    const start = before;
    let previous = cacheOrder(upstream());
    for (let i = 0; i < count; i++) {
        story.turn();
        if (items !== story.items) items.push(...story.items.splice(-3));
        const text = body();
        out.ms.push(await send(text));
        const after = await proxy.settle();
        out.cpu.push(after.cpuMs - before.cpuMs);
        before = after;
        const now = cacheOrder(upstream());
        out.kept.push(keptPercent(previous, now));
        previous = now;
    }
    out.writtenMb = (before.writtenMb - start.writtenMb) / count;
    return out;
}

const main = await steady(turns);
emit("turn.steady", params, { samples: main.ms });
emit("turn.cpu", params, { samples: main.cpu });
emit("turn.written", params, { value: main.writtenMb, n: turns });
emit("cache.turn", params, { value: Math.min(...main.kept), n: turns });

// ---- 核对：没折叠的每条恰好出现一次（归档后夹在前面的几条在检查点里），折叠过的原文一条都不在
function checkLive(stage: "folded" | "archived"): void {
    const sent = upstream();
    const live = [...new Set([...story.items, ...items])].filter((x) => x.mark !== "" && !folded.has(x));
    emit("keep.live", { ...params, stage }, { value: (100 * live.filter((x) => copies(sent, x).every((n) => n === 1)).length) / live.length, n: live.length });
}
const folded = new Set(blocks.flat());
checkLive("folded");
{
    const inbound = body();
    const sent = upstream();
    const gone = blocks.flat();
    emit("keep.folded", params, { value: (100 * gone.filter((x) => copies(sent, x).every((n) => n === 0)).length) / gone.length, n: gone.length });
    const tokens = (text: string): number => countMessageTokens({ text });
    emit("shrink.bytes", params, { value: 100 * (1 - Buffer.byteLength(sent) / Buffer.byteLength(inbound)), n: 1 });
    emit("shrink.tokens", params, { value: 100 * (1 - tokens(sent) / tokens(inbound)), n: 1 });
}

// ---- 查旧事：模型用的 search_context，和别的程序用的历史接口
async function search(stage: "folded" | "archived"): Promise<void> {
    const p = { ...params, stage };
    const toolMs: number[] = [];
    let found = 0;
    for (const needle of story.needles) {
        // 默认找法只认原词，整句问话找不到是说好的；cjk 找法才认问话
        const query = engine === "cjk" ? needle.question : needle.thing;
        const { text, ms } = await client.tool("search_context", { query, limit: 5 }, format, body);
        toolMs.push(ms);
        if (text.includes(needle.answer)) found++;
    }
    emit("search.tool-first", p, { samples: toolMs.slice(0, 1) });
    emit("search.tool", p, { samples: toolMs.slice(1) });
    emit("search.found", p, { value: (100 * found) / story.needles.length, n: story.needles.length });

    const token = readFileSync(path.join(stateDir(), "history-token"), "utf8").trim();
    const apiMs: number[] = [];
    for (const needle of story.needles) {
        const t = performance.now();
        const { results } = await postJson(`${proxy.origin}/__trillion/v1/history/search`, { query: needle.question, conversationIds: [CONVERSATION], audience: "owner", limit: 5 }, { "x-trillion-token": token });
        apiMs.push(performance.now() - t);
        if ((results as unknown[]).length === 0) throw new Error(`历史接口查「${needle.question}」什么都没回`);
    }
    emit("search.api-first", p, { samples: apiMs.slice(0, 1) });
    emit("search.api", p, { samples: apiMs.slice(1) });
}
await search("folded");
emit("memory.peak", params, { value: (await proxy.usage()).peakRssMb, n: 1 });

// ---- 重启后的第一轮：内存里什么都没有，全从盘上读回来。
// 头一次和以后分开：代理以前会在一条会话头一次从盘上读回来时把消息编号重排一遍，毛病只在那一次。
// 没有插件的路上，查旧事是代理自己多问了模型几次；先照常聊一轮，重启前后两次请求才好比。
story.turn();
await send();
for (const id of ["restart-first", "restart"]) {
    const previous = cacheOrder(upstream());
    await proxy.stop();
    await proxy.start();
    story.turn();
    emit(`turn.${id}`, params, { samples: [await send()] });
    emit(`cache.${id}`, params, { value: keptPercent(previous, cacheOrder(upstream())), n: 1 });
}

// ---- 归档：DSH 空闲时用检查点换掉折叠过的开头，以后不再重发那些原文
if (lane === "dsh") {
    await proxy.settle();
    const plan = await postJson(`${proxy.origin}/__bili/plugin/archive`, { conversationId: CONVERSATION });
    if (plan.ok !== true) throw new Error(`归档没排成：${JSON.stringify(plan)}`);
    const cut = items.findIndex((x) => x.kind === "call" && x.id === plan.anchorCallId);
    if (cut < 0) throw new Error("归档的切口不在会话里");
    items = [{ kind: "user", mark: "", text: `${DSH_CHECKPOINT_OPEN_TAG}\n${String(plan.text)}\n</compacted-summary>` }, ...items.slice(cut + 1)];
    await send();
    const after = await steady(turns);
    emit("turn.archived", params, { samples: after.ms });
    emit("cache.archived", params, { value: Math.min(...after.kept), n: turns });
    checkLive("archived");
    await search("archived");
}

// ---- 每一段折叠都还能一字不差地展开（展开给的是字，图片不在里面）
{
    const texts: string[] = [];
    for (const i of blocks.keys()) {
        const { text } = await client.tool("decompress", { blockId: `b${i + 1}` }, format, body);
        // 太长的写进文件，回答里只给路径
        const file = /written to: (\S+?)["\\\s]/.exec(`${text} `)?.[1];
        texts.push(file ? readFileSync(file, "utf8") : text);
    }
    const found = blocks.map((block, i) => block.filter((x) => textsOf(x).every((part) => texts[i]!.includes(part))).length);
    const total = blocks.flat().length;
    emit("keep.expand", params, { value: (100 * found.reduce((a, b) => a + b, 0)) / total, n: total });
}

await proxy.stop();

// ---- 单独量存盘和读盘：代理已经退出，直接用它的存储层打开刚才那条会话
{
    const meta = { protocol: format, upstreamOrigin: model.origin };
    const loadMs: number[] = [];
    const saveMs: number[] = [];
    for (let i = 0; i < 3; i++) {
        const store = new SessionStore({ enabled: true });
        let t = performance.now();
        const session = store.loadSync(CONVERSATION, meta);
        loadMs.push(performance.now() - t);
        if (!session) throw new Error("存储层读不到刚才的会话");
        session.stats.requests++;
        t = performance.now();
        await store.writeNow(session);
        saveMs.push(performance.now() - t);
        store.closeQuietly();
    }
    emit("store.load", params, { samples: loadMs });
    emit("store.save", params, { samples: saveMs });
    const files = readdirSync(sessionsDir(), { recursive: true, withFileTypes: true }).filter((f) => f.isFile());
    emit("store.disk", params, { value: files.reduce((sum, f) => sum + statSync(path.join(f.parentPath, f.name)).size, 0) / 2 ** 20, n: 1 });
}
process.exit(0);
