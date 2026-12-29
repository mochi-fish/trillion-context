// 折叠对账：每轮都要把客户端重发的整段历史和折叠过的消息对上号。
// 平时原样重发，应该几乎不花时间；一大批旧消息同时变了样，是历史上最慢的情况。
import type { CoreMessage } from "acp-kernel";
import { reconcileFoldCoverage } from "../src/fold-reconcile.ts";
import type { Session } from "../src/session.ts";
import { emit } from "./job.ts";
import { Story } from "./synth.ts";

export interface ReconcileParams { messages: number; edited: number; rounds: number }
const { messages, edited, rounds } = JSON.parse(process.argv[2]!) as ReconcileParams;

const story = new Story(20260104);
const texts = Array.from({ length: messages }, () => story.text(900));
/** 消息的编号由内容算出，内容一变编号就变；这里用不同的前缀表示。 */
const history = (prefix: string, count: number, edit: (text: string) => string): CoreMessage[] =>
    texts.slice(0, count).map((text, i) => ({ id: `${prefix}${i}`, role: i % 2 === 0 ? "user" : "assistant", contentType: "text", text: edit(text) }));
const folded = (msgs: CoreMessage[]): Session =>
    ({ id: "bench", state: { blocks: [{ blockId: "b1", active: true, effectiveMessageIds: msgs.map((m) => m.id) }] }, metadata: {} }) as unknown as Session;
const options = { mode: "repair" as const, sessionId: "bench", log: () => {} };

/** 会话先记住一批消息，再量它第一次见到变样的同一批要多久；认回几条一起返回。
 *  每次都是新造的消息，内容也差一点（末尾加上第几次）：真请求每轮重新解析，见到变样也只有一次，
 *  不能让前一次存下的东西帮后一次的忙。 */
function measure(count: number, prefix: string, edit: (text: string) => string): { ms: number; claims: number }[] {
    const check = (n: number, round: number): { ms: number; claims: number } => {
        const before = (): CoreMessage[] => history("a", n, (t) => `${t}#${round}`);
        const session = folded(before());
        reconcileFoldCoverage(session, before(), options);
        const after = history(prefix, n, (t) => edit(`${t}#${round}`));
        const t = performance.now();
        const { claims } = reconcileFoldCoverage(session, after, options);
        return { ms: performance.now() - t, claims };
    };
    check(Math.min(count, 100), 0); // 热身
    return Array.from({ length: rounds }, (_, i) => check(count, i + 1));
}

const same = measure(messages, "a", (t) => t);
emit("reconcile.same", { messages }, { samples: same.map((r) => r.ms) });
const respaced = measure(messages, "b", (t) => t.replaceAll("，", "， "));
emit("reconcile.respaced", { messages }, { samples: respaced.map((r) => r.ms) });
emit("reconcile.respaced-kept", { messages }, { value: (100 * Math.min(...respaced.map((r) => r.claims))) / messages, n: messages });
const changed = measure(edited, "c", (t) => `${t}（改过）`);
emit("reconcile.edited", { messages: edited }, { samples: changed.map((r) => r.ms) });
process.exit(0);
