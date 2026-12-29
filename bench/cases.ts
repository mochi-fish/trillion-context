// 每个用例叫什么、单位、越大越好还是越小越好、最少要多少。脚本只管交数，说法都在这里。
import type { ConversationParams } from "./conversation.ts";
import type { ImagesParams } from "./images.ts";
import type { ReconcileParams } from "./reconcile.ts";
import type { StreamParams } from "./stream.ts";

export interface Case {
    suite: "conversation" | "stream" | "reconcile" | "corpus" | "images";
    title: string;
    kind: "speed" | "quality";
    unit: string;
    better: "higher" | "lower";
    /** 质量底线，任何机器上都得过。 */
    floor?: number;
    /** 和基线比时，差这么多（按本用例的单位）以内当作没变。 */
    noise: number;
}

const speed = (suite: Case["suite"], title: string, unit: string, noise: number): Case => ({ suite, title, kind: "speed", unit, better: "lower", noise });
const quality = (suite: Case["suite"], title: string, floor?: number, noise = 0): Case => ({ suite, title, kind: "quality", unit: "%", better: "higher", ...(floor === undefined ? {} : { floor }), noise });

export const CASES: Record<string, Case> = {
    "turn.steady": speed("conversation", "每轮发给模型前多等的时间（热）", "ms", 20),
    "turn.cpu": speed("conversation", "每轮代理用掉的 CPU（含存盘）", "ms", 30),
    "turn.written": speed("conversation", "每轮写盘的量", "MB", 0.2),
    "turn.restart-first": speed("conversation", "会话头一次重启后的第一轮（冷）", "ms", 50),
    "turn.restart": speed("conversation", "以后每次重启后的第一轮（冷）", "ms", 50),
    "turn.archived": speed("conversation", "归档以后每轮多等的时间（热）", "ms", 20),
    "fold.run": speed("conversation", "折叠一次要多久", "ms", 30),
    "cache.turn": quality("conversation", "下一轮原样保留的开头（缓存能命中）", 100),
    "cache.fold": quality("conversation", "折叠后，折的那段之前原样保留", 100),
    "cache.restart-first": quality("conversation", "会话头一次重启后原样保留的开头", undefined, 1),
    "cache.restart": quality("conversation", "以后每次重启后原样保留的开头", 100),
    "cache.archived": quality("conversation", "归档以后下一轮原样保留的开头", 100),
    "keep.live": quality("conversation", "没折叠的消息都在、不重复", 100),
    "keep.folded": quality("conversation", "折叠过的原文没有再发出去", 100),
    "keep.expand": quality("conversation", "折叠过的每条都能展开找回", 100),
    "shrink.bytes": quality("conversation", "请求少发了多少字节", 50, 1),
    "shrink.tokens": quality("conversation", "请求少发了多少 token", 50, 1),
    "search.found": quality("conversation", "search_context 找到只说过一次的事", 100),
    "search.tool-first": speed("conversation", "search_context 头一次（冷，要建索引）", "ms", 30),
    "search.tool": speed("conversation", "search_context（热）", "ms", 5),
    "search.api-first": speed("conversation", "历史接口头一次（冷，要建索引）", "ms", 30),
    "search.api": speed("conversation", "历史接口（热）", "ms", 5),
    "store.load": speed("conversation", "从盘上读回会话", "ms", 20),
    "store.save": speed("conversation", "把会话存盘", "ms", 20),
    "store.disk": speed("conversation", "会话在盘上占多少", "MB", 1),
    "memory.peak": speed("conversation", "代理内存最高到多少", "MB", 50),
    "stream.first": speed("stream", "第一个字晚到多少", "ms", 2),
    "stream.chunk": speed("stream", "后面每一块晚到多少", "ms", 1),
    "stream.text": quality("stream", "转发的回答一个字不差", 100),
    "reconcile.same": speed("reconcile", "折叠对账：历史原样重发（热）", "ms", 5),
    "reconcile.respaced": speed("reconcile", "折叠对账：旧消息全都只变了空白", "ms", 50),
    "reconcile.respaced-kept": quality("reconcile", "只变了空白的旧消息认得回来", 100),
    "reconcile.edited": speed("reconcile", "折叠对账：一批旧消息同时改了字", "ms", 50),
    "recall.direct": quality("corpus", "历史题库：直接问的，前 5 条里有答案", 100),
    "recall.top5": quality("corpus", "历史题库：所有该找到的，前 5 条里有答案", 95),
    "recall.mrr": quality("corpus", "历史题库：答案排得靠前（MRR@5）", 95),
    "recall.false": { ...quality("corpus", "历史题库：没有的事也报「找到了」", 45), better: "lower" },
    "recall.speed": speed("corpus", "历史题库：问一题要多久（热）", "ms", 5),
    "kernel.mrr": quality("corpus", "内核检索题库：答案排得靠前（MRR）", 85),
    "kernel.top1": quality("corpus", "内核检索题库：第 1 条就是答案", 80),
    "kernel.top3": quality("corpus", "内核检索题库：前 3 条里有答案", 85),
    "image.first": speed("images", "一张新的大图缩小重编码", "ms", 50),
    "image.again": speed("images", "同一张图再发一次", "ms", 10),
    "image.memory": speed("images", "存着的缩小结果占多少内存", "MB", 5),
};

export type Mode = "smoke" | "default" | "full";
export type Job =
    | { suite: "conversation"; params: ConversationParams }
    | { suite: "stream"; params: StreamParams }
    | { suite: "reconcile"; params: ReconcileParams }
    | { suite: "corpus"; params: Record<string, never> }
    | { suite: "images"; params: ImagesParams };

const dsh = { lane: "dsh", format: "anthropic", engine: "cjk", images: 0 } as const;
const plain = { lane: "proxy", format: "openai", engine: "substring", images: 0 } as const;
const talk = (kind: Omit<ConversationParams, "messages" | "folds" | "turns" | "needles">, messages: number, folds: number, turns: number, needles = 10): Job => ({ suite: "conversation", params: { ...kind, messages, folds, turns, needles } });

const SMOKE: Job[] = [
    talk({ ...dsh, images: 6 }, 200, 2, 1, 3),
    talk(plain, 200, 2, 1, 3),
    { suite: "stream", params: { replies: 2, chunks: 5, gapMs: 1 } },
    { suite: "reconcile", params: { messages: 200, edited: 20, rounds: 1 } },
    { suite: "corpus", params: {} },
    { suite: "images", params: { width: 600, height: 400, count: 1 } },
];
const DEFAULT: Job[] = [
    talk(dsh, 1000, 4, 6),
    talk({ ...dsh, images: 15 }, 400, 2, 4),
    talk(plain, 1000, 4, 6),
    talk(dsh, 10_000, 3, 3, 6),
    talk(plain, 10_000, 3, 3, 6),
    { suite: "stream", params: { replies: 12, chunks: 40, gapMs: 5 } },
    { suite: "reconcile", params: { messages: 2000, edited: 100, rounds: 3 } },
    { suite: "corpus", params: {} },
    { suite: "images", params: { width: 2400, height: 1600, count: 3 } },
];
/** full 包含 default 的全部，所以 full 存的基线两种都能比。 */
const FULL: Job[] = [
    ...DEFAULT,
    talk({ ...dsh, format: "openai" }, 1000, 4, 6),
    talk({ ...plain, format: "anthropic" }, 1000, 4, 6),
    talk(dsh, 30_000, 10, 4),
    talk(plain, 30_000, 10, 4),
];
export const JOBS: Record<Mode, Job[]> = { smoke: SMOKE, default: DEFAULT, full: FULL };
